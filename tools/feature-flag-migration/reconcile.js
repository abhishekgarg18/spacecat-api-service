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
  discoverInventory, hasKeys, isDigest, isId, isText, MigrationError, recordDigest,
  requireThat, reviewedRecord, importReady, safeFailure, sha256, stableJson, validateLedger,
} from './ledger.js';
import {
  compareKeys, exportWave, isDecimal, rowSlices, sameExportDescriptor, validateExportDescriptor,
} from './export.js';

/**
 * @typedef {{artifactId: string, contentDigest: string, cipherDigest: string}} ArtifactRef
 * @typedef {object} ResourceLimits
 * @property {number} rows
 * @property {number} responseBytes
 * @property {number} urlBytes
 * @property {number} deadlineMs
 * @typedef {{baseUrl: string, request: Function}} ResourceReader
 * @typedef {object} ReconciliationContext
 * @property {string} environment Explicit environment, never discovered from ambient configuration.
 * @property {string} sourceIdentityRef Writer identity bound to protected input and captures.
 * @property {{openVerified: Function, beginCreate: Function}} artifactStore Existing 641 contract.
 * @property {function(string, object): Promise<ArtifactRef>} resolveInput Approved protected
 * input lookup.
 * @property {{listDistinctNames: Function}} namesSource Approved projection, not full
 * target-row reads.
 * @property {string[]} canonicalRepositories Explicit canonical manifest, not worktree discovery.
 * @property {string} migrationLeadRef Accountable identity reference, not a signing key.
 * @property {{artifactBytes: string, resources: ResourceLimits}} limits Explicit operator budgets.
 * @property {function(): Promise<void>} disposeOwnedBindings Close only this operation's
 * owned handles.
 * @property {Function} [resolveWave] Existing approved frozen-wave/approval lookup.
 * @property {Function} [authorizeExport] Separate application capability returning a bound
 * writer source.
 * @property {ResourceReader} [resourceReader] Existing approved resource projection transport.
 * @property {string[]} [requiredRoutines] Additional owner-discovered SQL/lifecycle dependencies.
 */

const VERIFIED_CAPTURES = Symbol('operation-verified-capture-references');
const COMPLETED_EXPORT_REF = Symbol('acknowledged-export-reference');
const JSON_BYTES = 1048576;
const FRAME_BYTES = JSON_BYTES * 2;
const EVIDENCE_KINDS = ['stored', 'source', 'runtime', 'owner', 'deployment', 'catalog',
  'lifecycle', 'visibility', 'owner_signoff', 'wave_approval', 'resource', 'record_support'];
const TARGET_STATES = ['current_pair', 'wrong_owner', 'nonexistent', 'not_checked',
  'lookup_unavailable'];
const COUNT_KEYS = ['total', 'true', 'false', 'brand', 'organization'];
const ROUTINES = ['_validate_brand_primary_binding', '_brand24_serenity_on',
  '_clear_brand24_without_serenity', 'clear_brand24_on_brand_move',
  'clear_brand24_on_serenity_revoke', 'wrpc_set_brand24_enabled', 'wrpc_move_brandalf_org'];
const check = (v, code = 'INVALID_LEDGER') => requireThat(v, code, 'ledger');
const cancelled = (signal) => check(!signal?.aborted, 'ABORTED');
const pairKey = (p) => JSON.stringify([p.organizationId, p.brandId]);
const nameKey = (p) => JSON.stringify([p.product, p.flagName]);
const compareText = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const count = (n) => n.toString();
const reference = (r) => {
  check(hasKeys(r, ['artifactId', 'contentDigest', 'cipherDigest']) && isId(r.artifactId)
    && isDigest(r.contentDigest) && isDigest(r.cipherDigest));
  return r;
};

/**
 * Closed composition failure output; only this module marks a known export acknowledgement.
 * The existing formatter still owns primary codes and UNKNOWN client pins.
 * @param {unknown} error
 * @returns {Readonly<object>}
 */
export
function reconciliationFailure(error) {
  const primary = safeFailure(error);
  const ref = error instanceof MigrationError ? error[COMPLETED_EXPORT_REF] : null;
  if (!ref || !Object.isFrozen(ref)
    || !hasKeys(ref, ['artifactId', 'contentDigest', 'cipherDigest'])
    || !isId(ref.artifactId) || !isDigest(ref.contentDigest) || !isDigest(ref.cipherDigest)) {
    return primary;
  }
  return Object.freeze({
    ...primary,
    retainedExportRef: Object.freeze({
      artifactId: ref.artifactId,
      contentDigest: ref.contentDigest,
      cipherDigest: ref.cipherDigest,
    }),
  });
}

/** A post-read binding check; the supplied backend must already authenticate before plaintext. */
async function* verifiedBytes(store, ref, maximum, signal) {
  reference(ref);
  const stream = await store.openVerified(ref, { signal });
  const hash = createHash('sha256');
  let bytes = 0n;
  for await (const chunk of stream) {
    cancelled(signal);
    check(chunk instanceof Uint8Array, 'ARTIFACT_INTEGRITY');
    bytes += BigInt(chunk.byteLength);
    check(bytes <= BigInt(maximum), 'BYTE_LIMIT');
    hash.update(chunk);
    yield chunk;
  }
  cancelled(signal);
  check(hash.digest('hex') === ref.contentDigest, 'ARTIFACT_INTEGRITY');
  check(bytes > 0n, 'ARTIFACT_INTEGRITY');
}

async function readJson(store, ref, maximum, signal) {
  const chunks = [];
  for await (const chunk of verifiedBytes(store, ref, maximum, signal)) {
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new MigrationError('ledger', 'INVALID_LEDGER');
  }
}

/** One bounded UTF-8 NDJSON line, never an array of previous pages or evidence rows. */
export async function* readFrames(store, ref, maximum, signal) {
  const line = Buffer.alloc(FRAME_BYTES);
  let length = 0;
  for await (const chunk of verifiedBytes(store, ref, maximum, signal)) {
    let offset = 0;
    while (offset < chunk.byteLength) {
      cancelled(signal);
      const end = chunk.indexOf(10, offset);
      const stop = end === -1 ? chunk.byteLength : end;
      const size = stop - offset;
      check(length + size <= FRAME_BYTES, 'BYTE_LIMIT');
      line.set(chunk.subarray(offset, stop), length);
      length += size;
      if (end === -1) {
        break;
      }
      check(length > 0);
      try {
        yield JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line.subarray(0, length)));
      } catch (error) {
        if (error instanceof MigrationError) {
          throw error;
        }
        throw new MigrationError('ledger', 'INVALID_LEDGER');
      }
      length = 0;
      offset = end + 1;
    }
  }
  check(length === 0);
}

