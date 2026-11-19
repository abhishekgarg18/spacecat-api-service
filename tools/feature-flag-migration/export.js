/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */
import { createHash } from 'node:crypto';
import {
  hasKeys, inspectTarget, isDigest, isId, isText, MigrationError, requireThat, sha256,
} from './ledger.js';

const BYTE_LIMIT = 1048576;
const COUNT_KEYS = ['total', 'true', 'false', 'brand', 'organization'];
const DESCRIPTOR_KEYS = ['exportId', 'waveId', 'epoch', 'manifestDigest', 'counts',
  'datasetDigest', 'sourceFingerprint', 'fenceFingerprint', 'capturePgSnapshot',
  'serverVersion', 'rowEncoding', 'pageRows', 'responseByteLimit'];
const BIGINT_MAX = 9223372036854775807n;

function check(condition, code = 'INVALID_RESPONSE') {
  requireThat(condition, code, 'export');
}

export function isDecimal(value) {
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value)
    && BigInt(value) <= BIGINT_MAX;
}

/** PostgreSQL C byte ordering, not UTF-16 ordering or locale collation. */
export function compareKeys(a, b) {
  for (let i = 0; i < 3; i += 1) {
    const order = Buffer.compare(Buffer.from(a[i], 'utf8'), Buffer.from(b[i], 'utf8'));

    if (order) {
      return order;
    }
  }

  return 0;
}

function cursorKey(c) {
  check(hasKeys(c, ['product', 'flagName', 'id']) && isId(c.id)
    && ['ASO', 'LLMO'].includes(c.product) && isText(c.flagName));

  return [c.product, c.flagName, c.id];
}

function sameCursor(a, b) {
  return a === null || b === null ? a === b : compareKeys(cursorKey(a), cursorKey(b)) === 0;
}

/**
 * Minimal top-level array slicer: strings/escapes/depth only. JSON.parse validates
 * each slice; the original row substring, never a reserialization, is hashed.
 */
export function* rowSlices(payload) {
  check(isText(payload), 'ROW_INVALID');

  let i = 0;

  const skipSpace = () => {
    while (/[ \t\r\n]/.test(payload[i] || '\0')) {
      i += 1;
    }
  };

  skipSpace();

  check(payload[i] === '[', 'ROW_INVALID');

  i += 1;

  skipSpace();

  if (payload[i] !== ']') {
    let more = true;

    while (more) {
      check(payload[i] === '[', 'ROW_INVALID');

      const start = i;

      let depth = 0;

      let string = false;

      let escape = false;

      do {
        const c = payload[i];

        check(c !== undefined, 'ROW_INVALID');

        if (string) {
          if (escape) {
            escape = false;
          } else

            if (c === '\\') {
              escape = true;
            } else

              if (c === '"') {
                string = false;
              }
        } else

          if (c === '"') {
            string = true;
          } else

            if (c === '[') {
              depth += 1;
            } else

              if (c === ']') {
                depth -= 1;
              }

        check(depth >= 0 && depth <= 2, 'ROW_INVALID');

        i += 1;
      } while (depth > 0);

      check(!string, 'ROW_INVALID');

      const text = payload.slice(start, i);

      let row;

      try {
        row = JSON.parse(text);
      } catch {
        throw new MigrationError('export', 'ROW_INVALID');
      }

      check(Array.isArray(row) && row.length === 9 && typeof row[5] === 'boolean'
        && row.every((v, j) => j === 5 || ((j === 2 || j === 8) && v === null) || isText(v))
        && isId(row[0]) && isId(row[1]) && (row[2] === null || isId(row[2]))
        && ['ASO', 'LLMO'].includes(row[3]) && /^[a-z][a-z0-9_]{0,254}$/.test(row[4]), 'ROW_INVALID');

      yield { text, row };

      skipSpace();

      more = payload[i] === ',';

      if (more) {
        i += 1;

        skipSpace();
      }
    }
  }

  check(payload[i] === ']', 'ROW_INVALID');

  i += 1;

  skipSpace();

  check(i === payload.length, 'ROW_INVALID');
}

