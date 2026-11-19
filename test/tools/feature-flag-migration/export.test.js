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
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Response as ManagedResponse } from '@adobe/fetch';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'mocha';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  compareKeys, exportWave, isDecimal, readEnvelope, rowSlices,
} from '../../../tools/feature-flag-migration/export.js';
import { exportFixture, id, protectedFixture } from '../../fixtures/feature-flag-migration/protected-store.js';

const digest = (v) => createHash('sha256').update(v).digest('hex');
async function exercise(options, check) {
  const source = await exportFixture(options);

  const f = await protectedFixture({ slow: true });

  try {
    await check(source, f, () => exportWave({ ...source, artifactStore: f.store }));
  } finally {
    await f.close();
  }
}

describe('migration exact-byte complete exporter', () => {
  it('exports explicit false/org and brand overrides, then fresh-validates before completion', async () => {
    await exercise({}, async (source, f, run) => {
      const manifest = await run();

      assert.deepEqual(manifest.counts, {
        total: '4', true: '2', false: '2', brand: '2', organization: '2',
      });

      assert.equal(manifest.datasetDigest, source.descriptor.datasetDigest);

      assert.deepEqual(source.requests.map((x) => x.path), ['begin', 'page', 'page', 'validate']
        .map((x) => `/rpc/wrpc_legacy_ff_export_${x}`));

      assert.equal(f.stats.completes, 1);

      assert.equal(f.stats.maxPendingWrites, 1);

      assert(!JSON.stringify(manifest).includes(source.wave.waveId));

      const ajv = new Ajv2020();

      const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/manifest.schema.json', import.meta.url), 'utf8'));

      assert.equal(ajv.compile(schema)(manifest), true);

      const receipt = f.receipts.get(manifest.artifactId);

      const frames = [];

      for await (const chunk of await f.store.openVerified(receipt)) {
        frames.push(chunk);
      }

      const data = Buffer.concat(frames).toString();

      assert(data.includes('legacy-rows-v1'));

      assert(data.includes('targetObservation'));

      assert(data.includes('not_checked'));
    });
  });

  it('accepts a genuinely empty frozen wave without synthesizing absent assignments', async () => {
    await exercise({ rowTexts: [] }, async (source, f, run) => {
      assert.equal((await run()).counts.total, '0');

      assert.equal(source.requests.filter((x) => x.path.endsWith('_page')).length, 1);
    });
  });

  it('streams beyond the HTTP row cap with bounded chunks and no concurrent pending writes', async () => {
    const base = (await exportFixture()).rowTexts[0];

    const rows = Array.from({ length: 1201 }, (_, n) => base.replace(id(101), id(1000 + n)));

    await exercise({ rowTexts: rows, pageRows: 500 }, async (source, f, run) => {
      assert.equal((await run()).counts.total, '1201');

      assert.equal(source.requests.filter((x) => x.path.endsWith('_page')).length, 3);

      assert.equal(f.stats.maxPendingWrites, 1);

      assert(f.stats.maxChunkBytes < 1048576 * 2);
    });
  });

  it('streams multiple approved product/name keys without changing source row identity', async () => {
    const base = await exportFixture();

    const rowTexts = [base.rowTexts[0].replace('LLMO', 'ASO'), ...base.rowTexts.slice(1)];

    await exercise({ rowTexts }, async (source, f, run) => {
      Object.assign(source.wave, {
        keys: [
          { product: 'ASO', flagName: 'synthetic_gate' },
          { product: 'LLMO', flagName: 'synthetic_gate' },
        ],
      });

      assert.equal((await run()).counts.total, '4');
    });
  });

  it('retains exact targets with wrong-owner/unavailable protected observations, never remaps', async () => {
    await exercise({}, async (source, f) => {
      const manifest = await exportWave({
        ...source,
        artifactStore: f.store,
        resourceLookup: async ({ brandId }) => ({
          status: brandId ? 'wrong_owner' : 'lookup_unavailable',
          evidenceRef: brandId ? id(888) : null,
        }),
      });

      const parts = [];

      for await (const chunk of await f.store.openVerified(f.receipts.get(manifest.artifactId))) {
        parts.push(chunk);
      }

      const frames = Buffer.concat(parts).toString().trim().split('\n')
        .map((x) => JSON.parse(x));

      const rows = frames.filter((x) => x.kind === 'page')
        .flatMap((x) => [...rowSlices(x.page.payload)].map((v) => v.text));

      assert.deepEqual(rows, source.rowTexts);

      const observations = frames.filter((x) => x.kind === 'targetObservation');

      assert.deepEqual(
        observations.map((x) => x.observation.status),
        ['lookup_unavailable', 'wrong_owner', 'lookup_unavailable', 'wrong_owner'],
      );
    });
  });

  it('aborts its pending ciphertext on a raw upstream failure without exposing the cause', async () => {
    await exercise({
      mutate: (op, answer) => {
        if (op === 'page') {
          throw Error('SYNTHETIC_PRIVATE_SENTINEL');
        }

        return answer;
      },
    }, async (source, f, run) => {
      await assert.rejects(run, (error) => error.code === 'SOURCE_UNAVAILABLE'
        && !String(error).includes('SYNTHETIC_PRIVATE_SENTINEL'));

      assert.equal(f.stats.aborts, 1);

      assert.equal(f.stats.completes, 0);
    });
  });

  it('keeps exact comma-space/UTF8/escape/microsecond row bytes', async () => {
    const s = await exportFixture();

    const slices = [...rowSlices(`[${s.rowTexts.join(',')}]`)];

    assert.deepEqual(slices.map((x) => x.text), s.rowTexts);

    assert.equal(slices[1].row[8], 'synthetic "reviewer" \\u0000 \n😀');

    assert.equal(slices[0].row[6], '2026-01-02 03:04:05.123456+00');

    assert.notEqual(digest(slices[0].text), digest(JSON.stringify(slices[0].row)));
  });

  it('uses C UTF8 byte order rather than JS UTF16 or locale ordering', () => {
    assert(compareKeys(['LLMO', '\ue000', id(1)], ['LLMO', '\u{10000}', id(1)]) < 0);

    assert('\ue000' > '\u{10000}');
    // Deliberate counterexample to ordinary JS lexical order.
  });

  it('keeps bigint strings lossless and refuses unsafe/native-impossible forms', () => {
    assert(isDecimal('9007199254740993'));

    assert(isDecimal('9223372036854775807'));

    for (const n of [9007199254740992, '-1', '01', '9223372036854775808', '1e3']) {
      assert(!isDecimal(n));
    }
  });

  for (const [label, mutate] of [
    ['refused begin', (op, a) => (op === 'begin' ? { status: 'error', code: 'WAVE_NOT_ADMISSIBLE' } : a)],
    ['wrong begin epoch', (op, a) => (op === 'begin' ? { ...a, epoch: '2' } : a)],
    ['wrong wave', (op, a) => (op === 'page' ? { ...a, waveId: id(999) } : a)],
    ['wrong export', (op, a) => (op === 'page' ? { ...a, exportId: id(999) } : a)],
    ['mid-export invalidation', (op, a) => (op === 'page' ? { status: 'error', code: 'BASELINE_INVALIDATED' } : a)],
    ['missing EOF', (op, a) => {
      if (op === 'page') {
        const changed = { ...a };

        delete changed.eof;

        return changed;
      }

      return a;
    }],
    ['wrong cursor echo', (op, a) => (op === 'page' ? { ...a, cursor: { product: 'LLMO', flagName: 'synthetic_gate', id: id(99) } } : a)],
    ['wrong next cursor', (op, a) => (op === 'page' ? { ...a, nextCursor: null } : a)],
    ['mismatched payload bytes', (op, a) => (op === 'page' ? { ...a, payload: `${a.payload} ` } : a)],
    ['wrong page count', (op, a) => (op === 'page' ? { ...a, count: a.count + 1 } : a)],
    ['truncated complete-looking EOF', (op, a) => (op === 'page' ? { ...a, eof: true } : a)],
    ['stalled empty page', (op, a) => (op === 'page' ? {
      ...a, payload: '[]', payloadDigest: digest('[]'), count: 0, nextCursor: null, eof: false,
    } : a)],
    ['schema change at final', (op, a) => (op === 'validate' ? { ...a, sourceFingerprint: 'd'.repeat(64) } : a)],
    ['fence change at final', (op, a) => (op === 'validate' ? { ...a, fenceFingerprint: 'd'.repeat(64) } : a)],
    ['serializer version unavailable', (op, a) => (op === 'validate' ? new Response('SYNTHETIC_PRIVATE_SENTINEL', { status: 409 }) : a)],
    ['final refusal', (op, a) => (op === 'validate' ? { status: 'error', code: 'BASELINE_INVALIDATED' } : a)],
    ['missing fresh valid proof', (op, a) => {
      if (op === 'validate') {
        const changed = { ...a };

        delete changed.valid;

        return changed;
      }

      return a;
    }],
    ['wrong final epoch', (op, a) => (op === 'validate' ? { ...a, epoch: '2' } : a)],
    ['re-serialized row bytes', (op, a) => {
      const payload = op === 'page' ? JSON.stringify(JSON.parse(a.payload)) : null;

      return payload === null ? a : { ...a, payload, payloadDigest: digest(payload) };
    }],
    ['duplicate payload with mismatched cursor', (op, a) => {
      if (op !== 'page') {
        return a;
      }

      const row = [...rowSlices(a.payload)][0].text;

      const payload = `[${row},${row}]`;

      return { ...a, payload, payloadDigest: digest(payload) };
    }],
    ['changed data with unchanged Boolean totals', (op, a) => {
      if (op !== 'page') {
        return a;
      }

      const payload = a.payload.replace('reviewer', 'another');

      return { ...a, payload, payloadDigest: digest(payload) };
    }],
    ['wrong original counts', (op, a) => (op === 'begin' ? {
      ...a,
      counts: {
        total: '5', true: '3', false: '2', brand: '2', organization: '3',
      },
    } : a)],
  ]) {
    it(`rejects actual validator counterexample: ${label}`, async () => {
      await exercise({ mutate }, async (source, f, run) => {
        await assert.rejects(run);

        assert.equal(f.stats.completes, 0);
      });
    });
  }

  it('rejects an unrelated wave key even with consistent counts/hash', async () => {
    await exercise({}, async (source, f, run) => {
      Object.assign(source.wave.keys[0], { flagName: 'other_gate' });

      await assert.rejects(run, { code: 'BINDING_MISMATCH' });
    });
  });

  it('does not use a wrong/unavailable source binding or a compatibility GET', async () => {
    await exercise({}, async (source, f, run) => {
      Object.assign(source.writerSource, { sourceIdentityRef: id(999) });

      await assert.rejects(run, { code: 'BINDING_UNAVAILABLE' });

      assert.equal(source.requests.length, 0);
    });
  });

  for (const payload of ['{}', '[null]', '[[null]]', '[', '[[true],]', '[]junk', '[[]]']) {
    it(`rejects malformed or wrong-shape rows ${JSON.stringify(payload)}`, () => {
      assert.throws(() => [...rowSlices(payload)]);
    });
  }

  it('rejects decoded NUL but preserves literal backslash-u0000', async () => {
    const s = await exportFixture();

    const row = JSON.parse(s.rowTexts[0]);

    row[8] = '\0';

    assert.throws(() => [...rowSlices(JSON.stringify([row]))]);

    row[8] = '\\u0000';

    assert.equal([...rowSlices(JSON.stringify([row]))][0].row[8], '\\u0000');
  });

  it('enforces actual response bytes, fatal UTF8, denial and cancellation', async () => {
    await assert.rejects(() => readEnvelope(new Response(' '.repeat(1048577))), { code: 'BYTE_LIMIT' });

    await assert.rejects(() => readEnvelope(new Response(new Uint8Array([0xff]))));

    await assert.rejects(() => readEnvelope(new Response('private', { status: 403 })));

    const c = new AbortController();

    c.abort();

    await exercise({}, async (source, f) => {
      await assert.rejects(() => exportWave({
        ...source, artifactStore: f.store, signal: c.signal,
      }));

      assert.equal(f.stats.completes, 0);
    });
  });

  for (const shape of ['web', 'managed-node']) {
    for (const failCleanup of [false, true]) {
      it(`review1: disposes unread ${shape} denial body; cleanup failure=${failCleanup}`, async () => {
        let reads = 0;

        let disposals = 0;

        let body;

        let response;

        let close;

        if (shape === 'web') {
          body = new ReadableStream({
            pull(controller) {
              reads += 1;

              controller.enqueue(new Uint8Array([1]));

              controller.close();
            },
            cancel() {
              disposals += 1;

              if (failCleanup) {
                throw Error('SYNTHETIC_CLEANUP');
              }
            },
          }, { highWaterMark: 0 });

          response = new Response(body, { status: 403 });

          close = async () => {
            try {
              await body.cancel();
            } catch {
              /* Synthetic cleanup. */
            }
          };
        } else {
          body = new Readable({
            read() {
              reads += 1;

              this.push('SYNTHETIC_PRIVATE_SENTINEL');

              this.push(null);
            },
          });

          const destroy = body.destroy.bind(body);

          body.destroy = () => {
            disposals += 1;

            if (failCleanup) {
              throw Error('SYNTHETIC_CLEANUP');
            }

            return destroy();
          };

          response = new ManagedResponse(body, { status: 403 });

          assert.equal(typeof response.body.destroy, 'function');

          close = async () => {
            destroy();
          };
        }

        try {
          await assert.rejects(() => readEnvelope(response), { code: 'SOURCE_UNAVAILABLE' });

          assert.equal(disposals, 1);

          assert.equal(reads, 0);
        } finally {
          await close();
        }
      });
    }
  }

  it('review1: bounds all manifest count fields to native bigint without a custom validator', async () => {
    const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/manifest.schema.json', import.meta.url), 'utf8'));

    const validate = new Ajv2020().compile(schema);

    const base = {
      schemaVersion: '1',
      status: 'validated',
      artifactId: id(1),
      contentDigest: 'a'.repeat(64),
      cipherDigest: 'b'.repeat(64),
      datasetDigest: 'c'.repeat(64),
      counts: {
        total: '0', true: '0', false: '0', brand: '0', organization: '0',
      },
      policyRef: id(2),
      rowEncoding: 'legacy-rows-v1',
    };

    for (const field of Object.keys(base.counts)) {
      for (const value of ['0', '1', '9223372036854775807', '9223372036854775808',
        '9999999999999999999', '10000000000000000000', '01', '-1', '1e3']) {
        const candidate = structuredClone(base);

        candidate.counts[field] = value;

        assert.equal(validate(candidate), isDecimal(value), `${field} native bound`);
      }
    }
  });

  it('review1: continues valid short nonfinal pages before the declared row ceiling', async () => {
    await exercise({ rowsPerPage: 1, pageRows: 500 }, async (source, f, run) => {
      assert.equal((await run()).counts.total, '4');

      const pages = source.requests.filter((r) => r.path.endsWith('_page'));

      assert.equal(pages.length, 4);

      assert.equal(pages[0].body.p_request.cursor, null);

      assert.equal(source.requests.filter((r) => r.path.endsWith('_validate')).length, 1);

      assert.equal(f.stats.completes, 1);
    });
  });

  it('review1: rejects only the duplicate-order witness with otherwise consistent data', async () => {
    const first = (await exportFixture()).rowTexts[0];

    await exercise({ rowTexts: [first, first], pageRows: 2 }, async (source, f, run) => {
      await assert.rejects(run, { code: 'CURSOR_MISMATCH' });

      assert.equal(f.stats.completes, 0);
    });
  });

  for (const changed of [{ true: '3', false: '1' }, { brand: '3', organization: '1' }]) {
    it(`review1: reconciles independent categories ${Object.keys(changed).join('/')}`, async () => {
      await exercise(
        {
          mutate: (op, answer) => (op === 'begin' || op === 'validate'
            ? { ...answer, counts: { ...answer.counts, ...changed } } : answer),
        },
        async (source, f, run) => {
          await assert.rejects(run, { code: 'COUNT_MISMATCH' });

          assert.equal(f.stats.completes, 0);
        },
      );
    });
  }
  it('review2: reconciles actual page count independently of the pageRows ceiling', async () => {
    await exercise({
      mutate: (operation, answer) => (operation === 'page'
        ? { ...answer, count: answer.count - 1 } : answer),
    }, async (source, f, run) => {
      await assert.rejects(run, { code: 'COUNT_MISMATCH' });
      assert.equal(f.stats.completes, 0);
      assert.equal(f.stats.aborts, 1);
    });
  });

  it('review2: fatal UTF8 refusal is independent of valid JSON syntax', async () => {
    const bytes = Buffer.concat([Buffer.from('{"status":"ok","label":"'),
      Buffer.from([0xff]), Buffer.from('"}')]);
    const lossy = new TextDecoder('utf-8').decode(bytes);
    assert.equal(JSON.parse(lossy).status, 'ok');
    await assert.rejects(() => readEnvelope(new Response(bytes)), { code: 'INVALID_RESPONSE' });
  });

  it('review2: mid-export abort after actual work rejects without a manifest and cleans its artifact', async () => {
    await exercise({}, async (source, f) => {
      const controller = new AbortController();
      let observations = 0;
      const resourceLookup = async () => {
        observations += 1;
        assert(f.stats.writes > 0);
        controller.abort('SYNTHETIC_ABORT');
        return { status: 'lookup_unavailable', evidenceRef: null };
      };
      await assert.rejects(() => exportWave({
        ...source,
        artifactStore: f.store,
        resourceLookup,
        signal: controller.signal,
      }), { code: 'ARTIFACT_FAILED' });
      assert.equal(observations, 1);
      assert(f.stats.writes > 0);
      assert.equal(f.stats.completes, 0);
      assert.equal(f.stats.aborts, 1);
      assert.equal(source.requests.filter((request) => request.path.endsWith('_validate')).length, 0);
    });
  });
  it('uses one bounded validated page inspection and preserves exact payload bytes', async () => {
    await exercise({}, async (source, f) => {
      const calls = [];
      const resourceInspector = {
        async inspectPage(pairs) {
          calls.push(structuredClone(pairs));
          assert(pairs.length <= source.wave.pageRows);
          return pairs.map((pair) => ({ ...pair, status: 'current_pair', evidenceRef: id(888) }));
        },
      };
      const manifest = await exportWave({ ...source, artifactStore: f.store, resourceInspector });
      assert.equal(calls.length, 2);
      assert.equal(manifest.datasetDigest, source.descriptor.datasetDigest);
      const chunks = [];
      for await (const chunk of await f.store.openVerified(f.receipts.get(manifest.artifactId))) {
        chunks.push(chunk);
      }
      const frames = Buffer.concat(chunks).toString().trim().split('\n')
        .map(JSON.parse);
      assert.deepEqual(
        frames.filter((frame) => frame.kind === 'page')
          .flatMap((frame) => [...rowSlices(frame.page.payload)].map((row) => row.text)),
        source.rowTexts,
      );
      assert(frames.filter((frame) => frame.kind === 'targetObservation')
        .every((frame) => frame.observation.status === 'current_pair'));
    });
  });

  it('refuses simultaneous point and page inspection before begin or artifact creation', async () => {
    await exercise({}, async (source, f) => {
      await assert.rejects(() => exportWave({
        ...source,
        artifactStore: f.store,
        resourceLookup: async () => { throw Error('unexpected point call'); },
        resourceInspector: { inspectPage: async () => { throw Error('unexpected page call'); } },
      }), { code: 'INVALID_INPUT' });
      assert.equal(source.requests.length, 0);
      assert.equal(f.stats.writes, 0);
    });
  });

  it('does not inspect an invalid complete page or accept substituted observation pairs', async () => {
    await exercise({
      mutate: (operation, answer) => (operation === 'page' ? { ...answer, count: 1 } : answer),
    }, async (source, f) => {
      let calls = 0;
      await assert.rejects(() => exportWave({
        ...source,
        artifactStore: f.store,
        resourceInspector: {
          inspectPage: async () => {
            calls += 1;
            return [];
          },
        },
      }), { code: 'COUNT_MISMATCH' });
      assert.equal(calls, 0);
    });
    await exercise({}, async (source, f) => {
      await assert.rejects(() => exportWave({
        ...source,
        artifactStore: f.store,
        resourceInspector: {
          inspectPage: async (pairs) => pairs.map((pair) => ({
            ...pair, organizationId: id(999), status: 'current_pair', evidenceRef: id(888),
          })),
        },
      }), { code: 'INVALID_RESPONSE' });
      assert.equal(f.stats.completes, 0);
    });
  });

  it('deduplicates a shared owner pair across distinct ordered keys before the exporter inspector', async () => {
    const base = (await exportFixture()).rowTexts[0];
    const second = JSON.parse(base);
    second[0] = id(105);
    second[4] = 'synthetic_gate_2';
    second[5] = true;
    await exercise({ rowTexts: [base, JSON.stringify(second)], pageRows: 2 }, async (source, f) => {
      source.wave.keys.push({ product: 'LLMO', flagName: second[4] });
      const calls = [];
      const manifest = await exportWave({
        ...source,
        artifactStore: f.store,
        resourceInspector: {
          async inspectPage(pairs) {
            calls.push(structuredClone(pairs));
            assert.deepEqual(pairs, [{ organizationId: second[1], brandId: null }]);
            return pairs.map((pair) => ({ ...pair, status: 'current_pair', evidenceRef: id(888) }));
          },
        },
      });
      assert.equal(calls.length, 1);
      assert.equal(manifest.counts.total, '2');
      assert.equal(manifest.datasetDigest, source.descriptor.datasetDigest);
      const chunks = [];
      for await (const chunk of await f.store.openVerified({
        artifactId: manifest.artifactId,
        contentDigest: manifest.contentDigest,
        cipherDigest: manifest.cipherDigest,
      })) {
        chunks.push(chunk);
      }
      const frames = Buffer.concat(chunks).toString().trim().split('\n')
        .map(JSON.parse);
      const observations = frames.filter((frame) => frame.kind === 'targetObservation');
      assert.equal(observations.length, 2);
      assert.equal(new Set(observations.map((frame) => frame.sourceRecordDigest)).size, 2);
      assert(observations.every((frame) => frame.observation.status === 'current_pair'));
      assert.deepEqual(
        frames.filter((frame) => frame.kind === 'page')
          .flatMap((frame) => [...rowSlices(frame.page.payload)].map((row) => row.text)),
        source.rowTexts,
      );
    });
  });
});