/** Canonical metadata identity only; PostgreSQL row text is never reserialized here. */
export
function reconciliationScope(input) {
  return sha256(stableJson({
    environment: input.environment,
    sourceIdentityRef: input.sourceIdentityRef,
    keys: [...input.keys].sort((a, b) => compareText(nameKey(a), nameKey(b))),
    repositories: [...input.repositories].sort((a, b) => compareText(a.name, b.name)),
  }));
}

async function readEvidence(context, ref, scope, signal) {
  const v = await readJson(context.artifactStore, ref, 65536, signal);
  check(hasKeys(v, ['schemaVersion', 'reference', 'kind', 'environment', 'sourceIdentityRef',
    'scopeDigest', 'ownerRef', 'subjects', 'capture']) && v.schemaVersion === '1'
    && isId(v.reference) && EVIDENCE_KINDS.includes(v.kind) && v.environment === context.environment
    && isId(v.sourceIdentityRef) && v.scopeDigest === scope && isId(v.ownerRef)
    && Array.isArray(v.subjects) && v.subjects.every(isText));
  // Reuse only a completed immutable capture verification, never its raw bytes.
  const memo = context[VERIFIED_CAPTURES];
  const capture = reference(v.capture);
  const key = JSON.stringify([capture.artifactId, capture.contentDigest, capture.cipherDigest]);
  if (!memo.references.has(key)) {
    for await (const _ of verifiedBytes(
      context.artifactStore,
      capture,
      context.limits.artifactBytes,
      signal,
    )) {
      // Consume authenticated capture bytes without retaining their values.
    }
    check(memo.bytes + Buffer.byteLength(key) <= JSON_BYTES, 'BYTE_LIMIT');
    memo.references.add(key);
    memo.bytes += Buffer.byteLength(key);
  }
  return { ...v, artifactRef: { ...ref } };
}

function checkInput(input, inputRef, context) {
  check(hasKeys(input, ['schemaVersion', 'inputRef', 'environment', 'sourceIdentityRef', 'index',
    'inventoryInputs', 'keys', 'repositories', 'evidence', 'exports'])
      && input.schemaVersion === '1'
    && input.inputRef === inputRef && input.environment === context.environment
    && input.sourceIdentityRef === context.sourceIdentityRef);
  validateLedger(input.index);
  check(input.index.environment === input.environment && hasKeys(
    input.inventoryInputs,
    ['source', 'runtime', 'owner'],
  ));
  check(Array.isArray(input.keys) && input.keys.every((k) => hasKeys(k, ['product', 'flagName'])
    && ['ASO', 'LLMO'].includes(k.product) && isText(k.flagName) && k.flagName.length > 0));
  check(new Set(input.keys.map(nameKey)).size === input.keys.length);
  check(Array.isArray(input.repositories) && input.repositories.every((r) => hasKeys(
    r,
    ['name', 'commit'],
  )
    && isText(r.name) && r.name.length > 0 && (r.commit === null
      || (typeof r.commit === 'string' && /^[0-9a-f]{40}$/.test(r.commit)))));
  check(new Set(input.repositories.map((r) => r.name)).size === input.repositories.length);
  check(Array.isArray(input.evidence) && Array.isArray(input.exports));
  return reconciliationScope(input);
}

async function discardResponse(response) {
  try {
    if (typeof response?.body?.cancel === 'function') {
      await response.body.cancel();
    } else
      if (typeof response?.body?.destroy === 'function') {
        response.body.destroy();
      }
  } catch { /* Preserve the fixed primary failure. */ }
}

async function readResourceResponse(response, ids, table, maximum, signal) {
  if (!response?.ok) {
    await discardResponse(response);
    throw new MigrationError('inventory', 'SOURCE_UNAVAILABLE');
  }
  try {
    const range = response.headers.get('content-range');
    check(typeof range === 'string'
      && /^(?:\*|0-[0-9]+)\/(?:0|[1-9][0-9]*)$/.test(range), 'INVALID_RESPONSE');
    const total = range.split('/')[1];
    check(isDecimal(total) && BigInt(total) <= BigInt(ids.length), 'INVALID_RESPONSE');
    const chunks = [];
    let bytes = 0;
    check(
      response.body && typeof response.body[Symbol.asyncIterator] === 'function',
      'INVALID_RESPONSE',
    );
    for await (const chunk of response.body) {
      cancelled(signal);
      check(chunk instanceof Uint8Array, 'INVALID_RESPONSE');
      bytes += chunk.byteLength;
      check(bytes <= maximum, 'BYTE_LIMIT');
      chunks.push(chunk);
    }
    cancelled(signal);
    const rows = JSON.parse(new TextDecoder(
      'utf-8',
      { fatal: true },
    ).decode(Buffer.concat(chunks, bytes)));
    check(Array.isArray(rows) && BigInt(rows.length) === BigInt(total), 'INVALID_RESPONSE');
    check(rows.length === 0 ? range === '*/0' : range === `0-${rows.length - 1}/${total}`, 'INVALID_RESPONSE');
    const seen = new Set();
    rows.forEach((row) => {
      check(hasKeys(row, table === 'brands' ? ['id', 'organization_id'] : ['id']) && isId(row.id)
        && ids.includes(row.id) && !seen.has(row.id)
        && (table !== 'brands' || isId(row.organization_id)), 'INVALID_RESPONSE');
      seen.add(row.id);
    });
    return { rows, total };
  } catch (error) {
    await discardResponse(response);
    throw error;
  }
}

/** One individually qualified manifest, never a union across captures or sources. */
function qualifiedVisibility(visibility, environment, sourceIdentityRef) {
  if (!visibility || !Array.isArray(visibility.subjects)
    || visibility.kind !== 'visibility' || visibility.environment !== environment
    || visibility.sourceIdentityRef !== sourceIdentityRef || !isId(visibility.reference)) {
    return false;
  }
  const subjects = new Set(visibility.subjects);
  return ['organizations:id', 'brands:id,organization_id',
    'organizations:unfiltered-requested-ids', 'brands:unfiltered-requested-ids']
    .every((subject) => subjects.has(subject));
}

/**
 * Existing PK projections only. Visibility is resolved protected evidence supplied by
 * the approved reader binding, not inferred from an empty response or an HTTP 200.
 * @param {object} options
 * @returns {{inspectPage: Function}}
 */