/** Consume bounded actual HTTP bytes. No raw response/error escapes this boundary. */
export async function readEnvelope(response, signal) {
  if (!response?.ok) {
    try {
      // This response is owned by this call. Never read or log its error body.

      if (typeof response?.body?.cancel === 'function') {
        await response.body.cancel();
      } else
        if (typeof response?.body?.destroy === 'function') {
          response.body.destroy();
        }
    } catch {
      /* Disposal must not replace the original HTTP refusal. */
    }

    check(false, 'SOURCE_UNAVAILABLE');
  }

  check(
    response.body && typeof response.body[Symbol.asyncIterator] === 'function',
    'SOURCE_UNAVAILABLE',
  );

  const chunks = [];

  let bytes = 0;

  try {
    for await (const chunk of response.body) {
      signal?.throwIfAborted();

      check(chunk instanceof Uint8Array, 'INVALID_RESPONSE');

      bytes += chunk.byteLength;

      check(bytes <= BYTE_LIMIT, 'BYTE_LIMIT');

      chunks.push(chunk);
    }

    signal?.throwIfAborted();

    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));

    const value = JSON.parse(text);

    check(value?.status === 'ok', 'SOURCE_REFUSED');

    return value;
  } catch (error) {
    if (error instanceof MigrationError) {
      throw error;
    }

    throw new MigrationError('export', signal?.aborted ? 'ABORTED' : 'INVALID_RESPONSE');
  }
}

function checkCounts(counts) {
  check(hasKeys(counts, COUNT_KEYS) && COUNT_KEYS.every((k) => isDecimal(counts[k])));

  check(BigInt(counts.total) === BigInt(counts.true) + BigInt(counts.false)
    && BigInt(counts.total) === BigInt(counts.brand) + BigInt(counts.organization), 'COUNT_MISMATCH');
}

function descriptor(v, final = false) {
  check(hasKeys(v, ['status', ...DESCRIPTOR_KEYS, ...(final ? ['valid'] : [])])
    && v.status === 'ok' && (!final || v.valid === true)
    && isId(v.exportId) && isId(v.waveId) && isDecimal(v.epoch)
    && ['manifestDigest', 'datasetDigest', 'sourceFingerprint', 'fenceFingerprint'].every((k) => isDigest(v[k]))
    && isText(v.capturePgSnapshot) && Number.isSafeInteger(v.serverVersion) && v.serverVersion > 0
    && v.rowEncoding === 'legacy-rows-v1' && Number.isInteger(v.pageRows)
    && v.pageRows >= 1 && v.pageRows <= 500 && v.responseByteLimit === BYTE_LIMIT);

  checkCounts(v.counts);

  return v;
}

function sameDescriptor(a, b) {
  return DESCRIPTOR_KEYS.every((k) => (k === 'counts'
    ? COUNT_KEYS.every((n) => a.counts[n] === b.counts[n]) : a[k] === b[k]));
}

function checkWave(wave, source) {
  check(hasKeys(wave, ['waveId', 'expectedEpoch', 'manifestDigest', 'pageRows', 'keys',
    'sourceIdentityRef']) && isId(wave.waveId) && isDecimal(wave.expectedEpoch)
    && isDigest(wave.manifestDigest) && isId(wave.sourceIdentityRef)
    && Number.isInteger(wave.pageRows) && wave.pageRows >= 1 && wave.pageRows <= 500
    && Array.isArray(wave.keys) && wave.keys.length > 0 && wave.keys.length <= 32, 'INVALID_INPUT');

  const names = new Set();

  wave.keys.forEach((k) => {
    check(hasKeys(k, ['product', 'flagName']) && ['ASO', 'LLMO'].includes(k.product)
      && isText(k.flagName) && /^[a-z][a-z0-9_]{0,254}$/.test(k.flagName), 'INVALID_INPUT');

    names.add(JSON.stringify([k.product, k.flagName]));
  });

  check(names.size === wave.keys.length, 'INVALID_INPUT');

  check(
    source && source.sourceIdentityRef === wave.sourceIdentityRef && typeof source.rpc === 'function',
    'BINDING_UNAVAILABLE',
  );

  return names;
}

