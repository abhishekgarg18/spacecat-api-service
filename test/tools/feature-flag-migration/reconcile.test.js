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
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Response as ManagedResponse, keepAliveNoCache } from '@adobe/fetch';
import nock from 'nock';
import sinon from 'sinon';
import { describe, it } from 'mocha';
import Ajv2020 from 'ajv/dist/2020.js';
import {
  candidateSummary, createPageResourceInspector, createReconciliationBindings,
  reconciliationFailure, reconciliationScope,
} from '../../../tools/feature-flag-migration/reconcile.js';
import { exportWave } from '../../../tools/feature-flag-migration/export.js';
import { runCli } from '../../../tools/feature-flag-migration/cli.js';
import {
  MigrationError, recordDigest, safeFailure, sha256, stableJson,
} from '../../../tools/feature-flag-migration/ledger.js';
import {
  exportFixture, id, protectedFixture, reviewedLedger,
} from '../../fixtures/feature-flag-migration/protected-store.js';

const ROUTINES = ['_validate_brand_primary_binding', '_brand24_serenity_on',
  '_clear_brand24_without_serenity', 'clear_brand24_on_brand_move',
  'clear_brand24_on_serenity_revoke', 'wrpc_set_brand24_enabled', 'wrpc_move_brandalf_org'];
const asRef = (r) => ({
  artifactId: r.artifactId,
  contentDigest: r.contentDigest,
  cipherDigest: r.cipherDigest,
});