export
function createPageResourceInspector({
  reader, visibility, limits, capture,
  environment, sourceIdentityRef, signal: operationSignal,
}) {
  check(
    reader && typeof reader.request === 'function' && typeof capture === 'function',
    'BINDING_UNAVAILABLE',
  );
  let base;
  try {
    base = new URL(reader.baseUrl);
  } catch {
    throw new MigrationError('inventory', 'INVALID_INPUT');
  }
  check(base.origin === 'http://data-svc.internal' && base.pathname === '/' && !base.search
    && !base.hash && !base.username && !base.password, 'BINDING_MISMATCH');
  check(limits && Number.isSafeInteger(limits.rows) && limits.rows > 0 && limits.rows <= 500
    && Number.isSafeInteger(limits.responseBytes) && limits.responseBytes > 0
      && limits.responseBytes <= JSON_BYTES
    && Number.isSafeInteger(limits.urlBytes) && limits.urlBytes > 0
    && Number.isSafeInteger(limits.deadlineMs) && limits.deadlineMs > 0, 'INVALID_INPUT');
  const visible = qualifiedVisibility(visibility, environment, sourceIdentityRef);
  const urlFor = (table, ids) => {
    const url = new URL(`/${table}`, base);
    url.search = new URLSearchParams({
      select: table === 'brands' ? 'id,organization_id' : 'id',
      id: `in.(${ids.join(',')})`,
      order: 'id.asc',
      limit: String(ids.length),
    }).toString();
    return url;
  };
  return Object.freeze({
    async inspectPage(pairs, { signal = operationSignal } = {}) {
      cancelled(signal);
      check(Array.isArray(pairs) && pairs.length <= 500, 'INVALID_INPUT');
      const unique = new Map();
      pairs.forEach((p) => {
        check(hasKeys(p, ['organizationId', 'brandId']) && isId(p.organizationId)
          && (p.brandId === null || isId(p.brandId)), 'INVALID_INPUT');
        unique.set(pairKey(p), { ...p });
      });
      const tables = { organizations: new Map(), brands: new Map() };
      const failures = { organizations: new Set(), brands: new Set() };
      const references = { organizations: new Map(), brands: new Map() };
      for (const table of ['organizations', 'brands']) {
        const ids = [...new Set([...unique.values()].map((p) => (table === 'brands' ? p.brandId : p.organizationId))
          .filter((id) => id !== null))];
        let at = 0;
        while (at < ids.length) {
          const chunk = [];
          while (at < ids.length && chunk.length < limits.rows) {
            const proposed = [...chunk, ids[at]];
            const url = urlFor(table, proposed);
            if (Buffer.byteLength(url.pathname + url.search) > limits.urlBytes) {
              break;
            }
            chunk.push(ids[at]);
            at += 1;
          }
          check(chunk.length > 0, 'BYTE_LIMIT');
          let result;
          try {
            check(visible, 'ACCESS_BLOCKED');
            const requestSignal = AbortSignal.any([...(signal ? [signal] : []),
              AbortSignal.timeout(limits.deadlineMs)]);
            // eslint-disable-next-line no-await-in-loop -- Serial chunks; no fallback/cache.
            const response = await reader.request(urlFor(table, chunk), {
              method: 'GET',
              redirect: 'error',
              headers: {
                Prefer: 'count=exact',
                'Accept-Profile': 'public',
              },
              signal: requestSignal,
            });
            // eslint-disable-next-line no-await-in-loop -- Consume one response at a time.
            result = await readResourceResponse(
              response,
              chunk,
              table,
              limits.responseBytes,
              requestSignal,
            );
          } catch {
            chunk.forEach((id) => failures[table].add(id));
          }
          cancelled(signal);
          // Capture failures as fixed codes only, never raw bodies/headers/errors.
          // eslint-disable-next-line no-await-in-loop -- Await evidence backpressure.
          const evidenceRef = await capture({
            kind: 'resource',
            sourceIdentityRef,
            table,
            ids: chunk,
            rows: result?.rows || [],
            total: result?.total || null,
            visibilityEvidenceRef: visible ? visibility.reference : null,
            outcome: result ? 'observed' : 'lookup_unavailable',
          });
          check(isId(evidenceRef), 'ARTIFACT_INTEGRITY');
          chunk.forEach((id) => references[table].set(id, evidenceRef));
          result?.rows.forEach((row) => tables[table].set(row.id, row));
        }
      }
      return pairs.map((p) => {
        let status = 'current_pair';
        if (failures.organizations.has(p.organizationId) || (p.brandId !== null
          && failures.brands.has(p.brandId))) {
          status = 'lookup_unavailable';
        } else
          if (!tables.organizations.has(p.organizationId) || (p.brandId !== null
            && !tables.brands.has(p.brandId))) {
            status = 'nonexistent';
          } else
            if (p.brandId !== null
              && tables.brands.get(p.brandId).organization_id !== p.organizationId) {
              status = 'wrong_owner';
            }
        return {
          ...p,
          status,
          evidenceRef: references.brands.get(p.brandId)
          || references.organizations.get(p.organizationId),
        };
      });
    },
  });
}

function checkWave(wave, input) {
  check(hasKeys(wave, ['waveId', 'expectedEpoch', 'manifestDigest', 'pageRows', 'keys',
    'sourceIdentityRef'])
    && isId(wave.waveId) && isDecimal(wave.expectedEpoch) && isDigest(wave.manifestDigest)
    && wave.sourceIdentityRef === input.sourceIdentityRef && Number.isInteger(wave.pageRows)
    && wave.pageRows >= 1 && wave.pageRows <= 500 && Array.isArray(wave.keys)
    && wave.keys.length > 0 && wave.keys.length <= 32);
  const intended = new Set(input.keys.map(nameKey));
  check(wave.keys.every((k) => hasKeys(k, ['product', 'flagName']) && intended.has(nameKey(k))));
  check(new Set(wave.keys.map(nameKey)).size === wave.keys.length);
}

function equalCursor(a, b) {
  const valid = (c) => hasKeys(c, ['product', 'flagName', 'id']) && isId(c.id)
    && ['ASO', 'LLMO'].includes(c.product) && isText(c.flagName);
  return a === null || b === null ? a === b : valid(a) && valid(b)
    && compareKeys([a.product, a.flagName, a.id], [b.product, b.flagName, b.id]) === 0;
}