/** Validate the entire bounded page before handing minimal pairs to a bulk inspector. */
async function inspectValidatedPage(page, begin, names, previous, total, inspector, signal) {
  const rows = [...rowSlices(page.payload)];
  check(rows.length === page.count && (rows.length > 0 || page.eof), 'COUNT_MISMATCH');
  check(total + BigInt(rows.length) <= BigInt(begin.counts.total), 'COUNT_MISMATCH');
  let last = previous;
  const unique = new Map();
  rows.forEach(({ row }) => {
    const key = [row[3], row[4], row[0]];
    check(names.has(JSON.stringify(key.slice(0, 2))), 'BINDING_MISMATCH');
    check(last === null || compareKeys(last, key) < 0, 'CURSOR_MISMATCH');
    last = key;
    const pair = Object.freeze({ organizationId: row[1], brandId: row[2] });
    unique.set(JSON.stringify([row[1], row[2]]), pair);
  });
  check(rows.length === 0 ? page.nextCursor === null
    : sameCursor(page.nextCursor, { product: last[0], flagName: last[1], id: last[2] }), 'CURSOR_MISMATCH');
  const pairs = Object.freeze([...unique.values()]);
  const found = pairs.length ? await inspector.inspectPage(pairs, { signal }) : [];
  check(Array.isArray(found) && found.length === pairs.length);
  const observations = new Map();
  found.forEach((v) => {
    check(hasKeys(v, ['organizationId', 'brandId', 'status', 'evidenceRef'])
      && isId(v.organizationId) && (v.brandId === null || isId(v.brandId))
      && ['not_checked', 'current_pair', 'nonexistent', 'wrong_owner', 'lookup_unavailable'].includes(v.status)
      && (isId(v.evidenceRef) || (v.evidenceRef === null
        && ['not_checked', 'lookup_unavailable'].includes(v.status))));
    const key = JSON.stringify([v.organizationId, v.brandId]);
    check(unique.has(key) && !observations.has(key));
    observations.set(key, { status: v.status, evidenceRef: v.evidenceRef });
  });
  return { rows, observations };
}

// Composition reuses the exact existing descriptor checks, not another wire DTO.
export { descriptor as validateExportDescriptor, sameDescriptor as sameExportDescriptor };

/**
 * One sequential export using existing writer-routed wrappers. rpc is an injected
 * managed authenticated HTTP binding, not a new SQL pool or arbitrary URL loader.
 * Actual deployment/role/logging/outer-timeout qualification remains external.
 */