async function fixture(options = {}) {
  const storageOptions = {};
  const f = await protectedFixture(storageOptions);
  try {
    const source = await exportFixture(options.sourceOptions);
    const { index, record } = reviewedLedger();
    record.source.sourceIdentityRef = source.wave.sourceIdentityRef;
    const putBytes = async (data) => {
      const p = await f.store.beginCreate();
      await p.write(data);
      return asRef(await p.complete());
    };
    const put = async (value) => putBytes(JSON.stringify(value));
    const entry = {
      recordId: record.recordId,
      artifactRef: await put({ schemaVersion: '1', record }),
      recordDigest: recordDigest(record),
      review: 'approved',
      readiness: 'import_ready',
    };
    index.records.push(entry);
    const input = {
      schemaVersion: '1',
      inputRef: id(700),
      environment: 'synthetic',
      sourceIdentityRef: source.wave.sourceIdentityRef,
      index,
      inventoryInputs: {},
      keys: structuredClone(source.wave.keys),
      repositories: options.repositories || [{
        name: record.consumers[0].repo,
        commit: record.consumers[0].commit,
      }],
      evidence: [],
      exports: [],
    };
    const scope = reconciliationScope(input);
    const capture = await put({ capture: 'synthetic owner-provided evidence, not deployed qualification' });
    const evidenceBodies = [];
    const evidence = async (kind, reference, subjects, ownerRef = id(900), scopeDigest = scope) => {
      const value = {
        schemaVersion: '1',
        reference,
        kind,
        environment: input.environment,
        sourceIdentityRef: input.sourceIdentityRef,
        scopeDigest,
        ownerRef,
        subjects,
        capture,
      };
      evidenceBodies.push(value);
      return put(value);
    };
    const names = [{ product: 'LLMO', flagName: 'synthetic_gate' }];
    const snapshots = {};
    for (const [n, kind] of ['stored', 'source', 'runtime', 'owner'].entries()) {
      const reference = id(610 + n);
      snapshots[kind] = {
        status: 'complete',
        evidenceRef: reference,
        sourceIdentityRef: input.sourceIdentityRef,
        names: structuredClone(names),
      };
      index.sources[kind] = { status: 'complete', evidenceRef: reference };
      // eslint-disable-next-line no-await-in-loop -- Seed immutable evidence serially.
      input.evidence.push(await evidence(
        kind,
        reference,
        names.map((k) => JSON.stringify([k.product, k.flagName])),
      ));
    }
    input.inventoryInputs = {
      source: snapshots.source,
      runtime: snapshots.runtime,
      owner: snapshots.owner,
    };
    const c = record.consumers[0];
    input.evidence.push(await evidence(
      'deployment',
      c.deploymentRef,
      [`${c.repo}@${c.commit}`, `${c.repo}@${c.commit}:${c.path}:${c.role}`],
    ));
    input.evidence.push(await evidence('catalog', id(620), ROUTINES));
    input.evidence.push(await evidence('lifecycle', id(621), ROUTINES));
    input.evidence.push(await evidence('visibility', id(622), ['organizations:id',
      'brands:id,organization_id',
      'organizations:unfiltered-requested-ids', 'brands:unfiltered-requested-ids']));
    input.evidence.push(await evidence(
      'owner_signoff',
      record.review.reference,
      [entry.recordDigest],
      record.ownerRef,
    ));
    input.evidence.push(await evidence('record_support', id(623), [entry.recordDigest,
      ...Object.values(record.semantics), ...Object.values(record.execution),
      ...['contextRef', 'authRef', 'mappingRef',
        'differencesRef'].map((key) => record.newContract[key])], record.ownerRef));
    input.evidence.push(await evidence(
      'resource',
      id(624),
      source.rowTexts.map((text) => sha256(text)),
    ));
    const approvalRef = await evidence(
      'wave_approval',
      id(625),
      ['frozen', 'export'],
      id(900),
      sha256(stableJson(source.wave)),
    );
    const manifest = await exportWave({
      ...source,
      artifactStore: f.store,
      resourceLookup: async () => ({ status: 'current_pair', evidenceRef: id(624) }),
    });
    const resourceIndex = evidenceBodies.findIndex((e) => e.kind === 'resource');
    evidenceBodies[resourceIndex].subjects = [manifest.contentDigest];
    input.evidence[resourceIndex] = await put(evidenceBodies[resourceIndex]);
    input.exports.push({
      artifactRef: asRef(manifest),
      wave: structuredClone(source.wave),
      approvalRef,
    });
    source.requests.length = 0;
    let inputArtifact;
    const save = async () => {
      inputArtifact = await put(input);
    };
    await save();
    const stats = {
      disposes: 0, names: 0, authorizations: 0, resourceRequests: [],
    };
    const rows = source.rowTexts.map((text) => JSON.parse(text));
    const orgs = new Set(rows.map((row) => row[1]));
    const brands = new Map(rows.filter((row) => row[2]).map((row) => [row[2], row[1]]));
    const context = {
      environment: input.environment,
      sourceIdentityRef: input.sourceIdentityRef,
      artifactStore: f.store,
      canonicalRepositories: input.repositories.map((repo) => repo.name),
      migrationLeadRef: id(900),
      limits: {
        artifactBytes: '16777216',
        resources: {
          rows: 50, responseBytes: 65536, urlBytes: 8192, deadlineMs: 1000,
        },
      },
      resolveInput: async (ref) => {
        assert.equal(ref, input.inputRef);
        return inputArtifact;
      },
      resolveWave: async (ref) => {
        assert.equal(ref, id(701));
        return { inputRef: input.inputRef, wave: source.wave, approvalRef };
      },
      authorizeExport: async () => {
        stats.authorizations += 1;
        return source.writerSource;
      },
      namesSource: {
        listDistinctNames: async () => {
          stats.names += 1;
          return snapshots.stored;
        },
      },
      resourceReader: {
        baseUrl: 'http://data-svc.internal',
        async request(url, request) {
          assert.equal(request.method, 'GET');
          assert.equal(request.headers.Prefer, 'count=exact');
          const ids = url.searchParams.get('id').slice(4, -1).split(',');
          assert(Buffer.byteLength(url.pathname + url.search) <= context.limits.resources.urlBytes);
          stats.resourceRequests.push({ table: url.pathname.slice(1), ids });
          const data = ids.flatMap((resourceId) => {
            if (url.pathname === '/organizations') {
              return orgs.has(resourceId) ? [{ id: resourceId }] : [];
            }
            return brands.has(resourceId)
              ? [{ id: resourceId, organization_id: brands.get(resourceId) }] : [];
          });
          const range = data.length ? `0-${data.length - 1}/${data.length}` : '*/0';
          if (options.resourceResponse) {
            return options.resourceResponse({
              url, ids, data, range,
            });
          }
          return new Response(JSON.stringify(data), { headers: { 'Content-Range': range } });
        },
      },
      disposeOwnedBindings: async () => {
        stats.disposes += 1;
        if (options.disposeError) {
          throw Error('SYNTHETIC_PRIVATE_SENTINEL');
        }
      },
    };
    const read = async (ref) => {
      const chunks = [];
      for await (const chunk of await f.store.openVerified(ref)) {
        chunks.push(chunk);
      }
      return Buffer.concat(chunks).toString();
    };
    return {
      f,
      input,
      entry,
      record,
      source,
      snapshots,
      context,
      stats,
      evidenceBodies,
      captureRef: capture,
      evidence,
      save,
      put,
      putBytes,
      read,
      storageOptions,
      approvalRef,
      orgs,
      brands,
      run: () => createReconciliationBindings(context).reconcile(input.inputRef),
      close: () => f.close(),
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

async function framesOf(x, result) {
  return (await x.read(result.artifactRef)).trim().split('\n').map(JSON.parse);
}

async function resourceInspectorFixture(x, request, captured) {
  const pending = await x.f.store.beginCreate();
  try {
    const inspector = createPageResourceInspector({
      reader: { baseUrl: 'http://data-svc.internal', request },
      visibility: x.evidenceBodies.find((e) => e.kind === 'visibility'),
      environment: x.context.environment,
      sourceIdentityRef: x.context.sourceIdentityRef,
      limits: x.context.limits.resources,
      capture: async (value) => {
        captured.push(value);
        await pending.write(`${JSON.stringify(value)}\n`);
        return pending.artifactId;
      },
    });
    return { inspector, close: () => pending.abort() };
  } catch (error) {
    await pending.abort();
    throw error;
  }
}

describe('offline live-reconciliation composition, not operational authorization', () => {
  it('streams a bound closed candidate from real encrypted evidence without any export RPC', async () => {
    const x = await fixture();
    try {
      const before = x.f.stats.completes;
      const result = await x.run();
      assert.equal(result.code, 'CANDIDATE');
      assert.equal(result.cleanup, 'complete');
      assert.equal(result.count, '1');
      assert.equal(x.f.stats.completes, before + 1);
      assert.equal(x.stats.disposes, 1);
      assert.equal(x.stats.authorizations, 0);
      assert.equal(x.stats.resourceRequests.length, 0);
      assert.equal(x.source.requests.length, 0);
      assert(!JSON.stringify(result).includes('synthetic_gate'));
      const frames = await framesOf(x, result);
      const terminal = frames.at(-1);
      assert.equal(terminal.status, 'candidate');
      assert.equal(terminal.ownerSignoff, 'required');
      assert.deepEqual(terminal.counts, {
        names: '1',
        records: '1',
        unresolvedRecords: '0',
        unmatchedNames: '0',
        unverifiedCoverage: '0',
        exports: '1',
        rows: '4',
        unavailableTargets: '0',
        historicalTargets: '0',
        ownerSignoffs: '1',
      });
      const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/reconciliation.schema.json', import.meta.url), 'utf8'));
      const valid = new Ajv2020().compile(schema);
      frames.forEach((frame) => assert.equal(valid(frame), true, JSON.stringify(valid.errors)));
      assert.equal(valid({ ...terminal, status: 'accepted' }), false);
      assert.equal(valid({ ...terminal, rawReceipt: {} }), false);
      const recorded = frames.find((frame) => frame.kind === 'export');
      assert.equal(recorded.datasetDigest, x.source.descriptor.datasetDigest);
      assert.deepEqual(recorded.counts, x.source.descriptor.counts);
      assert.equal(recorded.epoch, x.source.descriptor.epoch);
    } finally {
      await x.close();
    }
  });

  it('requires an application capability and approved wave before the composed exporter can start', async () => {
    const x = await fixture();
    try {
      for (const authorize of [undefined, async () => true, async () => {
        throw Error('SYNTHETIC_PRIVATE_SENTINEL');
      }]) {
        x.context.authorizeExport = authorize;
        const before = x.f.stats.completes;
        // eslint-disable-next-line no-await-in-loop -- Serial variants reuse one owned fixture.
        await assert.rejects(
          () => createReconciliationBindings(x.context).exportApprovedWave(id(701)),
        );
        assert.equal(x.f.stats.completes, before);
        assert.equal(x.source.requests.length, 0);
      }
      assert.equal(x.stats.disposes, 3);
    } finally {
      await x.close();
    }
  });

  it('performs only an explicitly capability-authorized export and captures bulk evidence in one candidate', async () => {
    const x = await fixture();
    try {
      const before = x.f.stats.completes;
      const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
      assert.equal(x.stats.authorizations, 1);
      assert.equal(x.stats.disposes, 1);
      assert.equal(x.f.stats.completes, before + 2);
      assert.equal(result.manifest.datasetDigest, x.source.descriptor.datasetDigest);
      assert.equal(x.source.requests.length, 4);
      assert(x.stats.resourceRequests.length > 0 && x.stats.resourceRequests.length <= 4);
      const frames = await framesOf(x, result);
      assert(frames.some((frame) => frame.kind === 'resource'));
      assert.equal(frames.at(-1).counts.unavailableTargets, '0');
      assert(frames.filter((frame) => frame.kind === 'target').every((frame) => (
        frame.evidenceRef === result.artifactRef.artifactId && frame.evidenceBound)));
      assert.equal(frames.at(-1).status, 'candidate');
    } finally {
      await x.close();
    }
  });

  it('keeps UNKNOWN client pins and retained ciphertext when disposal also fails', async () => {
    const x = await fixture({ disposeError: true });
    try {
      x.storageOptions.lostComplete = true;
      const before = x.f.stats.completes;
      let error;
      try {
        await x.run();
      } catch (caught) {
        error = caught;
      }
      const output = safeFailure(error);
      assert.equal(output.code, 'ARTIFACT_UNKNOWN');
      assert.deepEqual(
        Object.keys(output.recoveryRef).sort(),
        ['allocatedartifactId', 'expectedbyteLength', 'expectedcontentDigest'],
      );
      assert.equal(x.stats.disposes, 1);
      assert.equal(x.f.stats.completes, before + 1);
      assert.equal(x.f.stats.aborts, 0);
      assert(!JSON.stringify(output).includes('SYNTHETIC_PRIVATE_SENTINEL'));
      const recovered = await x.f.store.openRecovery(output.recoveryRef);
      const chunks = [];
      for await (const chunk of recovered.stream) {
        chunks.push(chunk);
      }
      assert.equal(JSON.parse(Buffer.concat(chunks).toString().trim().split('\n')
        .at(-1)).status, 'candidate');
    } finally {
      await x.close();
    }
  });
  for (const [label, change, field] of [
    ['partial source is not empty success', (x) => {
      Object.assign(x.snapshots.stored, { status: 'partial' });
    }, 'unverifiedCoverage'],
    ['new distinct name reopens mapping', (x) => {
      x.snapshots.stored.names.push({ product: 'ASO', flagName: 'new_name' });
    }, 'unmatchedNames'],
    ['unavailable source retains other candidates', (x) => {
      Object.assign(x.context.namesSource, {
        listDistinctNames: async () => {
          throw Error('SYNTHETIC_PRIVATE_SENTINEL');
        },
      });
    }, 'unverifiedCoverage'],
    ['missing deployment blocks coverage', (x) => {
      x.context.canonicalRepositories.push('other-repo');
    }, 'unverifiedCoverage'],
    ['incomplete owner review stays unresolved', (x) => {
      Object.assign(x.input.index.records[0], { review: 'unresolved', readiness: 'blocked' });
    }, 'unresolvedRecords'],
    ['missing evidence is not UUID proof', (x) => {
      Object.assign(x.input, { evidence: [] });
    }, 'unverifiedCoverage'],
    ['missing exports never imply absence', (x) => {
      Object.assign(x.input, { exports: [] });
    }, 'unverifiedCoverage'],
  ]) {
    it(label, async () => {
      const x = await fixture();
      try {
        change(x);
        await x.save();
        const result = await x.run();
        const frames = await framesOf(x, result);
        assert.equal(result.code, 'CANDIDATE');
        assert(BigInt(frames.at(-1).counts[field]) > 0n);
        assert.equal(frames.at(-1).ownerSignoff, 'required');
        assert.equal(x.source.requests.length, 0);
        assert.equal(x.stats.disposes, 1);
      } finally {
        await x.close();
      }
    });
  }

  it('does not convert a retained input/semantic-record integrity failure into an empty candidate', async () => {
    const x = await fixture();
    try {
      x.input.index.records[0].recordDigest = 'f'.repeat(64);
      await x.save();
      const before = x.f.stats.completes;
      await assert.rejects(x.run, { code: 'ARTIFACT_INTEGRITY' });
      assert.equal(x.stats.disposes, 1);
      assert.equal(x.f.stats.completes, before);
      assert.equal(x.f.stats.aborts, 1);
    } finally {
      await x.close();
    }
  });

  it('returns an acknowledged candidate rather than fabricating rollback on disposal failure', async () => {
    const x = await fixture({ disposeError: true });
    try {
      const result = await x.run();
      assert.equal(result.cleanup, 'unavailable');
      assert.equal(result.code, 'CANDIDATE');
      assert.equal((await framesOf(x, result)).at(-1).status, 'candidate');
      assert.equal(x.f.stats.aborts, 0);
      assert(!JSON.stringify(result).includes('SYNTHETIC_PRIVATE_SENTINEL'));
    } finally {
      await x.close();
    }
  });

  it('preserves known bad-ack integrity/no-reference and retains the actual object', async () => {
    const x = await fixture();
    try {
      x.storageOptions.wrongDigest = true;
      let error;
      try {
        await x.run();
      } catch (caught) {
        error = caught;
      }
      assert.equal(error.code, 'ARTIFACT_INTEGRITY');
      assert.equal(error.recoveryRef, undefined);
      assert.equal(x.f.stats.aborts, 0);
      assert.equal(x.stats.disposes, 1);
    } finally {
      await x.close();
    }
  });

  for (const mutate of [
    (frames) => {
      Object.assign(frames[0], { sourceIdentityRef: id(999) });
    },
    (frames) => {
      Object.assign(frames[0].descriptor, { epoch: '2' });
    },
    (frames) => {
      frames.splice(-1);
    },
    (frames) => {
      Object.assign(frames.find((v) => v.kind === 'page').page, { payloadDigest: 'f'.repeat(64) });
    },
    (frames) => {
      Object.assign(frames.find((v) => v.kind === 'targetObservation'), { sourceRecordDigest: 'f'.repeat(64) });
    },
    (frames) => {
      Object.assign(frames.at(-1).descriptor, { valid: false });
    },
    (frames) => {
      frames.push({ kind: 'unexpected' });
    },
  ]) {
    it('refuses independently corrupted authenticated capture framing/bindings without a new writer read', async () => {
      const x = await fixture();
      try {
        const frames = (await x.read(x.input.exports[0].artifactRef)).trim().split('\n').map(JSON.parse);
        mutate(frames);
        x.input.exports[0].artifactRef = await x.putBytes(`${frames.map((v) => JSON.stringify(v)).join('\n')}\n`);
        await x.save();
        await assert.rejects(x.run);
        assert.equal(x.stats.disposes, 1);
        assert.equal(x.source.requests.length, 0);
      } finally {
        await x.close();
      }
    });
  }

  it('bounds actual input bytes before JSON allocation and keeps upstream data out of errors', async () => {
    const x = await fixture();
    try {
      const oversized = await x.putBytes(' '.repeat(1048577));
      x.context.resolveInput = async () => oversized;
      let error;
      try {
        await x.run();
      } catch (caught) {
        error = caught;
      }
      assert.equal(error.code, 'BYTE_LIMIT');
      assert.deepEqual(safeFailure(error), { stage: 'ledger', code: 'BYTE_LIMIT' });
      assert.equal(x.stats.disposes, 1);
    } finally {
      await x.close();
    }
  });

  it(
    'rejects a wrong input environment and an invalid frozen approval before any RPC',
    async () => {
      const x = await fixture();
      try {
        x.input.environment = 'other';
        await x.save();
        await assert.rejects(
          () => createReconciliationBindings(x.context).exportApprovedWave(id(701)),
          { code: 'INVALID_LEDGER' },
        );
        assert.equal(x.source.requests.length, 0);
        x.input.environment = 'synthetic';
        await x.save();
        const ref = await x.evidence(
          'wave_approval',
          id(800),
          ['export'],
          id(900),
          sha256(stableJson(x.source.wave)),
        );
        x.context.resolveWave = async () => ({
          inputRef: x.input.inputRef,
          wave: x.source.wave,
          approvalRef: ref,
        });
        await assert.rejects(
          () => createReconciliationBindings(x.context).exportApprovedWave(id(701)),
          { code: 'ACCESS_BLOCKED' },
        );
        assert.equal(x.source.requests.length, 0);
        assert.equal(x.stats.authorizations, 0);
      } finally {
        await x.close();
      }
    },
  );

  it(
    'cancels a mid-query operation and preserves the primary failure through cleanup',
    async () => {
      const x = await fixture({ disposeError: true });
      try {
        const controller = new AbortController();
        x.context.resourceReader.request = async () => {
          controller.abort('SYNTHETIC_PRIVATE_SENTINEL');
          throw Error('SYNTHETIC_PRIVATE_SENTINEL');
        };
        let error;
        try {
          await createReconciliationBindings(x.context).exportApprovedWave(
            id(701),
            { signal: controller.signal },
          );
        } catch (caught) {
          error = caught;
        }
        assert.equal(error.code, 'ABORTED');
        assert.equal(x.stats.disposes, 1);
        assert.equal(x.source.requests.filter((v) => v.path.endsWith('_validate')).length, 0);
        assert(!JSON.stringify(safeFailure(error)).includes('SYNTHETIC_PRIVATE_SENTINEL'));
      } finally {
        await x.close();
      }
    },
  );

  it('projects only a closed candidate callback result, never arbitrary bootstrap data', () => {
    assert.throws(() => candidateSummary({
      stage: 'ledger',
      code: 'CANDIDATE',
      count: { target: id(1) },
    }));
    assert.throws(
      () => createReconciliationBindings({ environment: 'synthetic' }),
      { code: 'BINDING_UNAVAILABLE' },
    );
  });

  it('deduplicates page pairs into existing PK projections without remapping or soft-status policy', async () => {
    const x = await fixture();
    const pending = await x.f.store.beginCreate();
    try {
      const a = id(801);
      const b = id(802);
      const missing = id(899);
      const orgs = new Set([a, b]);
      const brands = new Map([[id(811), a], [id(812), b]]);
      const requests = [];
      const captured = [];
      const reader = {
        baseUrl: 'http://data-svc.internal',
        request: async (url) => {
          const ids = url.searchParams.get('id').slice(4, -1).split(',');
          requests.push({ path: url.pathname, ids });
          const rows = ids.flatMap((resourceId) => {
            if (url.pathname === '/organizations') {
              return orgs.has(resourceId) ? [{ id: resourceId }] : [];
            }
            return brands.has(resourceId)
              ? [{ id: resourceId, organization_id: brands.get(resourceId) }] : [];
          });
          return new Response(JSON.stringify(rows), {
            headers: {
              'Content-Range': rows.length ? `0-${rows.length - 1}/${rows.length}` : '*/0',
            },
          });
        },
      };
      const visibility = x.evidenceBodies.find((e) => e.kind === 'visibility');
      const inspector = createPageResourceInspector({
        reader,
        visibility,
        environment: x.context.environment,
        sourceIdentityRef: x.context.sourceIdentityRef,
        limits: x.context.limits.resources,
        capture: async (v) => {
          captured.push(v);
          await pending.write(`${JSON.stringify(v)}\n`);
          return pending.artifactId;
        },
      });
      const pairs = [{ organizationId: a, brandId: id(811) }, {
        organizationId: a,
        brandId: id(812),
      },
      { organizationId: a, brandId: id(813) }, { organizationId: missing, brandId: id(811) },
      { organizationId: a, brandId: null }, { organizationId: a, brandId: id(811) }];
      const before = structuredClone(pairs);
      const result = await inspector.inspectPage(pairs);
      assert.deepEqual(
        result.map((v) => v.status),
        ['current_pair', 'wrong_owner', 'nonexistent', 'nonexistent', 'current_pair',
          'current_pair'],
      );
      assert.deepEqual(pairs, before);
      assert.equal(requests.length, 2);
      assert.deepEqual(requests[0].ids, [a, missing]);
      assert.equal(requests[1].ids.length, 3);
      assert.equal(captured.length, 2);
      assert(result.every((v) => v.evidenceRef === pending.artifactId));
      assert.equal((await inspector.inspectPage([])).length, 0);
      assert.equal(requests.length, 2);
    } finally {
      await pending.abort();
      await x.close();
    }
  });

  for (const [label, response] of [
    ['row cap', () => new Response('[]', { headers: { 'Content-Range': '0-0/2' } })],
    ['missing exact count', () => new Response('[]')],
    ['unknown total', () => new Response('[]', { headers: { 'Content-Range': '*/*' } })],
    ['duplicate ID', ({ ids }) => new Response(JSON.stringify([{ id: ids[0] },
      { id: ids[0] }]), { headers: { 'Content-Range': '0-1/2' } })],
    ['unexpected ID', () => new Response(
      JSON.stringify([{ id: id(999) }]),
      { headers: { 'Content-Range': '0-0/1' } },
    )],
    ['malformed JSON', () => new Response(
      'SYNTHETIC_PRIVATE_SENTINEL',
      { headers: { 'Content-Range': '*/0' } },
    )],
    ['malformed UTF8', () => new Response(
      Buffer.from([0xff]),
      { headers: { 'Content-Range': '*/0' } },
    )],
    ['response byte bound', () => new Response(
      `${' '.repeat(65537)}[]`,
      { headers: { 'Content-Range': '*/0' } },
    )],
    ['HTTP denial', () => new Response('SYNTHETIC_PRIVATE_SENTINEL', { status: 403 })],
  ]) {
    it(
      `treats ${label} as unavailable, never RLS omission/missing or a per-row retry`,
      async () => {
        const x = await fixture({ resourceResponse: response });
        try {
          const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
          const frames = await framesOf(x, result);
          assert.equal(result.code, 'CANDIDATE');
          assert.equal(frames.at(-1).counts.unavailableTargets, '4');
          assert.equal(frames.at(-1).counts.historicalTargets, '0');
          assert(x.stats.resourceRequests.length <= 4);
          assert(frames.filter((v) => v.kind === 'resource').every((v) => v.outcome === 'lookup_unavailable'));
          assert(!JSON.stringify(result).includes('SYNTHETIC_PRIVATE_SENTINEL'));
        } finally {
          await x.close();
        }
      },
    );
  }

  for (const [label, rows, urlBytes] of [['row', 1, 8192], ['URL byte', 50, 125]]) {
    it(`chunks on the independent ${label} budget with no cross-page cache`, async () => {
      const x = await fixture();
      try {
        // Four source rows on one page make the distinct-ID chunks genuinely nontrivial.
        x.source.wave.pageRows = 4;
        x.source.descriptor.pageRows = 4;
        const approvalRef = await x.evidence(
          'wave_approval',
          id(810),
          ['frozen', 'export'],
          id(900),
          sha256(stableJson(x.source.wave)),
        );
        x.context.resolveWave = async () => ({
          inputRef: x.input.inputRef,
          wave: x.source.wave,
          approvalRef,
        });
        Object.assign(x.context.limits.resources, { rows, urlBytes });
        const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
        assert.equal((await framesOf(x, result)).at(-1).counts.unavailableTargets, '0');
        assert(x.stats.resourceRequests.every((q) => q.ids.length === 1));
        assert(x.stats.resourceRequests.length > 2);
        const before = x.stats.resourceRequests.length;
        await createReconciliationBindings(x.context).exportApprovedWave(id(701));
        assert.equal(x.stats.resourceRequests.length, before * 2);
      } finally {
        await x.close();
      }
    });
  }

  it('does not request resources without resolved visibility evidence', async () => {
    const x = await fixture();
    try {
      x.input.evidence.splice(x.evidenceBodies.findIndex((e) => e.kind === 'visibility'), 1);
      await x.save();
      const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
      assert.equal(x.stats.resourceRequests.length, 0);
      assert.equal((await framesOf(x, result)).at(-1).counts.unavailableTargets, '4');
    } finally {
      await x.close();
    }
  });

  for (const managed of [false, true]) {
    it(`disposes rejected ${managed ? 'NodeReadable' : 'WHATWG'} bodies without reading them`, async () => {
      let reads = 0;
      let disposed = 0;
      const body = managed ? new Readable({
        read() {
          reads += 1;
          this.push('SYNTHETIC_PRIVATE_SENTINEL');
        },
        destroy(error, done) {
          disposed += 1;
          done(error);
        },
      }) : new ReadableStream({
        pull() {
          reads += 1;
        },
        cancel() {
          disposed += 1;
        },
      }, { highWaterMark: 0 });
      let used = false;
      const x = await fixture({
        resourceResponse: () => {
          if (used) {
            return new Response('', { status: 403 });
          }
          used = true;
          return managed ? new ManagedResponse(
            body,
            { status: 403 },
          ) : new Response(body, { status: 403 });
        },
      });
      try {
        await createReconciliationBindings(x.context).exportApprovedWave(id(701));
        assert.equal(reads, 0);
        assert.equal(disposed, 1);
      } finally {
        if (managed) {
          body.destroy();
        }
        await x.close();
      }
    });
  }

  it(
    'refuses unsupported routes, invalid query budgets and irreducibly oversized URLs',
    async () => {
      const x = await fixture();
      try {
        const base = {
          reader: x.context.resourceReader,
          visibility: undefined,
          limits: x.context.limits.resources,
          environment: x.context.environment,
          sourceIdentityRef: x.context.sourceIdentityRef,
          capture: async () => id(1),
        };
        assert.throws(() => createPageResourceInspector({
          ...base,
          reader: { ...base.reader, baseUrl: 'http://data-svc-balanced.internal' },
        }), { code: 'BINDING_MISMATCH' });
        assert.throws(() => createPageResourceInspector({
          ...base,
          reader: { ...base.reader, baseUrl: 'SYNTHETIC_PRIVATE_SENTINEL' },
        }), { code: 'INVALID_INPUT' });
        for (const limits of [undefined, { ...base.limits, rows: 0 }, {
          ...base.limits,
          responseBytes: 1048577,
        }]) {
          assert.throws(() => createPageResourceInspector({ ...base, limits }));
        }
        const inspector = createPageResourceInspector({
          ...base,
          limits: {
            ...base.limits,
            urlBytes: 1,
          },
        });
        await assert.rejects(() => inspector.inspectPage([{
          organizationId: id(1),
          brandId: null,
        }]), { code: 'BYTE_LIMIT' });
        assert.equal(x.stats.resourceRequests.length, 0);
      } finally {
        await x.close();
      }
    },
  );

  it('retains a source UNKNOWN completion while aborting only its still-pending candidate', async () => {
    const x = await fixture({ disposeError: true });
    try {
      const rpc = x.source.writerSource.rpc.bind(x.source.writerSource);
      x.source.writerSource.rpc = async (...args) => {
        const result = await rpc(...args);
        if (args[0].endsWith('_validate')) {
          x.storageOptions.lostComplete = true;
        }
        return result;
      };
      const before = x.f.stats.completes;
      let error;
      try {
        await createReconciliationBindings(x.context).exportApprovedWave(id(701));
      } catch (caught) {
        error = caught;
      }
      assert.equal(error.code, 'ARTIFACT_UNKNOWN');
      assert.deepEqual(reconciliationFailure(error), safeFailure(error));
      assert.equal(Object.hasOwn(reconciliationFailure(error), 'retainedExportRef'), false);
      assert.equal(x.f.stats.completes, before + 1);
      assert.equal(x.f.stats.aborts, 1);
      assert.equal(x.stats.disposes, 1);
      const recovered = await x.f.store.openRecovery(error.recoveryRef);
      const chunks = [];
      for await (const chunk of recovered.stream) {
        chunks.push(chunk);
      }
      assert.equal(JSON.parse(Buffer.concat(chunks).toString().trim().split('\n')
        .at(-1)).kind, 'validation');
      assert(!JSON.stringify(safeFailure(error)).includes('SYNTHETIC_PRIVATE_SENTINEL'));
    } finally {
      await x.close();
    }
  });
  it('does not equate projection-only evidence with unfiltered visibility or RLS omission proof', async () => {
    const x = await fixture();
    try {
      const at = x.evidenceBodies.findIndex((e) => e.kind === 'visibility');
      const v = { ...x.evidenceBodies[at], subjects: ['organizations:id', 'brands:id,organization_id'] };
      x.input.evidence[at] = await x.put(v);
      await x.save();
      const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
      assert.equal(x.stats.resourceRequests.length, 0);
      assert.equal((await framesOf(x, result)).at(-1).counts.unavailableTargets, '4');
    } finally { await x.close(); }
  });

  it('cancels before any input resolution, artifact creation or writer invocation', async () => {
    const x = await fixture();
    try {
      const controller = new AbortController();
      controller.abort('SYNTHETIC_PRIVATE_SENTINEL');
      x.context.resolveInput = async () => {
        throw Error('input must not be resolved');
      };
      const before = x.f.stats.completes;
      const bound = createReconciliationBindings(x.context);
      await assert.rejects(() => bound.reconcile(x.input.inputRef, { signal: controller.signal }), { code: 'ABORTED' });
      await assert.rejects(() => bound.exportApprovedWave(id(701), { signal: controller.signal }), { code: 'ABORTED' });
      assert.equal(x.f.stats.completes, before);
      assert.equal(x.source.requests.length, 0);
      assert.equal(x.stats.disposes, 2);
    } finally { await x.close(); }
  });

  it('reopens record review when values change without matching captured sign-off/support digests', async () => {
    const x = await fixture();
    try {
      x.record.newContract.defaultValue = true;
      x.entry.artifactRef = await x.put({ schemaVersion: '1', record: x.record });
      x.entry.recordDigest = recordDigest(x.record);
      await x.save();
      const frames = await framesOf(x, await x.run());
      assert.equal(frames.at(-1).counts.unresolvedRecords, '1');
      assert.equal(frames.at(-1).counts.ownerSignoffs, '0');
      assert.equal(frames.at(-1).status, 'candidate');
    } finally { await x.close(); }
  });
  it('does not turn a falsy thrown bootstrap failure into a successful return', async () => {
    const x = await fixture();
    try {
      const upstreamFailure = null;
      x.context.resolveInput = async () => {
        throw upstreamFailure;
      };
      await assert.rejects(x.run, { code: 'SOURCE_UNAVAILABLE' });
      assert.equal(x.stats.disposes, 1);
    } finally { await x.close(); }
  });

  it('refuses overlapping retained export scopes rather than double-counting rows', async () => {
    const x = await fixture();
    try {
      x.input.exports.push(structuredClone(x.input.exports[0]));
      await x.save();
      await assert.rejects(x.run, { code: 'BINDING_MISMATCH' });
      assert.equal(x.stats.disposes, 1);
      assert.equal(x.source.requests.length, 0);
    } finally { await x.close(); }
  });

  it('bounds distinct-name metadata without downloading target rows or accumulating an oversized union', async () => {
    const x = await fixture();
    try {
      x.snapshots.stored.names = [{ product: 'ASO', flagName: 'a'.repeat(1048577) }];
      await assert.rejects(x.run, { code: 'BYTE_LIMIT' });
      assert.equal(x.stats.disposes, 1);
      assert.equal(x.source.requests.length, 0);
    } finally { await x.close(); }
  });
  it('handles valid one-byte NDJSON fragmentation and multibyte text with linear copy work', async () => {
    const base = (await exportFixture()).rowTexts[0];
    const row = JSON.parse(base);
    row[8] = 'é🙂'.repeat(1600);
    const x = await fixture({ sourceOptions: { rowTexts: [JSON.stringify(row)] } });
    const sandbox = sinon.createSandbox();
    try {
      const artifact = x.input.exports[0].artifactRef;
      const open = x.f.store.openVerified.bind(x.f.store);
      let framing = false;
      let wireBytes = 0;
      let copiedBytes = 0;
      x.context.artifactStore = {
        ...x.f.store,
        openVerified: async (ref, options) => {
          const authenticated = await open(ref, options);
          if (ref.artifactId !== artifact.artifactId) {
            return authenticated;
          }
          return (async function* fragments() {
            for await (const chunk of authenticated) {
              for (let at = 0; at < chunk.byteLength; at += 1) {
                wireBytes += 1;
                framing = true;
                try {
                  yield chunk.subarray(at, at + 1);
                } finally { framing = false; }
              }
            }
          }());
        },
      };
      const concatenate = Buffer.concat;
      const { set } = Buffer.prototype;
      sandbox.stub(Buffer, 'concat').callsFake((parts, ...rest) => {
        if (framing) {
          copiedBytes += parts.reduce((sum, part) => sum + part.byteLength, 0);
        }
        return concatenate(parts, ...rest);
      });
      sandbox.stub(Buffer.prototype, 'set').callsFake(function copyInto(source, offset) {
        if (framing) {
          copiedBytes += source.byteLength;
        }
        return Reflect.apply(set, this, [source, offset]);
      });
      const result = await x.run();
      sandbox.restore();
      const frames = await framesOf(x, result);
      assert.equal(frames.at(-1).counts.rows, '1');
      assert.equal(frames.find((frame) => frame.kind === 'export').datasetDigest, x.source.descriptor.datasetDigest);
      assert(wireBytes > 10000);
      assert(
        copiedBytes <= wireBytes * 3,
        `framer copied ${copiedBytes} bytes for ${wireBytes} authenticated wire bytes`,
      );
    } finally {
      sandbox.restore();
      await x.close();
    }
  });

  for (const reverse of [false, true]) {
    it(`matches separate complete deployment captures to both repositories, reverse=${reverse}`, async () => {
      const second = { name: 'second-repo', commit: 'b'.repeat(40) };
      const x = await fixture({ repositories: [{ name: 'synthetic-repo', commit: 'a'.repeat(40) }, second] });
      try {
        const ref = await x.evidence('deployment', id(950), [`${second.name}@${second.commit}`]);
        if (reverse) {
          x.input.evidence.unshift(ref);
        } else { x.input.evidence.push(ref); }
        await x.save();
        const frames = await framesOf(x, await x.run());
        const repositories = frames.filter((frame) => frame.kind === 'repository');
        assert.equal(
          repositories.find((frame) => frame.name === 'synthetic-repo').deploymentEvidenceRef,
          x.record.consumers[0].deploymentRef,
        );
        assert.equal(
          repositories.find((frame) => frame.name === second.name).deploymentEvidenceRef,
          id(950),
        );
        assert.equal(frames.at(-1).counts.unverifiedCoverage, '0');
      } finally { await x.close(); }
    });
  }

  for (const problem of ['missing', 'wrong commit', 'unrelated source']) {
    it(`does not invent deployment coverage for ${problem}`, async () => {
      const second = { name: 'second-repo', commit: 'b'.repeat(40) };
      const x = await fixture({ repositories: [{ name: 'synthetic-repo', commit: 'a'.repeat(40) }, second] });
      try {
        if (problem !== 'missing') {
          let ref = await x.evidence(
            'deployment',
            id(950),
            [`${second.name}@${problem === 'wrong commit' ? 'c'.repeat(40) : second.commit}`],
          );
          if (problem === 'unrelated source') {
            ref = await x.put({ ...x.evidenceBodies.at(-1), sourceIdentityRef: id(999) });
          }
          x.input.evidence.push(ref);
        }
        await x.save();
        const frames = await framesOf(x, await x.run());
        assert.equal(frames.find((frame) => frame.kind === 'repository'
          && frame.name === second.name).deploymentEvidenceRef, null);
        assert(BigInt(frames.at(-1).counts.unverifiedCoverage) > 0n);
      } finally { await x.close(); }
    });
  }

  it('verifies a shared immutable raw capture once per operation, then verifies it afresh next time', async () => {
    const x = await fixture();
    try {
      let opens = 0;
      const open = x.f.store.openVerified.bind(x.f.store);
      x.context.artifactStore = {
        ...x.f.store,
        openVerified: async (ref, options) => {
          if (ref.artifactId === x.captureRef.artifactId) {
            opens += 1;
          }
          return open(ref, options);
        },
      };
      const bindings = createReconciliationBindings(x.context);
      await bindings.reconcile(x.input.inputRef);
      assert.equal(opens, 1);
      await bindings.reconcile(x.input.inputRef);
      assert.equal(opens, 2);
      assert.equal(x.stats.disposes, 2);
    } finally { await x.close(); }
  });

  for (const field of ['contentDigest', 'cipherDigest', 'artifactId']) {
    it(`does not memoize a substituted ${field} under a previously verified capture`, async () => {
      const x = await fixture();
      try {
        const at = x.evidenceBodies.findIndex((e) => e.kind === 'catalog');
        const value = {
          ...x.evidenceBodies[at],
          capture: {
            ...x.captureRef,
            [field]: field === 'artifactId' ? id(999) : 'f'.repeat(64),
          },
        };
        x.input.evidence[at] = await x.put(value);
        await x.save();
        await assert.rejects(x.run, { code: 'ARTIFACT_INTEGRITY' });
        assert.equal(x.stats.disposes, 1);
      } finally { await x.close(); }
    });
  }

  it('does not memoize a raw-capture stream that fails before its authenticated read completes', async () => {
    const x = await fixture();
    try {
      const open = x.f.store.openVerified.bind(x.f.store);
      let opens = 0;
      let fail = true;
      x.context.artifactStore = {
        ...x.f.store,
        openVerified: async (ref, options) => {
          const authenticated = await open(ref, options);
          if (ref.artifactId !== x.captureRef.artifactId) {
            return authenticated;
          }
          opens += 1;
          if (!fail) {
            return authenticated;
          }
          return (async function* lateFailure() {
            for await (const chunk of authenticated) {
              yield chunk;
            }
            throw Error('SYNTHETIC_PRIVATE_SENTINEL');
          }());
        },
      };
      const bindings = createReconciliationBindings(x.context);
      await assert.rejects(() => bindings.reconcile(x.input.inputRef));
      fail = false;
      const result = await bindings.reconcile(x.input.inputRef);
      assert.equal(result.code, 'CANDIDATE');
      assert.equal(opens, 2);
    } finally { await x.close(); }
  });

  it('does not follow a resource redirect with the supported pooled managed transport', async () => {
    const x = await fixture();
    const pending = await x.f.store.beginCreate();
    const transport = keepAliveNoCache();
    const organizationId = id(801);
    const first = nock('http://data-svc.internal').get('/organizations').query(true);
    const outside = nock('http://redirect.example.invalid').get('/outside');
    first.reply(302, '', { Location: 'http://redirect.example.invalid/outside' });
    outside.reply(200, JSON.stringify([{ id: organizationId }]), { 'Content-Range': '0-0/1' });
    try {
      const inspector = createPageResourceInspector({
        reader: { baseUrl: 'http://data-svc.internal', request: transport.fetch },
        visibility: x.evidenceBodies.find((e) => e.kind === 'visibility'),
        limits: x.context.limits.resources,
        environment: x.context.environment,
        sourceIdentityRef: x.context.sourceIdentityRef,
        capture: async (value) => {
          await pending.write(`${JSON.stringify(value)}\n`);
          return pending.artifactId;
        },
      });
      const result = await inspector.inspectPage([{ organizationId, brandId: null }]);
      assert.equal(first.scope.isDone(), true);
      assert.equal(outside.scope.isDone(), false, 'managed default transport issued an off-host request');
      assert.equal(result[0].status, 'lookup_unavailable');
    } finally {
      nock.removeInterceptor(first);
      nock.removeInterceptor(outside);
      await transport.reset();
      await pending.abort();
      await x.close();
    }
  });

  for (const reverse of [false, true]) {
    it(`preserves first-valid support matching with an incomplete candidate, reverse=${reverse}`, async () => {
      const x = await fixture();
      try {
        const support = x.evidenceBodies.find((e) => e.kind === 'record_support');
        const ref = await x.put({
          ...support, reference: id(951), subjects: support.subjects.slice(0, -1),
        });
        if (reverse) {
          x.input.evidence.push(ref);
        } else { x.input.evidence.unshift(ref); }
        await x.save();
        const frames = await framesOf(x, await x.run());
        assert.equal(frames.at(-1).counts.unresolvedRecords, '0');
        assert.equal(frames.find((frame) => frame.kind === 'record').review, 'reviewed');
      } finally { await x.close(); }
    });
  }

  it('does not union unrelated partial support subjects into a complete proof', async () => {
    const x = await fixture();
    try {
      const at = x.evidenceBodies.findIndex((e) => e.kind === 'record_support');
      const original = x.evidenceBodies[at];
      const support = [...new Set(original.subjects.slice(1))];
      x.input.evidence[at] = await x.put({
        ...original,
        subjects: [original.subjects[0], ...support.filter((_, n) => n % 2 === 0)],
      });
      x.input.evidence.push(await x.put({
        ...original,
        reference: id(952),
        subjects: [original.subjects[0], ...support.filter((_, n) => n % 2 === 1)],
      }));
      await x.save();
      const frames = await framesOf(x, await x.run());
      assert.equal(frames.at(-1).counts.unresolvedRecords, '1');
    } finally { await x.close(); }
  });

  for (const field of ['ownerRef', 'sourceIdentityRef', 'subjects', 'kind']) {
    it(`rechecks ${field} on an exact-reference sign-off lookup`, async () => {
      const x = await fixture();
      try {
        const at = x.evidenceBodies.findIndex((e) => e.kind === 'owner_signoff');
        let value = id(999);
        if (field === 'subjects') {
          value = ['f'.repeat(64)];
        }
        if (field === 'kind') {
          value = 'record_support';
        }
        const changed = { ...x.evidenceBodies[at], [field]: value };
        x.input.evidence[at] = await x.put(changed);
        await x.save();
        const frames = await framesOf(x, await x.run());
        assert.equal(frames.at(-1).counts.ownerSignoffs, '0');
        assert.equal(frames.find((frame) => frame.kind === 'record').ownerSignoffRef, null);
      } finally { await x.close(); }
    });
  }

  it('still checks every manifest scope before reusing a shared immutable capture', async () => {
    const x = await fixture();
    try {
      const at = x.evidenceBodies.findIndex((e) => e.kind === 'catalog');
      x.input.evidence[at] = await x.put({ ...x.evidenceBodies[at], scopeDigest: 'f'.repeat(64) });
      await x.save();
      await assert.rejects(x.run, { code: 'INVALID_LEDGER' });
    } finally { await x.close(); }
  });

  it('retains the mandatory final newline and actual frame-byte bound', async () => {
    const x = await fixture();
    try {
      const original = await x.read(x.input.exports[0].artifactRef);
      x.input.exports[0].artifactRef = await x.putBytes(original.slice(0, -1));
      await x.save();
      await assert.rejects(x.run, { code: 'INVALID_LEDGER' });
      x.input.exports[0].artifactRef = await x.putBytes(`${' '.repeat(2097153)}\n`);
      await x.save();
      await assert.rejects(x.run, { code: 'BYTE_LIMIT' });
    } finally { await x.close(); }
  });

  it('rejects malformed UTF8 inside otherwise valid snapshot strings', async () => {
    const x = await fixture();
    try {
      const text = (await x.read(x.input.exports[0].artifactRef))
        .replaceAll('10:10:', '10:10:BAD');
      const bytes = Buffer.from(text);
      for (let at = bytes.indexOf('BAD'); at !== -1; at = bytes.indexOf('BAD')) {
        bytes.fill(0xff, at, at + 3);
      }
      assert.equal(JSON.parse(new TextDecoder().decode(bytes).split('\n')[0]).kind, 'descriptor');
      x.input.exports[0].artifactRef = await x.putBytes(bytes);
      await x.save();
      await assert.rejects(x.run, { code: 'INVALID_LEDGER' });
    } finally { await x.close(); }
  });

  it('does not review a consumer using a foreign-source deployment despite valid repository coverage', async () => {
    const x = await fixture();
    try {
      const c = x.record.consumers[0];
      const at = x.evidenceBodies.findIndex((e) => e.reference === c.deploymentRef);
      x.input.evidence[at] = await x.put({
        ...x.evidenceBodies[at], sourceIdentityRef: id(999),
      });
      const coverage = await x.evidence('deployment', id(970), [`${c.repo}@${c.commit}`]);
      x.input.evidence.push(coverage);
      await x.save();
      const frames = await framesOf(x, await x.run());
      assert.equal(frames.find((frame) => frame.kind === 'repository').deploymentEvidenceRef, id(970));
      assert.equal(frames.at(-1).counts.ownerSignoffs, '1');
      assert.equal(frames.at(-1).counts.unverifiedCoverage, '0');
      assert.equal(frames.at(-1).counts.unresolvedRecords, '1');
      assert.equal(frames.find((frame) => frame.kind === 'record').review, 'unresolved');
    } finally { await x.close(); }
  });

  for (const kind of ['catalog', 'lifecycle']) {
    for (const reverse of [false, true]) {
      it(`selects individually complete ${kind} evidence, incomplete-first=${!reverse}`, async () => {
        const x = await fixture();
        try {
          const complete = x.evidenceBodies.find((e) => e.kind === kind);
          const partial = await x.put({
            ...complete, reference: id(971), subjects: complete.subjects.slice(0, -1),
          });
          if (reverse) {
            x.input.evidence.push(partial);
          } else {
            x.input.evidence.unshift(partial);
          }
          await x.save();
          const frames = await framesOf(x, await x.run());
          assert.equal(frames.at(-1).counts.unverifiedCoverage, '0');
          assert.equal(frames.at(-1).counts.unresolvedRecords, '0');
        } finally { await x.close(); }
      });
    }
  }

  for (const problem of ['foreign source', 'partial subjects']) {
    for (const reverse of [false, true]) {
      it(`selects qualified visibility with ${problem} first=${!reverse}`, async () => {
        const x = await fixture();
        try {
          const complete = x.evidenceBodies.find((e) => e.kind === 'visibility');
          const other = await x.put({
            ...complete,
            reference: id(972),
            ...(problem === 'foreign source'
              ? { sourceIdentityRef: id(999) } : { subjects: complete.subjects.slice(0, -1) }),
          });
          if (reverse) {
            x.input.evidence.push(other);
          } else {
            x.input.evidence.unshift(other);
          }
          await x.save();
          const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
          assert(x.stats.resourceRequests.length > 0, 'qualified evidence must reach the reader');
          const frames = await framesOf(x, result);
          assert.equal(frames.at(-1).counts.unavailableTargets, '0');
          assert(frames.filter((frame) => frame.kind === 'resource')
            .every((frame) => frame.visibilityEvidenceRef === complete.reference));
        } finally { await x.close(); }
      });
    }
  }

  for (const fault of ['retained export byte budget', 'candidate lost reply', 'candidate bad acknowledgement']) {
    it(`reports the acknowledged export reference after ${fault} without replay or deletion`, async () => {
      const x = await fixture({ disposeError: true });
      try {
        const receiptsBefore = new Set(x.f.receipts.keys());
        const completeBefore = x.f.stats.completes;
        const abortBefore = x.f.stats.aborts;
        let candidateId;
        const begin = x.f.store.beginCreate.bind(x.f.store);
        x.context.artifactStore = {
          ...x.f.store,
          beginCreate: async (options) => {
            const pending = await begin(options);
            candidateId ||= pending.artifactId;
            return {
              ...pending,
              complete: async () => {
                if (pending.artifactId === candidateId) {
                  x.storageOptions.lostComplete = fault === 'candidate lost reply';
                  x.storageOptions.wrongDigest = fault === 'candidate bad acknowledgement';
                }
                return pending.complete();
              },
            };
          },
        };
        if (fault === 'retained export byte budget') {
          x.context.limits.artifactBytes = '1024';
        }
        const output = [];
        const bindings = createReconciliationBindings(x.context);
        assert.equal(await runCli(['export', '--wave-ref', id(701)], {
          exportApprovedWave: bindings.exportApprovedWave,
          output: (value) => output.push(value),
        }), 1);
        assert.equal(output.length, 1);
        assert.equal(output[0].code, {
          'retained export byte budget': 'BYTE_LIMIT',
          'candidate lost reply': 'ARTIFACT_UNKNOWN',
          'candidate bad acknowledgement': 'ARTIFACT_INTEGRITY',
        }[fault]);
        const retained = [...x.f.receipts.values()]
          .filter((r) => !receiptsBefore.has(r.artifactId));
        const source = retained.find((r) => r.artifactId !== candidateId);
        assert(source, 'a received export acknowledgement must identify an actual retained object');
        const exportText = await x.read(asRef(source));
        assert.equal(JSON.parse(exportText.trim().split('\n').at(-1)).kind, 'validation');
        assert.equal(x.f.stats.completes - completeBefore, fault === 'retained export byte budget' ? 1 : 2);
        assert.equal(x.f.stats.aborts - abortBefore, fault === 'retained export byte budget' ? 1 : 0);
        assert.equal(x.stats.disposes, 1);
        assert.equal(x.source.requests.filter((r) => r.path.endsWith('_begin')).length, 1);
        if (fault === 'candidate lost reply') {
          assert.equal(output[0].recoveryRef.allocatedartifactId, candidateId);
          assert.notEqual(candidateId, source.artifactId);
          const recovered = await x.f.store.openRecovery(output[0].recoveryRef);
          const chunks = [];
          for await (const chunk of recovered.stream) {
            chunks.push(chunk);
          }
          const terminal = Buffer.concat(chunks).toString().trim().split('\n')
            .at(-1);
          assert.equal(JSON.parse(terminal).kind, 'terminal');
        } else {
          assert.equal(Object.hasOwn(output[0], 'recoveryRef'), false);
        }
        assert(!JSON.stringify(output).includes('SYNTHETIC_PRIVATE_SENTINEL'));
        assert.deepEqual(output[0].retainedExportRef, asRef(source));
        assert(Object.isFrozen(output[0].retainedExportRef));
        assert(Object.isFrozen(output[0]));
      } finally { await x.close(); }
    });
  }

  for (const unavailable of [false, true]) {
    it(`validates all composed resource frames against the existing schema, unavailable=${unavailable}`, async () => {
      const x = await fixture(unavailable ? {
        resourceResponse: () => new Response('SYNTHETIC_PRIVATE_SENTINEL', { status: 403 }),
      } : {});
      try {
        const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
        const frames = await framesOf(x, result);
        const schema = JSON.parse(await readFile(new URL('../../../tools/feature-flag-migration/schemas/reconciliation.schema.json', import.meta.url), 'utf8'));
        const valid = new Ajv2020().compile(schema);
        assert(frames.some((frame) => frame.kind === 'resource'));
        frames.forEach((frame) => assert.equal(valid(frame), true, JSON.stringify(valid.errors)));
        assert.equal(frames.at(-1).counts.unavailableTargets, unavailable ? '4' : '0');
      } finally { await x.close(); }
    });
  }

  for (const shape of ['WHATWG', 'NodeReadable']) {
    it(`captures native deadline aborts of stalled ${shape} bodies and cleans owned handles`, async () => {
      const x = await fixture();
      const timers = new Set();
      const bodies = [];
      const signals = [];
      let aborts = 0;
      let disposals = 0;
      try {
        x.context.limits.resources.deadlineMs = 5;
        x.context.resourceReader.request = async (url, init) => {
          assert.equal(init.redirect, 'error');
          assert(init.signal instanceof AbortSignal);
          signals.push(init.signal);
          let controller;
          const body = shape === 'WHATWG' ? new ReadableStream({
            start(value) {
              controller = value;
              value.enqueue(Buffer.from('['));
            },
          }) : new Readable({ read() {} });
          if (shape === 'NodeReadable') {
            body.push(Buffer.from('['));
          }
          bodies.push(body);
          const fail = () => {
            const error = Error('SYNTHETIC_PRIVATE_SENTINEL');
            if (shape === 'WHATWG') {
              controller.error(error);
            } else {
              body.destroy(error);
            }
          };
          // A bounded owned fallback keeps the native unref timeout alive and makes
          // an absent timeout a deterministic failed assertion rather than a hung worker.
          const holder = setTimeout(fail, 1000);
          timers.add(holder);
          init.signal.addEventListener('abort', () => {
            clearTimeout(holder);
            timers.delete(holder);
            aborts += 1;
            fail();
          }, { once: true });
          if (shape === 'WHATWG') {
            const cancel = body.cancel.bind(body);
            body.cancel = async (...args) => {
              disposals += 1;
              return cancel(...args);
            };
          } else {
            const destroy = body.destroy.bind(body);
            body.destroy = (...args) => {
              disposals += 1;
              return destroy(...args);
            };
          }
          const Type = shape === 'WHATWG' ? Response : ManagedResponse;
          return new Type(body, { headers: { 'Content-Range': '0-0/1' } });
        };
        const result = await createReconciliationBindings(x.context).exportApprovedWave(id(701));
        const frames = await framesOf(x, result);
        assert.equal(result.code, 'CANDIDATE');
        assert(signals.length > 0);
        assert.equal(aborts, signals.length);
        assert(signals.every((signal) => signal.aborted && signal.reason.name === 'TimeoutError'));
        assert(disposals >= signals.length);
        assert(bodies.every((body) => (shape === 'WHATWG' ? !body.locked : body.destroyed)));
        assert.equal(timers.size, 0);
        assert.equal(frames.at(-1).counts.unavailableTargets, '4');
        assert(frames.filter((frame) => frame.kind === 'resource')
          .every((frame) => frame.outcome === 'lookup_unavailable' && frame.rows.length === 0));
        assert.equal(x.stats.disposes, 1);
        assert(!JSON.stringify(result).includes('SYNTHETIC_PRIVATE_SENTINEL'));
      } finally {
        timers.forEach(clearTimeout);
        bodies.forEach((body) => {
          if (shape === 'NodeReadable' && !body.destroyed) {
            body.destroy();
          }
        });
        await x.close();
      }
    });
  }

  it('rejects a changed retained rolling digest after all page and observation bindings remain valid', async () => {
    const x = await fixture();
    try {
      const frames = (await x.read(x.input.exports[0].artifactRef)).trim().split('\n').map(JSON.parse);
      let hashes = [];
      for (const frame of frames) {
        if (frame.kind === 'page') {
          const rows = JSON.parse(frame.page.payload);
          rows[0][8] = 'synthetic changed provenance';
          frame.page.payload = JSON.stringify(rows);
          frame.page.payloadDigest = sha256(frame.page.payload);
          hashes = rows.map((row) => sha256(JSON.stringify(row)));
        } else if (frame.kind === 'targetObservation') {
          frame.sourceRecordDigest = hashes.shift();
        }
      }
      x.input.exports[0].artifactRef = await x.putBytes(`${frames.map((v) => JSON.stringify(v)).join('\n')}\n`);
      await x.save();
      const before = x.f.stats.completes;
      await assert.rejects(x.run, { code: 'DATASET_MISMATCH' });
      assert.equal(x.f.stats.completes, before);
      assert.equal(x.f.stats.aborts, 1);
      assert.equal(x.stats.disposes, 1);
      assert.equal(x.source.requests.length, 0);
    } finally { await x.close(); }
  });

  it('rejects a duplicate stored-name projection without completing a candidate', async () => {
    const x = await fixture();
    try {
      x.snapshots.stored.names.push(structuredClone(x.snapshots.stored.names[0]));
      const before = x.f.stats.completes;
      await assert.rejects(x.run, { code: 'INVALID_RESPONSE' });
      assert.equal(x.f.stats.completes, before);
      assert.equal(x.f.stats.aborts, 1);
      assert.equal(x.stats.disposes, 1);
    } finally { await x.close(); }
  });

  it('isolates duplicate resource IDs after valid total, range and row-shape checks', async () => {
    const x = await fixture();
    let page;
    try {
      const captured = [];
      page = await resourceInspectorFixture(x, async (url) => {
        const ids = url.searchParams.get('id').slice(4, -1).split(',');
        assert.equal(ids.length, 2);
        return new Response(JSON.stringify([{ id: ids[0] }, { id: ids[0] }]), {
          headers: { 'Content-Range': '0-1/2' },
        });
      }, captured);
      const observations = await page.inspector.inspectPage([
        { organizationId: id(801), brandId: null },
        { organizationId: id(802), brandId: null },
      ]);
      assert.deepEqual(observations.map((v) => v.status), ['lookup_unavailable', 'lookup_unavailable']);
      assert.equal(captured.length, 1);
      assert.equal(captured[0].outcome, 'lookup_unavailable');
    } finally {
      await page?.close();
      await x.close();
    }
  });

  it('isolates fatal resource UTF8 decoding when replacement decoding would yield a valid requested row', async () => {
    const x = await fixture();
    let page;
    try {
      const captured = [];
      page = await resourceInspectorFixture(x, async (url) => {
        const resourceId = url.searchParams.get('id').slice(4, -1);
        // JSON.parse keeps the last duplicate property. The malformed first value
        // is otherwise discarded, so permissive decoding would pass all row checks.
        const bytes = Buffer.concat([Buffer.from('[{"id":"'), Buffer.from([0xff]),
          Buffer.from(`","id":"${resourceId}"}]`)]);
        assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)), [{ id: resourceId }]);
        return new Response(bytes, { headers: { 'Content-Range': '0-0/1' } });
      }, captured);
      const observations = await page.inspector.inspectPage([
        { organizationId: id(801), brandId: null },
      ]);
      assert.equal(observations[0].status, 'lookup_unavailable');
      assert.equal(captured[0].outcome, 'lookup_unavailable');
    } finally {
      await page?.close();
      await x.close();
    }
  });

  it('reads changed backing data on a second overlapping page using the SAME inspector', async () => {
    const x = await fixture();
    let page;
    try {
      const a = id(801);
      const b = id(802);
      let owner = a;
      let requests = 0;
      const captured = [];
      page = await resourceInspectorFixture(x, async (url) => {
        requests += 1;
        const data = url.pathname === '/organizations'
          ? [{ id: a }] : [{ id: id(811), organization_id: owner }];
        return new Response(JSON.stringify(data), { headers: { 'Content-Range': '0-0/1' } });
      }, captured);
      const pairs = [{ organizationId: a, brandId: id(811) }];
      assert.equal((await page.inspector.inspectPage(pairs))[0].status, 'current_pair');
      assert.equal(requests, 2);
      owner = b;
      assert.equal((await page.inspector.inspectPage(pairs))[0].status, 'wrong_owner');
      assert.equal(requests, 4);
      assert.equal(captured.length, 4);
      assert.equal(captured.at(-1).rows[0].organization_id, b);
    } finally {
      await page?.close();
      await x.close();
    }
  });

  for (const kind of ['catalog', 'lifecycle', 'visibility']) {
    it(`does not union partial ${kind} subjects or accept complete foreign-source proof`, async () => {
      const x = await fixture();
      try {
        const at = x.evidenceBodies.findIndex((e) => e.kind === kind);
        const original = x.evidenceBodies[at];
        const partials = [original.subjects.filter((_, n) => n % 2 === 0),
          original.subjects.filter((_, n) => n % 2 === 1)];
        x.input.evidence[at] = await x.put({ ...original, subjects: partials[0] });
        x.input.evidence.push(await x.put({
          ...original, reference: id(974), subjects: partials[1],
        }));
        x.input.evidence.push(await x.put({
          ...original, reference: id(975), sourceIdentityRef: id(999),
        }));
        await x.save();
        const result = kind === 'visibility'
          ? await createReconciliationBindings(x.context).exportApprovedWave(id(701))
          : await x.run();
        const frames = await framesOf(x, result);
        if (kind === 'visibility') {
          assert.equal(x.stats.resourceRequests.length, 0);
          assert.equal(frames.at(-1).counts.unavailableTargets, '4');
        } else {
          assert.equal(frames.at(-1).counts.unverifiedCoverage, '1');
        }
      } finally { await x.close(); }
    });
  }

  it('never fabricates a retained export reference before receiving its acknowledgement', async () => {
    const x = await fixture();
    try {
      const rpc = x.source.writerSource.rpc.bind(x.source.writerSource);
      x.source.writerSource.rpc = async (...args) => {
        const response = await rpc(...args);
        if (args[0].endsWith('_validate')) {
          x.storageOptions.lostComplete = true;
        }
        return response;
      };
      const output = [];
      const bindings = createReconciliationBindings(x.context);
      assert.equal(await runCli(['export', '--wave-ref', id(701)], {
        exportApprovedWave: bindings.exportApprovedWave,
        output: (value) => output.push(value),
      }), 1);
      assert.equal(output[0].code, 'ARTIFACT_UNKNOWN');
      assert(output[0].recoveryRef);
      assert.equal(Object.hasOwn(output[0], 'retainedExportRef'), false);
      assert.equal(x.f.stats.aborts, 1);
    } finally { await x.close(); }
  });

  it('rejects malformed or unfrozen privately marked references without broad property forwarding', async () => {
    const x = await fixture();
    try {
      x.context.limits.artifactBytes = '1024';
      let original;
      await assert.rejects(
        () => createReconciliationBindings(x.context).exportApprovedWave(id(701)),
        (error) => {
          original = error;
          return error.code === 'BYTE_LIMIT';
        },
      );
      const result = reconciliationFailure(original);
      const ref = result.retainedExportRef;
      assert(ref);
      assert(Object.isFrozen(result) && Object.isFrozen(ref));
      const marker = Object.getOwnPropertySymbols(original)
        .find((symbol) => original[symbol]?.artifactId === ref.artifactId);
      assert(marker);
      for (const bad of [
        { ...ref },
        Object.freeze({ ...ref, artifactId: 'invalid' }),
        Object.freeze({ ...ref, contentDigest: 'invalid' }),
        Object.freeze({ ...ref, cipherDigest: 'invalid' }),
        Object.freeze({ artifactId: ref.artifactId }),
        Object.freeze({ ...ref, rawReceipt: 'SYNTHETIC_PRIVATE_SENTINEL' }),
      ]) {
        const error = new MigrationError('ledger', 'BYTE_LIMIT');
        Object.defineProperty(error, marker, { value: bad });
        assert.deepEqual(reconciliationFailure(error), { stage: 'ledger', code: 'BYTE_LIMIT' });
      }
    } finally { await x.close(); }
  });

  for (const frozenPrimary of [false, true]) {
    it(`preserves the known export while normalizing a later owned-write error, frozenMigrationError=${frozenPrimary}`, async () => {
      const x = await fixture();
      try {
        let candidate;
        const before = new Set(x.f.receipts.keys());
        const begin = x.f.store.beginCreate.bind(x.f.store);
        x.context.artifactStore = {
          ...x.f.store,
          beginCreate: async (options) => {
            const pending = await begin(options);
            candidate ||= pending.artifactId;
            return {
              ...pending,
              write: async (data) => {
                if (pending.artifactId === candidate && JSON.parse(data).kind === 'terminal') {
                  throw Object.freeze(frozenPrimary
                    ? new MigrationError('ledger', 'BYTE_LIMIT')
                    : Error('SYNTHETIC_PRIVATE_SENTINEL'));
                }
                await pending.write(data);
              },
            };
          },
        };
        let error;
        await assert.rejects(
          () => createReconciliationBindings(x.context).exportApprovedWave(id(701)),
          (value) => {
            error = value;
            return value.code === (frozenPrimary ? 'BYTE_LIMIT' : 'SOURCE_UNAVAILABLE');
          },
        );
        const output = reconciliationFailure(error);
        const retained = [...x.f.receipts.values()].find((r) => !before.has(r.artifactId));
        assert(retained);
        assert.deepEqual(output.retainedExportRef, asRef(retained));
        assert.equal(x.f.stats.aborts, 1);
        assert(!JSON.stringify(output).includes('SYNTHETIC_PRIVATE_SENTINEL'));
      } finally { await x.close(); }
    });
  }

  it('keeps prior export acknowledgements out of a fresh pre-ack call', async () => {
    const x = await fixture();
    try {
      x.context.limits.artifactBytes = '1024';
      let previous;
      await assert.rejects(
        () => createReconciliationBindings(x.context).exportApprovedWave(id(701)),
        (error) => {
          previous = error;
          return error.code === 'BYTE_LIMIT';
        },
      );
      const priorFailure = previous;
      const known = reconciliationFailure(priorFailure).retainedExportRef;
      assert(known);
      const before = x.source.requests.length;
      for (const command of ['export', 'reconcile']) {
        const bindings = createReconciliationBindings({
          ...x.context,
          resolveWave: async () => { throw priorFailure; },
          resolveInput: async () => { throw priorFailure; },
        });
        let current;
        // eslint-disable-next-line no-await-in-loop -- Same genuine prior error, fresh entrypoints.
        await assert.rejects(
          () => (command === 'export'
            ? bindings.exportApprovedWave(id(702)) : bindings.reconcile(id(703))),
          (error) => {
            current = error;
            return error.code === 'BYTE_LIMIT';
          },
        );
        assert.deepEqual(reconciliationFailure(current), { stage: 'ledger', code: 'BYTE_LIMIT' });
        assert.notEqual(current, priorFailure);
        assert.equal(x.source.requests.length, before);
        assert.deepEqual(reconciliationFailure(priorFailure).retainedExportRef, known);
      }
      assert.equal(x.stats.disposes, 3);
      const retained = await x.read(known);
      assert.equal(JSON.parse(retained.trim().split('\n').at(-1)).kind, 'validation');
    } finally { await x.close(); }
  });
});