/** Recheck a retained 641 artifact as a stream, without recapturing or contacting its source. */
async function readCapturedExport(item, state, context, frame, signal, currentEvidenceRef = null) {
  check(hasKeys(item, ['artifactRef', 'wave', 'approvalRef']));
  checkWave(item.wave, state.input);
  check(item.wave.keys.every((key) => !state.exportedKeys.has(nameKey(key))), 'BINDING_MISMATCH');
  const approval = await readEvidence(
    context,
    item.approvalRef,
    sha256(stableJson(item.wave)),
    signal,
  );
  check(approval.kind === 'wave_approval' && ['frozen',
    'export'].every((s) => approval.subjects.includes(s))
    && approval.ownerRef === context.migrationLeadRef
    && approval.sourceIdentityRef === context.sourceIdentityRef, 'BINDING_MISMATCH');
  const receiptCounts = state.counts;
  let begin = null;
  let cursor = null;
  let last = null;
  let eof = false;
  let validated = false;
  let expected = [];
  let observed = 0;
  let hash = createHash('sha256').update('legacy-ff-rows-v1').digest();
  const counts = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0n]));
  const keys = new Set(item.wave.keys.map(nameKey));
  for await (const v of readFrames(
    context.artifactStore,
    item.artifactRef,
    context.limits.artifactBytes,
    signal,
  )) {
    if (begin === null) {
      check(hasKeys(v, ['kind', 'sourceIdentityRef', 'descriptor']) && v.kind === 'descriptor'
        && v.sourceIdentityRef === context.sourceIdentityRef, 'BINDING_MISMATCH');
      begin = validateExportDescriptor(v.descriptor);
      check(
        begin.waveId === item.wave.waveId && begin.epoch === item.wave.expectedEpoch
        && begin.manifestDigest === item.wave.manifestDigest
          && begin.pageRows === item.wave.pageRows,
        'BINDING_MISMATCH',
      );
    } else
      if (v.kind === 'page') {
        check(!validated && !eof && observed === expected.length && hasKeys(v, ['kind', 'page']));
        const { page } = v;
        check(hasKeys(page, ['status', 'exportId', 'waveId', 'epoch', 'cursor', 'nextCursor', 'eof',
          'count', 'payload', 'payloadDigest']) && page.status === 'ok'
            && page.exportId === begin.exportId
        && page.waveId === begin.waveId && page.epoch === begin.epoch
          && equalCursor(page.cursor, cursor)
        && typeof page.eof === 'boolean' && Number.isInteger(page.count) && page.count >= 0
        && page.count <= begin.pageRows && isText(page.payload) && isDigest(page.payloadDigest)
        && sha256(Buffer.from(page.payload)) === page.payloadDigest, 'BINDING_MISMATCH');
        expected = [];
        observed = 0;
        for (const { row, text } of rowSlices(page.payload)) {
          check(
            expected.length < begin.pageRows && keys.has(nameKey({
              product: row[3],
              flagName: row[4],
            })),
            'COUNT_MISMATCH',
          );
          const key = [row[3], row[4], row[0]];
          check(last === null || compareKeys(last, key) < 0, 'CURSOR_MISMATCH');
          last = key;
          const rowHash = createHash('sha256').update(text).digest();
          hash = createHash('sha256').update(hash).update(rowHash).digest();
          expected.push({
            organizationId: row[1],
            brandId: row[2],
            sourceRecordDigest: rowHash.toString('hex'),
          });
          counts.total += 1n;
          counts[row[5] ? 'true' : 'false'] += 1n;
          counts[row[2] === null ? 'organization' : 'brand'] += 1n;
        }
        check(
          expected.length === page.count && (expected.length > 0 || page.eof),
          'COUNT_MISMATCH',
        );
        check(counts.total <= BigInt(begin.counts.total), 'COUNT_MISMATCH');
        check(expected.length === 0 ? page.nextCursor === null
          : equalCursor(page.nextCursor, {
            product: last[0],
            flagName: last[1],
            id: last[2],
          }), 'CURSOR_MISMATCH');
        cursor = page.nextCursor;
        eof = page.eof;
      } else
        if (v.kind === 'targetObservation') {
          check(!validated && observed < expected.length && hasKeys(v, ['kind',
            'sourceRecordDigest', 'observation'])
        && v.sourceRecordDigest === expected[observed].sourceRecordDigest);
          const o = v.observation;
          check(hasKeys(o, ['status', 'evidenceRef']) && TARGET_STATES.includes(o.status)
        && (isId(o.evidenceRef) || (o.evidenceRef === null && ['not_checked',
          'lookup_unavailable'].includes(o.status))));
          const evidence = state.evidence.get(o.evidenceRef);
          const bound = (o.evidenceRef === currentEvidenceRef && currentEvidenceRef !== null)
        || !!(evidence && evidence.kind === 'resource'
          && evidence.sourceIdentityRef === context.sourceIdentityRef
          && state.subjectSets.get(evidence.reference).has(item.artifactRef.contentDigest));
          if (!bound || ['not_checked', 'lookup_unavailable'].includes(o.status)) {
            receiptCounts.unavailableTargets += 1n;
          }
          if (['nonexistent', 'wrong_owner'].includes(o.status)) {
            receiptCounts.historicalTargets += 1n;
          }
          // eslint-disable-next-line no-await-in-loop -- One protected frame, no row HTTP.
          await frame({
            kind: 'target', ...expected[observed], ...o, evidenceBound: bound,
          });
          observed += 1;
        } else {
          check(!validated && eof && observed === expected.length && v.kind === 'validation'
        && hasKeys(v, ['kind', 'descriptor']));
          check(sameExportDescriptor(begin, validateExportDescriptor(
            v.descriptor,
            true,
          )), 'VALIDATION_FAILED');
          validated = true;
        }
  }
  check(begin !== null && validated && observed === expected.length, 'VALIDATION_FAILED');
  check(COUNT_KEYS.every((k) => count(counts[k]) === begin.counts[k]), 'COUNT_MISMATCH');
  check(hash.toString('hex') === begin.datasetDigest, 'DATASET_MISMATCH');
  receiptCounts.exports += 1n;
  receiptCounts.rows += counts.total;
  item.wave.keys.forEach((key) => state.exportedKeys.add(nameKey(key)));
  const exportMetadata = {
    kind: 'export',
    artifactRef: { ...item.artifactRef },
    sourceIdentityRef: context.sourceIdentityRef,
    waveId: begin.waveId,
    epoch: begin.epoch,
    manifestDigest: begin.manifestDigest,
    descriptorDigest: sha256(stableJson(begin)),
    datasetDigest: begin.datasetDigest,
    sourceFingerprint: begin.sourceFingerprint,
    fenceFingerprint: begin.fenceFingerprint,
    rowEncoding: begin.rowEncoding,
    counts: begin.counts,
  };
  await frame(exportMetadata);
  return exportMetadata;
}