export async function exportWave({
  wave, writerSource, artifactStore, resourceLookup, resourceInspector, signal,
}) {
  let pending;

  try {
    signal?.throwIfAborted();

    check(!(resourceLookup && resourceInspector), 'INVALID_INPUT');
    check(!resourceInspector || typeof resourceInspector.inspectPage === 'function', 'INVALID_INPUT');
    const names = checkWave(wave, writerSource);

    check(artifactStore && typeof artifactStore.beginCreate === 'function', 'BINDING_UNAVAILABLE');

    const rpc = async (operation, request) => {
      signal?.throwIfAborted();

      const response = await writerSource.rpc(
        `/rpc/wrpc_legacy_ff_export_${operation}`,
        { p_request: { interfaceVersion: '1', ...request } },
        { signal },
      );

      return readEnvelope(response, signal);
    };

    const begin = descriptor(await rpc('begin', {
      waveId: wave.waveId,
      expectedEpoch: wave.expectedEpoch,
      manifestDigest: wave.manifestDigest,
      pageRows: wave.pageRows,
    }));

    check(
      begin.waveId === wave.waveId && begin.epoch === wave.expectedEpoch
      && begin.manifestDigest === wave.manifestDigest && begin.pageRows === wave.pageRows,
      'BINDING_MISMATCH',
    );

    pending = await artifactStore.beginCreate({ signal });

    const frame = async (v) => pending.write(`${JSON.stringify(v)}\n`);

    await frame({ kind: 'descriptor', sourceIdentityRef: wave.sourceIdentityRef, descriptor: begin });

    let hash = createHash('sha256').update('legacy-ff-rows-v1', 'utf8').digest();

    const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0n]));

    let cursor = null;

    let last = null;

    let eof = false;

    while (!eof) {
      // eslint-disable-next-line no-await-in-loop -- Keep keyset order and page backpressure.
      const page = await rpc('page', { exportId: begin.exportId, expectedEpoch: begin.epoch, cursor });

      check(
        hasKeys(page, ['status', 'exportId', 'waveId', 'epoch', 'cursor', 'nextCursor',
          'eof', 'count', 'payload', 'payloadDigest']) && page.status === 'ok'
        && page.exportId === begin.exportId && page.waveId === begin.waveId
        && page.epoch === begin.epoch,
        'BINDING_MISMATCH',
      );

      check(
        sameCursor(page.cursor, cursor) && typeof page.eof === 'boolean'
        && Number.isInteger(page.count) && page.count >= 0 && page.count <= begin.pageRows,
        'CURSOR_MISMATCH',
      );

      check(isText(page.payload) && isDigest(page.payloadDigest)
        && sha256(Buffer.from(page.payload, 'utf8')) === page.payloadDigest, 'PAYLOAD_MISMATCH');

      let inspected = null;
      if (resourceInspector) {
        // eslint-disable-next-line no-await-in-loop -- Validate one page before inspection.
        inspected = await inspectValidatedPage(
          page,
          begin,
          names,
          last,
          counts.total,
          resourceInspector,
          signal,
        );
      }
      let count = 0;
      // The exact bounded page is evidence. No array of previous pages is retained.

      // eslint-disable-next-line no-await-in-loop -- Keep keyset order and page backpressure.
      await frame({ kind: 'page', page });

      for (const { text, row } of inspected?.rows || rowSlices(page.payload)) {
        count += 1;

        check(count <= begin.pageRows, 'COUNT_MISMATCH');

        const key = [row[3], row[4], row[0]];

        check(names.has(JSON.stringify(key.slice(0, 2))), 'BINDING_MISMATCH');

        check(last === null || compareKeys(last, key) < 0, 'CURSOR_MISMATCH');

        last = key;

        const rowHash = createHash('sha256').update(text, 'utf8').digest();

        hash = createHash('sha256').update(hash).update(rowHash).digest();

        counts.total += 1n;

        counts[row[5] ? 'true' : 'false'] += 1n;

        counts[row[2] === null ? 'organization' : 'brand'] += 1n;

        check(counts.total <= BigInt(begin.counts.total), 'COUNT_MISMATCH');

        let observation;
        if (inspected) {
          observation = inspected.observations.get(JSON.stringify([row[1], row[2]]));
        } else {
          // eslint-disable-next-line no-await-in-loop -- Preserve sequential point observations.
          observation = await inspectTarget(row, resourceLookup, signal);
        }

        // eslint-disable-next-line no-await-in-loop -- Keep keyset order and page backpressure.
        await frame({ kind: 'targetObservation', sourceRecordDigest: rowHash.toString('hex'), observation });
      }

      check(count === page.count && (count > 0 || page.eof), 'COUNT_MISMATCH');

      check(count === 0 ? page.nextCursor === null
        : sameCursor(page.nextCursor, { product: last[0], flagName: last[1], id: last[2] }), 'CURSOR_MISMATCH');

      cursor = page.nextCursor;

      eof = page.eof;
    }

    check(COUNT_KEYS.every((k) => counts[k].toString() === begin.counts[k]), 'COUNT_MISMATCH');

    check(hash.toString('hex') === begin.datasetDigest, 'DATASET_MISMATCH');

    const valid = descriptor(await rpc('validate', { exportId: begin.exportId, expectedEpoch: begin.epoch }), true);

    check(sameDescriptor(begin, valid), 'VALIDATION_FAILED');

    await frame({ kind: 'validation', descriptor: valid });

    const receipt = await pending.complete();

    return Object.freeze({
      schemaVersion: '1',
      status: 'validated',
      artifactId: receipt.artifactId,
      contentDigest: receipt.contentDigest,
      cipherDigest: receipt.cipherDigest,
      datasetDigest: begin.datasetDigest,
      counts: { ...begin.counts },
      policyRef: receipt.policyRef,
      rowEncoding: begin.rowEncoding,
    });
  } catch (error) {
    if (pending) {
      try {
        await pending.abort();
      } catch {
        /* Cleanup cannot expose an upstream error. */

      }
    }

    if (error instanceof MigrationError) {
      throw error;
    }

    throw new MigrationError('export', signal?.aborted ? 'ABORTED' : 'SOURCE_UNAVAILABLE');
  }
}