async function loadInput(inputRef, context, signal) {
  check(isId(inputRef), 'INVALID_INPUT');
  const ref = reference(await context.resolveInput(inputRef, { signal }));
  const input = await readJson(context.artifactStore, ref, JSON_BYTES, signal);
  const scope = checkInput(input, inputRef, context);
  return { input, inputDigest: ref.contentDigest, scope };
}

/** Shared review predicate; subjects and captures are already input-bound evidence. */
function recordEvidence(record, digest, candidates, evidence, sourceIdentityRef, hasSubject) {
  const supportRefs = [...Object.values(record.semantics), ...Object.values(record.execution),
    ...(record.newContract ? ['contextRef', 'authRef', 'mappingRef', 'differencesRef']
      .map((key) => record.newContract[key]) : [])];
  const support = candidates.find((e) => e.kind === 'record_support'
    && e.ownerRef === record.ownerRef && hasSubject(e, digest)
    && supportRefs.every((ref) => hasSubject(e, ref)));
  const covered = !!support && record.source.sourceIdentityRef === sourceIdentityRef
    && record.consumers.every((c) => {
      const e = evidence.get(c.deploymentRef);
      return e?.kind === 'deployment' && e.sourceIdentityRef === sourceIdentityRef
        && hasSubject(e, `${c.repo}@${c.commit}:${c.path}:${c.role}`);
    });
  const signoff = evidence.get(record.review.reference);
  const boundSignoff = signoff?.kind === 'owner_signoff'
    && signoff.sourceIdentityRef === sourceIdentityRef && signoff.ownerRef === record.ownerRef
    && signoff.reference === record.review.reference && hasSubject(signoff, digest);
  return {
    support, covered, boundSignoff, ownerSignoffRef: boundSignoff ? signoff.reference : null,
  };
}

function boundDistinctNames(snapshot) {
  check(Array.isArray(snapshot?.names), 'INVALID_RESPONSE');
  check(snapshot.names.length <= JSON_BYTES, 'BYTE_LIMIT');
  let bytes = 0;
  const seen = new Set();
  snapshot.names.forEach((name) => {
    check(hasKeys(name, ['product', 'flagName']) && isText(name.product)
      && isText(name.flagName), 'INVALID_RESPONSE');
    bytes += Buffer.byteLength(name.product) + Buffer.byteLength(name.flagName) + 64;
    check(bytes <= JSON_BYTES, 'BYTE_LIMIT');
    const key = nameKey(name);
    check(!seen.has(key), 'INVALID_RESPONSE');
    seen.add(key);
  });
  return snapshot;
}

/**
 * Read one record through the existing approved input/envelope/capture chain.
 * No names source, export RPC, artifact writer or management binding is invoked.
 * Metadata remains bounded; bulk captures use the existing verified stream reader.
 */
export async function createPreparedReadOperation(inputRef, context, signal) {
  check(context && isText(context.environment) && isId(context.sourceIdentityRef)
    && typeof context.resolveInput === 'function'
    && typeof context.artifactStore?.openVerified === 'function'
    && isId(context.migrationLeadRef) && isDecimal(context.limits?.artifactBytes)
    && context.limits.artifactBytes !== '0', 'BINDING_UNAVAILABLE');
  const operation = {
    ...context,
    limits: { ...context.limits },
    [VERIFIED_CAPTURES]: { references: new Set(), bytes: 0 },
  };
  const loaded = await loadInput(inputRef, operation, signal);
  const { input, scope } = loaded;
  const evidence = new Map();
  const subjectSets = new Map();
  let evidenceBytes = 0;
  for (const ref of input.evidence) {
    // eslint-disable-next-line no-await-in-loop -- One bounded metadata envelope.
    const e = await readEvidence(operation, ref, scope, signal);
    evidenceBytes += Buffer.byteLength(stableJson(e));
    check(evidenceBytes <= JSON_BYTES, 'BYTE_LIMIT');
    check(!evidence.has(e.reference));
    evidence.set(e.reference, e);
    subjectSets.set(e.reference, new Set(e.subjects));
  }
  for (const kind of ['stored', 'source', 'runtime', 'owner']) {
    const indexed = input.index.sources[kind];
    const e = evidence.get(indexed.evidenceRef);
    check(e && e.kind === kind, 'UNRESOLVED');
    if (kind === 'stored') {
      check(e.sourceIdentityRef === operation.sourceIdentityRef, 'UNRESOLVED');
    } else {
      const snapshot = boundDistinctNames(input.inventoryInputs[kind]);
      check(snapshot.status === indexed.status && snapshot.evidenceRef === indexed.evidenceRef
        && snapshot.sourceIdentityRef === e.sourceIdentityRef
        && snapshot.names.every((n) => subjectSets.get(e.reference).has(nameKey(n))), 'UNRESOLVED');
    }
  }
  const candidates = [...evidence.values()].filter((e) => e.kind === 'record_support');
  const recordIds = new Set();
  /** @type {Map<string, Awaited<ReturnType<typeof readCapturedExport>>>} */
  const exportsByRef = new Map();
  const exportBindings = new Map();
  let recordBytes = 0;
  async function loadRecord(recordId) {
    check(recordIds.size < 32 && !recordIds.has(recordId), 'BYTE_LIMIT');
    const entries = input.index.records.filter((entry) => entry.recordId === recordId);
    check(entries.length === 1, 'UNRESOLVED');
    const [entry] = entries;
    const body = await readJson(operation.artifactStore, entry.artifactRef, 65536, signal);
    check(hasKeys(body, ['schemaVersion', 'record']) && body.schemaVersion === '1');
    recordBytes += Buffer.byteLength(stableJson(body));
    check(recordBytes + evidenceBytes <= JSON_BYTES, 'BYTE_LIMIT');
    const record = importReady(input.index, entry, body.record);
    const reviewed = recordEvidence(
      record,
      entry.recordDigest,
      candidates,
      evidence,
      operation.sourceIdentityRef,
      (e, subject) => subjectSets.get(e.reference).has(subject),
    );
    check(reviewed.covered && reviewed.boundSignoff, 'UNRESOLVED');
    const exports = input.exports.filter((item) => {
      check(hasKeys(item, ['artifactRef', 'wave', 'approvalRef']));
      checkWave(item.wave, input);
      return item.wave.keys.some((key) => nameKey(key) === nameKey(record.source));
    });
    check(exports.length === 1, 'BINDING_MISMATCH');
    const state = {
      input,
      evidence,
      subjectSets,
      exportedKeys: new Set(),
      counts: {
        exports: 0n, rows: 0n, unavailableTargets: 0n, historicalTargets: 0n,
      },
    };
    const key = stableJson(exports[0].artifactRef);
    let exportMetadata = exportsByRef.get(key);
    if (exportMetadata) {
      check(exportBindings.get(key) === stableJson(exports[0]), 'BINDING_MISMATCH');
    }
    if (!exportMetadata) {
      exportMetadata = await readCapturedExport(
        exports[0],
        state,
        operation,
        async () => {},
        signal,
      );
      exportsByRef.set(key, exportMetadata);
      exportBindings.set(key, stableJson(exports[0]));
    }
    const result = {
      ...loaded,
      record,
      evidence,
      captureRef: { ...reviewed.support.capture },
      exportMetadata,
      pageRows: exports[0].wave.pageRows,
      waveKeys: exports[0].wave.keys,
      context: operation,
    };
    recordIds.add(recordId);
    return result;
  }
  return Object.freeze({
    loadRecord,
    /** Only refs fully validated by this operation can enter the second pass. */
    async* rows(artifactRef) {
      check(exportsByRef.has(stableJson(artifactRef)), 'BINDING_MISMATCH');
      for await (const frame of readFrames(
        operation.artifactStore,
        artifactRef,
        operation.limits.artifactBytes,
        signal,
      )) {
        if (frame.kind === 'page') {
          for (const { row, text } of rowSlices(frame.page.payload)) {
            yield {
              product: row[3],
              flagName: row[4],
              sourceId: row[0],
              organizationId: row[1],
              brandId: row[2],
              sourceRecordDigest: sha256(text),
            };
          }
        }
      }
    },
  });
}

/** Standalone compatibility entrypoint; batch callers share one explicit operation. */
export async function loadPreparedRecord(inputRef, recordId, context, signal) {
  const operation = await createPreparedReadOperation(inputRef, context, signal);
  return operation.loadRecord(recordId);
}

async function abortPending(pending) {
  try {
    await pending?.abort();
  } catch {
    // Never replace a primary or UNKNOWN outcome.
  }
}

async function beginCandidate(loaded, context, signal) {
  const pending = await context.artifactStore.beginCreate({ signal });
  const frame = async (value) => {
    const data = `${JSON.stringify(value)}\n`;
    check(Buffer.byteLength(data) <= FRAME_BYTES, 'BYTE_LIMIT');
    await pending.write(data);
  };
  const state = {
    ...loaded,
    evidence: new Map(),
    exportedKeys: new Set(),
    counts: Object.fromEntries([
      'names', 'records', 'unresolvedRecords', 'unmatchedNames', 'unverifiedCoverage',
      'exports', 'rows', 'unavailableTargets', 'historicalTargets', 'ownerSignoffs',
    ].map((k) => [k, 0n])),
  };
  try {
    await frame({
      kind: 'header',
      schemaVersion: '1',
      inputRef: state.input.inputRef,
      environment: context.environment,
      sourceIdentityRef: context.sourceIdentityRef,
      inputDigest: state.inputDigest,
      scopeDigest: state.scope,
      repositoryManifestDigest: sha256(stableJson(context.canonicalRepositories)),
    });
  } catch (error) {
    await abortPending(pending);
    throw error;
  }
  return { pending, frame, state };
}

async function populateCandidate(job, context, signal) {
  const { state, frame } = job;
  const { input, scope } = state;
  const subjectSets = new Map();
  const firstEvidence = new Map();
  const deploymentBySubject = new Map();
  const supportByOwnerDigest = new Map();
  const repositories = new Map(input.repositories.map((repo) => [repo.name, repo]));
  const intendedKeys = new Set(input.keys.map(nameKey));
  state.subjectSets = subjectSets;
  let evidenceBytes = 0;
  for (const ref of input.evidence) {
    // eslint-disable-next-line no-await-in-loop -- Authenticate one capture at a time.
    const evidence = await readEvidence(context, ref, scope, signal);
    evidenceBytes += Buffer.byteLength(stableJson(evidence));
    check(evidenceBytes <= JSON_BYTES, 'BYTE_LIMIT');
    check(!state.evidence.has(evidence.reference));
    state.evidence.set(evidence.reference, evidence);
    const subjects = new Set(evidence.subjects);
    subjectSets.set(evidence.reference, subjects);
    const kindSource = `${evidence.kind}:${evidence.sourceIdentityRef}`;
    if (['catalog', 'lifecycle'].includes(evidence.kind)
      && evidence.sourceIdentityRef === context.sourceIdentityRef
      && !firstEvidence.has(kindSource)
      && context.requiredRoutines.every((name) => subjects.has(name))) {
      firstEvidence.set(kindSource, evidence);
    }
    subjects.forEach((subject) => {
      if (evidence.kind === 'deployment') {
        const key = `${evidence.sourceIdentityRef}:${subject}`;
        if (!deploymentBySubject.has(key)) {
          deploymentBySubject.set(key, evidence);
        }
      } else if (evidence.kind === 'record_support' && isDigest(subject)) {
        const key = `${evidence.ownerRef}:${subject}`;
        if (!supportByOwnerDigest.has(key)) {
          supportByOwnerDigest.set(key, []);
        }
        supportByOwnerDigest.get(key).push(evidence);
      }
    });
    // eslint-disable-next-line no-await-in-loop -- Keep protected evidence writes backpressured.
    await frame({
      kind: 'evidence',
      reference: evidence.reference,
      evidenceKind: evidence.kind,
      ownerRef: evidence.ownerRef,
      artifactRef: evidence.artifactRef,
      captureRef: evidence.capture,
      scopeDigest: evidence.scopeDigest,
    });
  }
  const evidenceFor = (kind, identity = context.sourceIdentityRef) => firstEvidence.get(`${kind}:${identity}`);
  const hasSubject = (evidence, subject) => subjectSets.get(evidence.reference).has(subject);
  let stored;
  try {
    stored = await context.namesSource.listDistinctNames({
      environment: context.environment, signal,
    });
  } catch {
    stored = {
      status: 'blocked', evidenceRef: null, sourceIdentityRef: null, names: [],
    };
  }
  const sources = { ...input.inventoryInputs, stored: boundDistinctNames(stored) };
  const inventory = await discoverInventory({ environment: context.environment, inputs: sources });
  for (const kind of ['stored', 'source', 'runtime', 'owner']) {
    const s = sources[kind];
    const e = state.evidence.get(s.evidenceRef);
    if (s.status !== 'complete' || !e || e.kind !== kind
      || e.sourceIdentityRef !== s.sourceIdentityRef
      || !s.names.every((n) => hasSubject(e, nameKey(n)))
      || (kind === 'stored' && s.sourceIdentityRef !== context.sourceIdentityRef)) {
      state.counts.unverifiedCoverage += 1n;
    }
    if (input.index.sources[kind].status !== s.status
      || input.index.sources[kind].evidenceRef !== s.evidenceRef) {
      state.counts.unverifiedCoverage += 1n;
    }
  }
  for (const name of context.canonicalRepositories) {
    const repo = repositories.get(name);
    const deployment = repo?.commit
      ? deploymentBySubject.get(`${context.sourceIdentityRef}:${name}@${repo.commit}`) : null;
    const covered = !!deployment;
    if (!covered) {
      state.counts.unverifiedCoverage += 1n;
    }
    // eslint-disable-next-line no-await-in-loop -- Per-repository metadata, not row accumulation.
    await frame({
      kind: 'repository',
      name,
      commit: repo?.commit || null,
      deploymentEvidenceRef: covered ? deployment.reference : null,
    });
  }
  for (const kind of ['catalog', 'lifecycle']) {
    const e = evidenceFor(kind);
    if (!e || !context.requiredRoutines.every((name) => hasSubject(e, name))) {
      state.counts.unverifiedCoverage += 1n;
    }
  }
  const mappings = new Map();
  for (const entry of input.index.records) {
    // eslint-disable-next-line no-await-in-loop -- One protected semantic record.
    const body = await readJson(context.artifactStore, entry.artifactRef, 65536, signal);
    check(hasKeys(body, ['schemaVersion', 'record']) && body.schemaVersion === '1');
    const { record } = body;
    check(recordDigest(record) === entry.recordDigest, 'ARTIFACT_INTEGRITY');
    let reviewed = true;
    try {
      reviewedRecord(input.index, entry, record);
    } catch (error) {
      if (!(error instanceof MigrationError) || error.code !== 'UNRESOLVED') {
        throw error;
      }
      reviewed = false;
    }
    const { covered, boundSignoff, ownerSignoffRef } = recordEvidence(
      record,
      entry.recordDigest,
      supportByOwnerDigest.get(`${record.ownerRef}:${entry.recordDigest}`) || [],
      state.evidence,
      context.sourceIdentityRef,
      hasSubject,
    );
    if (!covered) {
      reviewed = false;
    }
    const key = nameKey(record.source);
    if (mappings.has(key)) {
      reviewed = false;
    }
    mappings.set(key, entry.recordId);
    state.counts.records += 1n;
    if (!reviewed || !boundSignoff) {
      state.counts.unresolvedRecords += 1n;
    }
    if (boundSignoff) {
      state.counts.ownerSignoffs += 1n;
    }
    // eslint-disable-next-line no-await-in-loop -- Stream only refs/digests.
    await frame({
      kind: 'record',
      recordId: entry.recordId,
      recordDigest: entry.recordDigest,
      artifactRef: { ...entry.artifactRef },
      disposition: record.disposition,
      review: reviewed ? 'reviewed' : 'unresolved',
      ownerSignoffRef,
    });
  }
  const names = new Set();
  for (const item of inventory.names) {
    const key = nameKey(item);
    names.add(key);
    state.counts.names += 1n;
    if (!mappings.has(key) || !intendedKeys.has(key)) {
      state.counts.unmatchedNames += 1n;
    }
    // eslint-disable-next-line no-await-in-loop -- One name's protected decision reference.
    await frame({
      kind: 'name',
      product: item.product,
      flagName: item.flagName,
      sources: item.sources,
      recordId: mappings.get(key) || null,
    });
  }
  mappings.forEach((unused, key) => {
    if (!names.has(key)) {
      state.counts.unmatchedNames += 1n;
    }
  });
}

async function finishCandidate(job) {
  const { pending, frame, state } = job;
  state.input.keys.forEach((key) => {
    if (!state.exportedKeys.has(nameKey(key))) {
      state.counts.unverifiedCoverage += 1n;
    }
  });
  const counts = Object.fromEntries(Object.entries(state.counts).map(([k, v]) => [k, count(v)]));
  await frame({
    kind: 'terminal',
    schemaVersion: '1',
    status: 'candidate',
    inputRef: state.input.inputRef,
    inputDigest: state.inputDigest,
    scopeDigest: state.scope,
    counts,
    ownerSignoff: 'required',
  });
  const ack = await pending.complete();
  return Object.freeze({
    stage: 'ledger',
    code: 'CANDIDATE',
    count: counts.records,
    artifactRef: Object.freeze({
      artifactId: ack.artifactId,
      contentDigest: ack.contentDigest,
      cipherDigest: ack.cipherDigest,
    }),
  });
}

async function ownedOperation(context, run) {
  let failed = false;
  let primary;
  let result;
  let cleanup = 'complete';
  try {
    result = await run({
      ...context,
      [VERIFIED_CAPTURES]: { references: new Set(), bytes: 0 },
    });
  } catch (error) {
    failed = true;
    primary = error;
  }
  try {
    await context.disposeOwnedBindings();
  } catch {
    cleanup = 'unavailable';
  }
  if (failed) {
    if (primary instanceof MigrationError) {
      throw primary;
    }
    throw new MigrationError('ledger', 'SOURCE_UNAVAILABLE');
  }
  // A cleanup error does not turn an acknowledged artifact into a fictional rollback.
  return Object.freeze({ ...result, cleanup });
}

/**
 * Compose only explicit existing bindings. No credential discovery, client construction,
 * SDK, backend, service, executable or live operation exists at module import/construction.
 * @param {ReconciliationContext} context Approved bootstrap; fixtures are not deployment proof.
 * @returns {{reconcile: Function, exportApprovedWave: Function}}
 */
export
function createReconciliationBindings(context) {
  check(context && isText(context.environment) && context.environment.length > 0
    && isId(context.sourceIdentityRef) && typeof context.resolveInput === 'function'
    && typeof context.namesSource?.listDistinctNames === 'function'
    && context.artifactStore && typeof context.artifactStore.openVerified === 'function'
    && typeof context.artifactStore.beginCreate === 'function'
    && typeof context.disposeOwnedBindings === 'function'
    && Array.isArray(context.canonicalRepositories) && context.canonicalRepositories.length > 0
    && context.canonicalRepositories.every((r) => isText(r) && r.length > 0)
    && new Set(context.canonicalRepositories).size === context.canonicalRepositories.length
    && (context.requiredRoutines === undefined || Array.isArray(context.requiredRoutines))
    && isId(context.migrationLeadRef) && isDecimal(context.limits?.artifactBytes)
    && context.limits.artifactBytes !== '0', 'BINDING_UNAVAILABLE');
  const bound = {
    ...context,
    limits: { ...context.limits },
    canonicalRepositories: [...context.canonicalRepositories],
    requiredRoutines: [...new Set([...ROUTINES, ...(context.requiredRoutines || [])])],
  };
  check(bound.requiredRoutines.every(isText));
  return Object.freeze({
    /** Produce only a protected candidate; stored wave refs never cause an export RPC. */
    reconcile(inputRef, { signal } = {}) {
      return ownedOperation(bound, async (operation) => {
        cancelled(signal);
        let job;
        try {
          const loaded = await loadInput(inputRef, operation, signal);
          job = await beginCandidate(loaded, operation, signal);
          await populateCandidate(job, operation, signal);
          for (const item of loaded.input.exports) {
            // eslint-disable-next-line no-await-in-loop -- Read retained artifact, no writer RPC.
            await readCapturedExport(item, job.state, operation, job.frame, signal);
          }
          return await finishCandidate(job);
        } catch (error) {
          await abortPending(job?.pending);
          throw error instanceof MigrationError
            ? new MigrationError(error.stage, error.code, error.recoveryRef)
            : new MigrationError('ledger', 'SOURCE_UNAVAILABLE');
        }
      });
    },
    /** Explicit export needs an app capability and captured frozen-wave approval. */
    exportApprovedWave(waveRef, { signal } = {}) {
      return ownedOperation(bound, async (operation) => {
        cancelled(signal);
        let job;
        let retainedExportRef;
        try {
          check(
            isId(waveRef) && typeof operation.resolveWave === 'function'
            && typeof operation.authorizeExport === 'function' && operation.resourceReader,
            'ACCESS_BLOCKED',
          );
          const resolved = await operation.resolveWave(waveRef, { signal });
          check(hasKeys(resolved, ['inputRef', 'wave', 'approvalRef']));
          const loaded = await loadInput(resolved.inputRef, operation, signal);
          checkWave(resolved.wave, loaded.input);
          const approval = await readEvidence(
            operation,
            resolved.approvalRef,
            sha256(stableJson(resolved.wave)),
            signal,
          );
          check(approval.kind === 'wave_approval' && ['frozen',
            'export'].every((s) => approval.subjects.includes(s))
    && approval.ownerRef === operation.migrationLeadRef
            && approval.sourceIdentityRef === operation.sourceIdentityRef, 'ACCESS_BLOCKED');
          const source = await operation.authorizeExport({
            waveRef,
            wave: resolved.wave,
            approval,
            environment: operation.environment,
            sourceIdentityRef: operation.sourceIdentityRef,
            signal,
          });
          check(source && source.sourceIdentityRef === operation.sourceIdentityRef
            && typeof source.rpc === 'function', 'ACCESS_BLOCKED');
          job = await beginCandidate(loaded, operation, signal);
          await populateCandidate(job, operation, signal);
          const visibility = [...job.state.evidence.values()].find(
            (e) => qualifiedVisibility(e, operation.environment, operation.sourceIdentityRef),
          );
          const resourceInspector = createPageResourceInspector({
            reader: operation.resourceReader,
            visibility,
            limits: operation.limits.resources,
            environment: operation.environment,
            sourceIdentityRef: operation.sourceIdentityRef,
            signal,
            capture: async (value) => {
              await job.frame(value);
              return job.pending.artifactId;
            },
          });
          const manifest = await exportWave({
            wave: resolved.wave,
            writerSource: source,
            artifactStore: operation.artifactStore,
            resourceInspector,
            signal,
          });
          const artifactRef = Object.freeze(reference({
            artifactId: manifest.artifactId,
            contentDigest: manifest.contentDigest,
            cipherDigest: manifest.cipherDigest,
          }));
          retainedExportRef = artifactRef;
          await readCapturedExport(
            { artifactRef, wave: resolved.wave, approvalRef: resolved.approvalRef },
            job.state,
            operation,
            job.frame,
            signal,
            job.pending.artifactId,
          );
          const candidate = await finishCandidate(job);
          return { ...candidate, manifest };
        } catch (error) {
          await abortPending(job?.pending);
          // Normalize even before ack: bindings may rethrow another invocation's marked error.
          const failure = error instanceof MigrationError
            ? new MigrationError(error.stage, error.code, error.recoveryRef)
            : new MigrationError('ledger', 'SOURCE_UNAVAILABLE');
          if (retainedExportRef) {
            Object.defineProperty(failure, COMPLETED_EXPORT_REF, { value: retainedExportRef });
          }
          throw failure;
        }
      });
    },
  });
}

/** Whitelist ordinary CLI output, including callbacks supplied by the existing bootstrap. */
export
function candidateSummary(value) {
  check(hasKeys(value, ['stage', 'code', 'count', 'artifactRef', 'cleanup'], ['manifest'])
    && value.stage === 'ledger' && value.code === 'CANDIDATE' && isDecimal(value.count)
    && ['complete', 'unavailable'].includes(value.cleanup), 'INVALID_RESPONSE');
  const ref = reference(value.artifactRef);
  const result = {
    stage: 'ledger',
    code: 'CANDIDATE',
    count: value.count,
    artifactRef: {
      artifactId: ref.artifactId,
      contentDigest: ref.contentDigest,
      cipherDigest: ref.cipherDigest,
    },
    cleanup: value.cleanup,
  };
  if (Object.hasOwn(value, 'manifest')) {
    const m = value.manifest;
    check(hasKeys(m, ['schemaVersion', 'status', 'artifactId', 'contentDigest', 'cipherDigest',
      'datasetDigest', 'counts', 'policyRef', 'rowEncoding']) && m.schemaVersion === '1'
      && m.status === 'validated' && isId(m.artifactId) && isDigest(m.contentDigest)
      && isDigest(m.cipherDigest) && isDigest(m.datasetDigest) && isId(m.policyRef)
      && m.rowEncoding === 'legacy-rows-v1' && hasKeys(m.counts, COUNT_KEYS)
      && COUNT_KEYS.every((k) => isDecimal(m.counts[k])), 'INVALID_RESPONSE');
    result.manifest = {
      schemaVersion: '1',
      status: 'validated',
      artifactId: m.artifactId,
      contentDigest: m.contentDigest,
      cipherDigest: m.cipherDigest,
      datasetDigest: m.datasetDigest,
      counts: Object.fromEntries(COUNT_KEYS.map((k) => [k, m.counts[k]])),
      policyRef: m.policyRef,
      rowEncoding: m.rowEncoding,
    };
  }
  return result;
}
