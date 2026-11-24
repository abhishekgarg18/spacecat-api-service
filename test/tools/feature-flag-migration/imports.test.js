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
import { describe, it } from 'mocha';
import sinon from 'sinon';
import nock from 'nock';
import { exportSPKI, generateKeyPair } from 'jose';
import {
  decodePreparedRecord, persistPreparedIntent, preapplyDryRun,
} from '../../../tools/feature-flag-migration/dry-run.js';
import {
  applyPreparedIntent, definitionRequestDigest,
} from '../../../tools/feature-flag-migration/apply.js';
import { verifyAppliedIntent } from '../../../tools/feature-flag-migration/verify.js';
import { createMigrationCommands, runCli } from '../../../tools/feature-flag-migration/cli.js';
import {
  createAckJournal, retainRootCheckpoint, readCompletedApplication,
} from '../../../tools/feature-flag-migration/receipts.js';
import {
  MigrationError, recordDigest, sha256, stableJson,
} from '../../../tools/feature-flag-migration/ledger.js';
import { exportWave } from '../../../tools/feature-flag-migration/export.js';
import {
  createPageResourceInspector, readFrames, reconciliationScope,
} from '../../../tools/feature-flag-migration/reconcile.js';
import { inputTimeSchema } from '../../../src/feature-flag-service/storage/contracts.js';
import {
  exportFixture, id, protectedFixture, reviewedLedger,
} from '../../fixtures/feature-flag-migration/protected-store.js';
import DefinitionsController from '../../../src/controllers/feature-flag-service/definitions.js';
import TargetValuesController from '../../../src/controllers/feature-flag-service/target-values.js';
import EvaluationController from '../../../src/controllers/feature-flag-service/evaluation.js';
import { createPostgrestAdapter } from '../../../src/feature-flag-service/storage/postgrest-adapter.js';
import { createEvaluator } from '../../../src/feature-flag-service/evaluation/reader.js';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createServiceAuthorizer } from '../../../src/feature-flag-service/auth/service-capabilities.js';
import {
  normalizeContext, resolveContextResources,
} from '../../../src/feature-flag-service/auth/context-access.js';
import {
  fixture as identityFixture, ORG, BRAND, INTERNAL, IMS,
} from '../../feature-flag-service/auth/helpers.js';

const resourceId = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const asRef = (r) => ({
  artifactId: r.artifactId, contentDigest: r.contentDigest, cipherDigest: r.cipherDigest,
});
const WIDE_TIME = '2026-11-23t16:00:00.123456789+0000';

async function fixture(options = {}) {
  const f = await protectedFixture(options.storageOptions || {});
  try {
    const apiIds = options.letterUUIDs ? {
      organizationId: 'abcdefab-1111-4111-8111-111111111111',
      brandId: 'bcdefabc-2222-4222-8222-222222222222',
    } : { organizationId: ORG, brandId: BRAND };
    let source = await exportFixture();
    if (options.attributed) {
      source = await exportFixture({
        rowTexts: source.rowTexts.slice(0, 2).map((text) => {
          const row = JSON.parse(text);
          row[1] = apiIds.organizationId;
          row[2] = row[2] === null ? null : apiIds.brandId;
          return JSON.stringify(row);
        }),
      });
    }
    if (options.unsupported) {
      source.wave.keys.push({ product: 'LLMO', flagName: 'synthetic_other' });
    }
    const { record, index } = reviewedLedger();
    record.source.sourceIdentityRef = source.wave.sourceIdentityRef;
    const type = options.type || 'boolean';
    const value = options.value ?? false;
    record.newContract.type = type;
    if (options.flagName) {
      record.newContract.fullName = options.flagName;
    }
    record.newContract.defaultValue = value;
    record.newContract.disabledValue = value;
    const put = async (body) => {
      const pending = await f.store.beginCreate();
      await pending.write(JSON.stringify(body));
      return asRef(await pending.complete());
    };
    const entry = {
      recordId: record.recordId,
      artifactRef: await put({ schemaVersion: '1', record }),
      recordDigest: recordDigest(record),
      review: 'approved',
      readiness: options.blocked ? 'blocked' : 'import_ready',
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
      repositories: [{ name: record.consumers[0].repo, commit: record.consumers[0].commit }],
      evidence: [],
      exports: [],
    };
    const scope = reconciliationScope(input);
    const genericCapture = await put({ evidence: 'synthetic approved evidence, not live IAM' });
    const evidence = (
      kind,
      reference,
      subjects,
      capture = genericCapture,
      scopeDigest = scope,
      ownerRef = record.ownerRef,
    ) => ({
      schemaVersion: '1',
      kind,
      reference,
      environment: input.environment,
      sourceIdentityRef: input.sourceIdentityRef,
      scopeDigest,
      ownerRef,
      subjects,
      capture,
    });
    const manifest = await exportWave({
      ...source,
      artifactStore: f.store,
      resourceLookup: async () => ({ status: 'current_pair', evidenceRef: id(704) }),
    });
    input.evidence.push(await put(evidence('resource', id(704), [manifest.contentDigest])));
    const approvalRef = await put(evidence(
      'wave_approval',
      id(705),
      ['frozen', 'export'],
      genericCapture,
      sha256(stableJson(source.wave)),
      id(900),
    ));
    input.exports.push({ artifactRef: asRef(manifest), wave: source.wave, approvalRef });
    const definition = {
      name: record.newContract.fullName,
      type,
      disabled: false,
      defaultValue: value,
      disabledValue: value,
      rules: options.largeDefinition ? Array.from({ length: 64 }, (_, n) => ({
        id: `rule-${n}`,
        conditions: Array.from({ length: options.oversizeDefinition ? 16 : 1 }, () => ({
          op: 'eq', attribute: 'siteBaseUrl', value: 'x'.repeat(1500),
        })),
        value,
      })) : [],
    };
    const fanout = options.fanout || 1;
    const plannedTargets = options.attributed ? source.rowTexts.length * fanout : 1;
    const targetCount = options.targets ?? plannedTargets;
    const makeTarget = (n) => {
      const text = options.attributed ? source.rowTexts[Math.floor(n / fanout)] : null;
      const row = text ? JSON.parse(text) : null;
      const destination = row ? {
        organizationId: row[1], ...(row[2] === null ? {} : { brandId: row[2] }),
      } : { organizationId: resourceId(1), brandId: resourceId(1000 + n) };
      if (options.uppercaseTargets) {
        destination.organizationId = destination.organizationId.toUpperCase();
        if (destination.brandId) {
          destination.brandId = destination.brandId.toUpperCase();
        }
      }
      return {
        kind: 'target',
        sourceId: row ? row[0] : id(2000 + n),
        operationKey: id(1000 + n),
        sourceRecordDigest: text ? sha256(text) : 'd'.repeat(64),
        target: destination,
        command: { value }, // Owner-approved literal, never derived from raw source flag_value.
      };
    };
    async function* frames() {
      yield {
        kind: 'header',
        schemaVersion: '1',
        recordId: record.recordId,
        recordDigest: entry.recordDigest,
        binding: {
          environment: input.environment,
          sourceIdentityRef: input.sourceIdentityRef,
          scopeDigest: scope,
          exportArtifactRef: asRef(manifest),
          waveId: source.wave.waveId,
          epoch: source.wave.expectedEpoch,
          manifestDigest: source.wave.manifestDigest,
          datasetDigest: manifest.datasetDigest,
          importId: options.importId || resourceId(900),
        },
        references: {
          contextRef: record.newContract.contextRef,
          authRef: record.newContract.authRef,
          mappingRef: record.newContract.mappingRef,
          differencesRef: record.newContract.differencesRef,
          semantics: record.semantics,
          execution: record.execution,
        },
      };
      yield { kind: 'definition', definition, sourceRecordDigest: 'e'.repeat(64) };
      for (let n = 0; n < targetCount; n += 1) {
        yield makeTarget(options.duplicateTarget ? 0 : n);
      }
      yield {
        kind: 'comparison',
        comparisonId: id(800),
        consumer: record.consumers[0],
        context: options.attributed ? {
          organizationId: options.uppercaseContext
            ? apiIds.organizationId.toUpperCase() : apiIds.organizationId,
          brandId: options.uppercaseContext ? apiIds.brandId.toUpperCase() : apiIds.brandId,
          ...(options.contextText ? {
            resourceImsOrgId: IMS, viewerImsOrgId: INTERNAL, userKey: 'AbCdEfAb-1234-4AbC-8DeF-AbCdEfAbCdEf',
          } : {}),
        }
          : { organizationId: resourceId(1), brandId: resourceId(1000) },
        recordedOld: {
          status: 'ok',
          type,
          value,
          evidenceRef: id(703),
          lifetimeRef: record.semantics.cacheLifetimeRef,
          observedAt: WIDE_TIME,
        },
        expectedNew: options.expectedNew || {
          status: 'ok', type, value, disabled: false, reason: 'DEFAULT',
        },
        differenceRef: null,
      };
      if (options.targetAfterComparison) {
        yield makeTarget(targetCount);
      }
      if (!options.missingTerminal) {
        yield {
          kind: 'terminal',
          schemaVersion: '1',
          definitions: '1',
          targets: String(targetCount),
          comparisons: '1',
        };
      }
    }
    const pending = await f.store.beginCreate();
    let frameNumber = 0;
    if (options.captureBytes) {
      await pending.write(options.captureBytes);
    } else {
      for await (const frame of frames()) {
        const transformed = options.transform ? options.transform(frame, frameNumber) : frame;
        frameNumber += 1;
        // eslint-disable-next-line no-await-in-loop -- One frame and backpressure, no target array.
        await pending.write(`${JSON.stringify(transformed)}\n`);
      }
    }
    const captureReceipt = await pending.complete();
    const additionalEvidence = [];
    const signoffDigests = [entry.recordDigest];
    if (options.unsupported) {
      const extraRecord = structuredClone(record);
      extraRecord.recordId = id(950);
      extraRecord.source.flagName = 'synthetic_other';
      if (options.unsupported === 'mixed') {
        extraRecord.disposition = 'retire';
        extraRecord.newContract = null;
      }
      const extraDigest = recordDigest(extraRecord);
      index.records.push({
        recordId: extraRecord.recordId,
        recordDigest: extraDigest,
        artifactRef: await put({ schemaVersion: '1', record: extraRecord }),
        review: 'approved',
        readiness: options.unsupported === 'mixed' ? 'blocked' : 'import_ready',
      });
      signoffDigests.push(extraDigest);
      let extraCapture = genericCapture;
      if (options.unsupported === 'shared') {
        const extraPending = await f.store.beginCreate();
        for await (const frame of frames()) {
          if (frame.kind === 'header') {
            frame.recordId = extraRecord.recordId;
            frame.recordDigest = extraDigest;
          }
          if (frame.kind === 'terminal') {
            frame.targets = '0';
            frame.comparisons = '0';
          }
          if (!['target', 'comparison'].includes(frame.kind)) {
            // eslint-disable-next-line no-await-in-loop -- One small synthetic second capture.
            await extraPending.write(`${JSON.stringify(frame)}\n`);
          }
        }
        extraCapture = asRef(await extraPending.complete());
      }
      additionalEvidence.push(await put(evidence('record_support', id(951), [
        extraDigest, ...Object.values(record.semantics), ...Object.values(record.execution),
        ...['contextRef', 'authRef', 'mappingRef', 'differencesRef']
          .map((key) => record.newContract[key]),
      ], extraCapture)));
    }
    const support = evidence('record_support', id(706), [
      entry.recordDigest,
      ...Object.values(record.semantics),
      ...Object.values(record.execution),
      ...['contextRef', 'authRef', 'mappingRef', 'differencesRef']
        .map((key) => record.newContract[key]),
    ], asRef(captureReceipt));
    const signoff = evidence('owner_signoff', record.review.reference, signoffDigests);
    if (options.wrongOwner) {
      signoff.ownerRef = id(999);
    }
    const consumer = record.consumers[0];
    input.evidence.push(
      await put(support),
      await put(signoff),
      ...additionalEvidence,
      await put(evidence('deployment', consumer.deploymentRef, [
        `${consumer.repo}@${consumer.commit}:${consumer.path}:${consumer.role}`,
      ])),
    );
    for (const [n, kind] of ['stored', 'source', 'runtime', 'owner'].entries()) {
      const reference = kind === 'runtime' ? id(703) : id(710 + n);
      const names = structuredClone(source.wave.keys);
      index.sources[kind] = { status: 'complete', evidenceRef: reference };
      if (kind !== 'stored') {
        input.inventoryInputs[kind] = {
          status: 'complete',
          evidenceRef: reference,
          sourceIdentityRef: input.sourceIdentityRef,
          names,
        };
      }
      const subjects = [
        ...names.map((name) => JSON.stringify([name.product, name.flagName])),
        entry.recordDigest,
      ];
      // eslint-disable-next-line no-await-in-loop -- Existing four-source envelope binding.
      input.evidence.push(await put(evidence(kind, reference, subjects)));
    }
    if (options.missingSourceProof) {
      index.sources.stored.evidenceRef = id(999);
    }
    const inputArtifact = await put(input);
    source.requests.length = 0;
    let resolutions = 0;
    const context = {
      environment: input.environment,
      sourceIdentityRef: input.sourceIdentityRef,
      artifactStore: f.store,
      migrationLeadRef: id(900),
      limits: { artifactBytes: options.artifactBytes || '16777216' },
      resolveInput: async (ref) => {
        assert.equal(ref, input.inputRef);
        resolutions += 1;
        return inputArtifact;
      },
      namesSource: { listDistinctNames: () => assert.fail('must not query legacy names') },
      authorizeExport: () => assert.fail('must not export again'),
    };
    return {
      f,
      input,
      context,
      record,
      captureReceipt,
      definition,
      source,
      apiIds,
      resolutions: () => resolutions,
      close: f.close,
    };
  } catch (error) {
    await f.close();
    throw error;
  }
}

async function inspect(options, assertion) {
  const f = await fixture(options);
  try {
    await assertion(f);
  } finally {
    await f.close();
  }
}

describe('9642 approved protected prepared-stream decoding', () => {
  [
    ['boolean', false], ['int', 0], ['uint', 0], ['double', 0.25], ['string', ''],
  ].forEach(([type, value]) => {
    it(`decodes literal ${type} data through the pinned approval chain without writes`, async () => {
      await inspect({ type, value }, async (f) => {
        const before = { writes: f.f.stats.writes, completes: f.f.stats.completes };
        const decoded = await decodePreparedRecord(f.input.inputRef, f.record.recordId, f.context);
        assert.deepEqual(decoded.counts, { definitions: '1', targets: '1', comparisons: '1' });
        assert.deepEqual(decoded.captureRef, asRef(f.captureReceipt));
        assert.equal(f.resolutions(), 1);
        assert.equal(f.f.stats.writes, before.writes);
        assert.equal(f.f.stats.completes, before.completes);
        assert.deepEqual(f.source.requests, []);
        assert(Object.isFrozen(decoded.captureRef) && Object.isFrozen(decoded.counts));
        assert(!Object.hasOwn(decoded, 'targets') && !Object.hasOwn(decoded, 'comparisons'));
      });
    });
  });

  it('streams a large target cohort with independent source/target counts and no per-row artifact', async () => {
    await inspect({ targets: 2000 }, async (f) => {
      const before = f.f.stats.completes;
      const decoded = await decodePreparedRecord(f.input.inputRef, f.record.recordId, f.context);
      assert.equal(decoded.counts.targets, '2000');
      assert.notEqual(decoded.sourceCounts.total, decoded.counts.targets);
      assert.equal(f.f.stats.completes, before);
      assert(BigInt(f.captureReceipt.byteLength) > 65536n);
    });
  });

  it('does not apply the ledger metadata64KiB cap to an API-valid complete definition', async () => {
    await inspect({ largeDefinition: true }, async (f) => {
      assert(Buffer.byteLength(JSON.stringify(f.definition)) > 65536);
      assert(Buffer.byteLength(JSON.stringify(f.definition)) < 262144);
      const decoded = await decodePreparedRecord(f.input.inputRef, f.record.recordId, f.context);
      assert.equal(decoded.counts.definitions, '1');
    });
  });

  it('reuses the released broad input Time spelling without Date normalization', () => {
    assert.equal(inputTimeSchema.parse(WIDE_TIME), WIDE_TIME);
  });

  it('decodes an approved literal difference without deriving an old decision from raw rows', async () => {
    await inspect({
      transform: (v) => (v.kind === 'comparison' ? {
        ...v,
        recordedOld: { ...v.recordedOld, value: true },
        differenceRef: id(59),
      } : v),
    }, async (f) => {
      const decoded = await decodePreparedRecord(f.input.inputRef, f.record.recordId, f.context);
      assert.equal(decoded.counts.comparisons, '1');
      assert.deepEqual(f.source.requests, []);
    });
  });

  it('decodes a frozen error with no configured-false value or manufactured error enum', async () => {
    await inspect({
      transform: (v) => (v.kind === 'comparison' ? {
        ...v,
        recordedOld: {
          status: 'error',
          code: 'FLAG_NOT_FOUND',
          evidenceRef: v.recordedOld.evidenceRef,
          lifetimeRef: v.recordedOld.lifetimeRef,
          observedAt: v.recordedOld.observedAt,
        },
        expectedNew: { status: 'error', code: 'FLAG_NOT_FOUND' },
      } : v),
    }, async (f) => {
      const decoded = await decodePreparedRecord(f.input.inputRef, f.record.recordId, f.context);
      assert.equal(decoded.counts.comparisons, '1');
      assert.deepEqual(f.source.requests, []);
    });
  });

  const negative = [
    ['owner signoff mismatch', { wrongOwner: true }, 'UNRESOLVED'],
    ['missing stored completeness evidence', { missingSourceProof: true }, 'UNRESOLVED'],
    ['blocked import readiness', { blocked: true }, 'UNRESOLVED'],
    ['missing terminal', { missingTerminal: true }, 'VALIDATION_FAILED'],
    ['duplicate operation key', { targets: 2, duplicateTarget: true }, 'CURSOR_MISMATCH'],
    ['target after comparison', { targetAfterComparison: true }, 'INVALID_LEDGER'],
    ['definition beyond actual HTTP body budget',
      { largeDefinition: true, oversizeDefinition: true }, 'BYTE_LIMIT'],
    ['declared artifact budget', { artifactBytes: '1000' }, 'BYTE_LIMIT'],
    ['frame beyond2MiB', { captureBytes: `${' '.repeat(2097153)}\n` }, 'BYTE_LIMIT'],
    ['malformed UTF8', { captureBytes: Buffer.from([0xff, 10]) }, 'INVALID_LEDGER'],
    ['incomplete last frame', { captureBytes: '{}' }, 'INVALID_LEDGER'],
    ['foreign scope', {
      transform: (v) => (v.kind === 'header'
        ? { ...v, binding: { ...v.binding, scopeDigest: 'f'.repeat(64) } } : v),
    }, 'BINDING_MISMATCH'],
    ['extra header contents', {
      transform: (v) => (v.kind === 'header'
        ? { ...v, actor: 'SYNTHETIC_PRIVATE_SENTINEL' } : v),
    }, 'INVALID_LEDGER'],
    ['null target scalar', {
      transform: (v) => (v.kind === 'target'
        ? { ...v, command: { value: null } } : v),
    }, 'INVALID_LEDGER'],
    ['incorrect terminal total', {
      transform: (v) => (v.kind === 'terminal'
        ? { ...v, targets: '9' } : v),
    }, 'COUNT_MISMATCH'],
    ['undeclared consumer', {
      transform: (v) => (v.kind === 'comparison'
        ? { ...v, consumer: { ...v.consumer, path: 'foreign.js' } } : v),
    }, 'BINDING_MISMATCH'],
    ['non-approved literal difference', {
      transform: (v) => (v.kind === 'comparison'
        ? { ...v, expectedNew: { ...v.expectedNew, value: true } } : v),
    }, 'BINDING_MISMATCH'],
  ];
  negative.forEach(([label, options, code]) => {
    it(`refuses ${label} before any writer/management operation`, async () => {
      await inspect(options, async (f) => {
        const before = f.f.stats.writes;
        if (options.oversizeDefinition) {
          const bytes = Buffer.byteLength(JSON.stringify(f.definition));
          assert(bytes > 262144 && bytes < 2097152);
        }
        await assert.rejects(
          decodePreparedRecord(f.input.inputRef, f.record.recordId, f.context),
          (error) => error instanceof MigrationError && error.code === code
            && !error.message.includes('SYNTHETIC_PRIVATE_SENTINEL'),
        );
        assert.equal(f.f.stats.writes, before);
        assert.deepEqual(f.source.requests, []);
      });
    });
  });
});

const JOURNAL_TIME = '2026-11-24T12:00:00.123456Z';
const ROOT_ETAG = '"ff1.cm9vdA"';
const SLOT_ETAG = '"ff1.c2xvdA"';
const progressOptions = { artifactBytes: '16777216' };

function rootAck(f) {
  return {
    recordId: f.record.recordId,
    requestDigest: '1'.repeat(64),
    result: {
      status: 'ok',
      record: {
        ...f.definition,
        flagId: resourceId(901),
        prefixId: resourceId(902),
        createdAt: JOURNAL_TIME,
        lastUpdatedAt: JOURNAL_TIME,
        evaluationChangedAt: JOURNAL_TIME,
        editVersion: '1',
        evaluationVersion: '1',
        writePolicyVersion: '1',
        etag: ROOT_ETAG,
        lastRequestedAt: null,
        sourceChangedAt: {
          disabled: JOURNAL_TIME,
          disabledValue: JOURNAL_TIME,
          defaultValue: JOURNAL_TIME,
          selfService: JOURNAL_TIME,
          rules: {},
        },
      },
      receipt: {
        flagId: resourceId(901),
        importId: resourceId(900),
        receiptId: resourceId(903),
        manifestDigest: f.source.wave.manifestDigest,
        sourceRecordDigest: 'e'.repeat(64),
        resultEtag: ROOT_ETAG,
        committedAt: JOURNAL_TIME,
      },
    },
  };
}

function childAck(f, n) {
  return {
    index: String(n),
    recordId: f.record.recordId,
    operationKey: id(1000 + n),
    requestDigest: '2'.repeat(64),
    sourceRecordDigest: 'd'.repeat(64),
    target: { organizationId: resourceId(1), brandId: resourceId(999 + n) },
    result: {
      status: 'ok',
      slot: {
        state: 'set',
        type: 'boolean',
        value: false,
        version: '1',
        etag: SLOT_ETAG,
        changedAt: JOURNAL_TIME,
      },
      receipt: {
        flagId: resourceId(901),
        importId: resourceId(900),
        receiptId: resourceId(10000 + n),
        manifestDigest: f.source.wave.manifestDigest,
        sourceRecordDigest: 'd'.repeat(64),
        resultEtag: SLOT_ETAG,
        committedAt: JOURNAL_TIME,
        parent: { flagId: resourceId(901), definitionEditVersion: '1' },
      },
    },
  };
}

async function intentAndRoots(f) {
  const intent = await persistPreparedIntent(f.input.inputRef, [f.record.recordId], f.context);
  const roots = await retainRootCheckpoint(
    f.f.store,
    intent.reportRef,
    [rootAck(f)],
    progressOptions,
  );
  return { intent, roots };
}

async function journalFor(f, refs, overrides = {}) {
  return createAckJournal(f.f.store, refs.intent.reportRef, refs.roots.reportRef, {
    ...progressOptions, batchRows: 2, journalBytes: 16384, ...overrides,
  });
}

async function retainedFrames(f, ref) {
  const frames = [];
  for await (const frame of readFrames(f.f.store, ref, progressOptions.artifactBytes)) {
    frames.push(frame); // Only this test's bounded checkpoint, not a bulk target set.
  }
  return frames;
}

describe('9642 prepared intent, root checkpoint and bounded ACK persistence', () => {
  it('returns an acknowledged intent locator without SQL/management calls or target arrays', async () => {
    await inspect({ targets: 3 }, async (f) => {
      const before = f.f.stats.completes;
      const intent = await persistPreparedIntent(f.input.inputRef, [f.record.recordId], f.context);
      assert.equal(intent.status, 'complete');
      assert.equal(intent.count, '0'); // No known management completion or preview comparison.
      assert.equal(f.f.stats.completes, before + 1);
      const [document] = await retainedFrames(f, intent.reportRef);
      assert.equal(document.kind, 'prepared_intent');
      assert.equal(document.records.length, 1);
      assert.equal(document.records[0].targets, '3');
      assert.equal(document.binding.importId, resourceId(900));
      assert.equal(document.binding.manifestDigest, f.source.wave.manifestDigest);
      assert(!Object.hasOwn(document, 'targets'));
      assert.deepEqual(f.source.requests, []);
    });
  });

  it('does not retain an intent when complete decoding fails', async () => {
    await inspect({ missingTerminal: true }, async (f) => {
      const before = f.f.stats.completes;
      await assert.rejects(
        persistPreparedIntent(f.input.inputRef, [f.record.recordId], f.context),
        (e) => e.code === 'VALIDATION_FAILED',
      );
      assert.equal(f.f.stats.completes, before);
    });
  });

  it('refuses children until an actual acknowledged root checkpoint can be opened', async () => {
    await inspect({}, async (f) => {
      const intent = await persistPreparedIntent(f.input.inputRef, [f.record.recordId], f.context);
      const before = f.f.stats.completes;
      await assert.rejects(createAckJournal(
        f.f.store,
        intent.reportRef,
        intent.reportRef,
        { ...progressOptions, batchRows: 2, journalBytes: 16384 },
      ), (e) => e.code === 'INVALID_RESPONSE');
      assert.equal(f.f.stats.completes, before);
    });
  });

  it('seals roots before children and batches compact ACKs with cumulative counts/previousRef', async () => {
    await inspect({ targets: 3 }, async (f) => {
      const refs = await intentAndRoots(f);
      const before = f.f.stats.completes;
      const journal = await journalFor(f, refs);
      const first = await journal.appendAck(childAck(f, 1));
      assert.equal(first.knownCount, '2');
      assert.equal(first.durableCount, '1');
      assert.deepEqual(first.reportRef, refs.roots.reportRef);
      assert.equal(f.f.stats.completes, before);
      const second = await journal.appendAck(childAck(f, 2));
      assert.equal(second.knownCount, '3');
      assert.equal(second.durableCount, '3');
      assert.equal(f.f.stats.completes, before + 1);
      const frames = await retainedFrames(f, second.reportRef);
      assert.deepEqual(frames[0].previousRef, refs.roots.reportRef);
      assert.equal(frames.filter((v) => v.kind === 'ack').length, 2);
      assert.equal(frames.at(-1).knownCount, '3');
      assert(!JSON.stringify(frames).includes('"value"'));
      await journal.appendAck(childAck(f, 3));
      const complete = await journal.finish();
      assert.equal(complete.status, 'complete');
      assert.equal(complete.count, '4');
      assert.equal(f.f.stats.completes, before + 2);
      const final = await retainedFrames(f, complete.reportRef);
      assert.deepEqual(final[0].previousRef, second.reportRef);
      assert.equal(final.at(-1).status, 'complete');
      assert.deepEqual(f.source.requests, []);
    });
  });

  it('retains a final terminal report even when the last ACK already filled a batch', async () => {
    await inspect({ targets: 2 }, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs);
      await journal.appendAck(childAck(f, 1));
      const checkpoint = await journal.appendAck(childAck(f, 2));
      const final = await journal.finish();
      assert.notEqual(final.reportRef.artifactId, checkpoint.reportRef.artifactId);
      const frames = await retainedFrames(f, final.reportRef);
      assert.deepEqual(frames[0].previousRef, checkpoint.reportRef);
      assert.equal(frames.at(-1).status, 'complete');
      assert.equal(frames.at(-1).knownCount, '3');
    });
  });

  it('distinguishes known ACKs from durable progress on a too-small byte budget', async () => {
    await inspect({}, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs, { journalBytes: 10 });
      await assert.rejects(journal.appendAck(childAck(f, 1)), (e) => e.code === 'BYTE_LIMIT');
      assert.equal(journal.snapshot().knownCount, '2');
      assert.equal(journal.snapshot().durableCount, '1');
      assert.deepEqual(journal.snapshot().reportRef, refs.roots.reportRef);
      assert.throws(() => journal.failureResult(), (e) => e.code === 'BYTE_LIMIT');
    });
  });

  it('rotates on the explicit byte budget without attributing the next ACK to the old segment', async () => {
    await inspect({ targets: 3 }, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs, { journalBytes: 2000 });
      await journal.appendAck(childAck(f, 1));
      await journal.appendAck(childAck(f, 2));
      await journal.appendAck(childAck(f, 3));
      const final = await journal.finish();
      let ref = final.reportRef;
      let segments = 0;
      while (ref.artifactId !== refs.roots.reportRef.artifactId && segments < 5) {
        const receipt = f.f.receipts.get(ref.artifactId);
        assert(BigInt(receipt.byteLength) <= 2000n);
        // eslint-disable-next-line no-await-in-loop -- Follow a bounded previousRef chain.
        const frames = await retainedFrames(f, ref);
        const acks = frames.filter((frame) => frame.kind === 'ack');
        const terminal = frames.at(-1);
        assert.equal(
          BigInt(terminal.knownCount),
          BigInt(frames[0].beforeCount) + BigInt(acks.length),
        );
        ref = frames[0].previousRef;
        segments += 1;
      }
      assert.equal(ref.artifactId, refs.roots.reportRef.artifactId);
      assert(segments >= 2 && segments <= 4);
    });
  });

  it('records an unknown SQL attempt without receipt fabrication or count/retry', async () => {
    await inspect({ targets: 2 }, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs);
      await journal.appendAck(childAck(f, 1));
      const { result: _, ...unknown } = childAck(f, 2);
      const stopped = await journal.stopUnknown(unknown);
      assert.equal(stopped.status, 'unknown');
      assert.equal(stopped.code, 'OUTCOME_UNKNOWN');
      assert.equal(stopped.count, '2');
      assert(!stopped.recoveryRef);
      const frames = await retainedFrames(f, stopped.reportRef);
      const marker = frames.find((v) => v.kind === 'outcome_unknown');
      assert.equal(marker.index, '2');
      assert(!Object.hasOwn(marker, 'receiptId'));
      await assert.rejects(journal.appendAck(childAck(f, 2)), (e) => e.code === 'INVALID_INPUT');
    });
  });

  it('retains artifact UNKNOWN client pins and prior checkpoint without claiming SQL rollback', async () => {
    const storageOptions = {};
    await inspect({ storageOptions }, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs, { batchRows: 1 });
      storageOptions.lostComplete = true;
      await assert.rejects(
        journal.appendAck(childAck(f, 1)),
        (e) => e.code === 'ARTIFACT_UNKNOWN',
      );
      const result = journal.failureResult();
      assert.equal(result.status, 'unknown');
      assert.equal(result.code, 'ARTIFACT_UNKNOWN');
      assert.equal(result.count, '2');
      assert.deepEqual(result.reportRef, refs.roots.reportRef);
      assert.equal(journal.snapshot().durableCount, '1');
      const recovered = await f.f.store.openRecovery(result.recoveryRef);
      for await (const _ of recovered.stream) { /* consume authenticated bytes */ }
      assert.equal(f.f.stats.recoveries, 1);
    });
  });

  it('keeps bad artifact integrity distinct from UNKNOWN and does not invent recovery pins', async () => {
    const storageOptions = {};
    await inspect({ storageOptions }, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs, { batchRows: 1 });
      storageOptions.wrongDigest = true;
      await assert.rejects(
        journal.appendAck(childAck(f, 1)),
        (e) => e.code === 'ARTIFACT_INTEGRITY',
      );
      assert.throws(() => journal.failureResult(), (e) => e.code === 'ARTIFACT_INTEGRITY');
      assert.equal(journal.snapshot().knownCount, '2');
      assert.equal(journal.snapshot().durableCount, '1');
      assert.deepEqual(journal.snapshot().reportRef, refs.roots.reportRef);
    });
  });

  it('keeps the existing intent when root checkpoint completion becomes unknown', async () => {
    const storageOptions = {};
    await inspect({ storageOptions }, async (f) => {
      const intent = await persistPreparedIntent(f.input.inputRef, [f.record.recordId], f.context);
      storageOptions.lostComplete = true;
      await assert.rejects(
        retainRootCheckpoint(f.f.store, intent.reportRef, [rootAck(f)], progressOptions),
        (e) => e.code === 'ARTIFACT_UNKNOWN',
      );
      assert.equal((await retainedFrames(f, intent.reportRef))[0].kind, 'prepared_intent');
      assert.deepEqual(f.source.requests, []);
    });
  });

  it('seals a controlled partial stop but never a fictional complete target stream', async () => {
    await inspect({ targets: 2 }, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs);
      await journal.appendAck(childAck(f, 1));
      const partial = await journal.stopPartial();
      assert.equal(partial.status, 'partial');
      assert.equal(partial.count, '2');
      assert.equal((await retainedFrames(f, partial.reportRef)).at(-1).status, 'partial');
      await assert.rejects(journal.finish(), (e) => e.code === 'INVALID_INPUT');
    });
  });

  it('aborts only open journal bytes while retaining server-known ACK count and prior checkpoint', async () => {
    await inspect({ targets: 2 }, async (f) => {
      const refs = await intentAndRoots(f);
      const journal = await journalFor(f, refs);
      await journal.appendAck(childAck(f, 1));
      const before = f.f.stats.completes;
      const stopped = await journal.abort();
      assert.equal(stopped.knownCount, '2');
      assert.equal(stopped.durableCount, '1');
      assert.deepEqual(stopped.reportRef, refs.roots.reportRef);
      assert.equal(f.f.stats.completes, before);
      assert.equal((await retainedFrames(f, refs.roots.reportRef))[0].kind, 'root_checkpoint');
      await assert.rejects(journal.appendAck(childAck(f, 2)), (e) => e.code === 'INVALID_INPUT');
    });
  });

  it('snapshots bounded batch settings instead of accepting later caller cap changes', async () => {
    await inspect({ targets: 2 }, async (f) => {
      const refs = await intentAndRoots(f);
      const settings = { ...progressOptions, batchRows: 2, journalBytes: 16384 };
      const journal = await createAckJournal(
        f.f.store,
        refs.intent.reportRef,
        refs.roots.reportRef,
        settings,
      );
      settings.batchRows = 1;
      settings.journalBytes = 1;
      const before = f.f.stats.completes;
      await journal.appendAck(childAck(f, 1));
      assert.equal(f.f.stats.completes, before);
      await journal.appendAck(childAck(f, 2));
      assert.equal(f.f.stats.completes, before + 1);
      await journal.finish();
    });
  });

  it('rejects a root receipt from a different manifest before any checkpoint is retained', async () => {
    await inspect({}, async (f) => {
      const intent = await persistPreparedIntent(f.input.inputRef, [f.record.recordId], f.context);
      const ack = rootAck(f);
      ack.result.receipt.manifestDigest = 'f'.repeat(64);
      const before = f.f.stats.completes;
      await assert.rejects(
        retainRootCheckpoint(f.f.store, intent.reportRef, [ack], progressOptions),
        (e) => e.code === 'BINDING_MISMATCH',
      );
      assert.equal(f.f.stats.completes, before);
    });
  });

  [
    ['parent revision', 'definitionEditVersion', '2'],
    ['manifest', 'manifestDigest', 'f'.repeat(64)],
    ['record digest', 'sourceRecordDigest', 'f'.repeat(64)],
    ['result ETag', 'resultEtag', ROOT_ETAG],
    ['operation index', 'index', '2'],
  ].forEach(([name, field, value]) => {
    it(`refuses mismatched ${name} without advancing known progress`, async () => {
      await inspect({}, async (f) => {
        const refs = await intentAndRoots(f);
        const journal = await journalFor(f, refs);
        const ack = childAck(f, 1);
        if (field === 'index') {
          ack.index = value;
        } else if (field === 'definitionEditVersion') {
          ack.result.receipt.parent.definitionEditVersion = value;
        } else {
          ack.result.receipt[field] = value;
        }
        await assert.rejects(journal.appendAck(ack), (e) => e.code === 'BINDING_MISMATCH');
        assert.equal(journal.snapshot().knownCount, '1');
        assert.equal(journal.snapshot().durableCount, '1');
      });
    });
  });
});

async function readOnlyBoundary(f, options = {}) {
  const sandbox = sinon.createSandbox();
  let resourcePending;
  try {
    const keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
    const identity = identityFixture(sandbox, keys);
    identity.organization.getId = () => f.apiIds.organizationId;
    identity.context.dataAccess.Organization.findById.callsFake(async (value) => (
      value === f.apiIds.organizationId ? identity.organization : null
    ));
    identity.rows.brands[0].id = f.apiIds.brandId;
    identity.rows.brands[0].organization_id = f.apiIds.organizationId;
    identity.binding.environment = f.context.environment;
    identity.consumer.getCapabilities.returns(['test:migration']);
    const actions = options.actions || ['management.inspect', 'import.definition', 'import.managed'];
    const authorizeManagement = createManagementAuthorizer({
      authorizeService: createServiceAuthorizer({
        getGrants: async () => [{
          approvalReference: 'synthetic-current-approval',
          sitesInternalAuthorityReference: 'synthetic-current-sitesinternal',
          clientId: 'test-client',
          imsOrgId: INTERNAL,
          environment: f.context.environment,
          capability: 'test:migration',
          actions,
          flags: [f.record.newContract.fullName],
        }],
      }),
    });
    const principal = await identity.technical();
    const calls = [];
    const dependencies = {
      authenticate: createIdentityAdapter({ binding: identity.binding }),
      authorizeManagement,
      storage: options.storage || {
        readDefinition: async () => (options.existing
          ? options.existingRecord || rootAck(f).result.record
          : { status: 'error', code: 'FLAG_NOT_FOUND' }),
      },
    };
    const controller = DefinitionsController(dependencies);
    resourcePending = await f.f.store.beginCreate();
    const resourceCalls = [];
    const inspector = createPageResourceInspector({
      environment: f.context.environment,
      sourceIdentityRef: f.context.sourceIdentityRef,
      visibility: {
        kind: 'visibility',
        environment: f.context.environment,
        sourceIdentityRef: f.context.sourceIdentityRef,
        reference: id(980),
        subjects: ['organizations:id', 'brands:id,organization_id',
          'organizations:unfiltered-requested-ids', 'brands:unfiltered-requested-ids'],
      },
      limits: {
        rows: 2, responseBytes: 65536, urlBytes: 8192, deadlineMs: 1000,
      },
      capture: async (value) => {
        await resourcePending.write(`${JSON.stringify(value)}\n`);
        return resourcePending.artifactId;
      },
      reader: {
        baseUrl: 'http://data-svc.internal',
        request: async (url) => {
          resourceCalls.push(String(url));
          const parsed = new URL(url);
          const table = parsed.pathname.split('/').at(-1);
          const rows = table === 'organizations' ? [{ id: f.apiIds.organizationId }]
            : [{
              id: f.apiIds.brandId,
              organization_id: options.moved ? resourceId(999) : f.apiIds.organizationId,
            }];
          const selected = rows.filter((row) => parsed.search.includes(row.id));
          return new Response(JSON.stringify(selected), {
            headers: { 'content-range': selected.length ? `0-${selected.length - 1}/${selected.length}` : '*/0' },
          });
        },
      },
    });
    return {
      calls,
      resourceCalls,
      api: { identity, dependencies, controller },
      management: {
        principal,
        authorizeManagement,
        resolveContextResources,
        resourceInspector: inspector,
        request: async (path, requestOptions) => {
          assert.equal(requestOptions.method, 'GET');
          assert.equal(path, `/feature-flags/flag/${f.record.newContract.fullName}`);
          calls.push(path);
          const { authorization } = identity.context.pathInfo.headers;
          return controller.get({
            ...identity.context,
            params: { name: f.record.newContract.fullName },
            request: new Request(`https://test.invalid${path}`, {
              headers: { authorization },
            }),
            data: undefined,
            invocation: { id: 'synthetic-preapply' },
          });
        },
      },
      async close() {
        await resourcePending.abort();
        sandbox.restore();
      },
    };
  } catch (error) {
    await resourcePending?.abort();
    sandbox.restore();
    throw error;
  }
}

describe('9642 pre-apply attribution and restricted read-only management', () => {
  it('joins source IDs, checks real current grants/GET/resources and retains deferred behavior only', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await readOnlyBoundary(f);
      try {
        const before = f.f.stats.completes;
        const reads = new Map();
        const context = {
          ...f.context,
          artifactStore: {
            ...f.context.artifactStore,
            openVerified: async (ref, options) => {
              reads.set(ref.artifactId, (reads.get(ref.artifactId) || 0) + 1);
              return f.f.store.openVerified(ref, options);
            },
          },
        };
        const result = await preapplyDryRun(
          f.input.inputRef,
          [f.record.recordId],
          context,
          boundary.management,
        );
        assert.equal(result.status, 'complete');
        assert.equal(result.count, '0');
        assert.equal(boundary.calls.length, 1);
        assert(boundary.resourceCalls.length > 0);
        assert.equal(f.resolutions(), 1);
        assert.equal(reads.get(f.input.exports[0].artifactRef.artifactId), 2);
        assert.equal(f.f.stats.completes, before + 1);
        const [intent] = await retainedFrames(f, result.reportRef);
        assert.deepEqual(intent.preapply, {
          status: 'checked', behavioralVerification: 'deferred', inspections: '1',
        });
        assert.equal(intent.records[0].targets, '2');
        assert.deepEqual(f.source.requests, []);
      } finally {
        await boundary.close();
      }
    });
  });

  it('represents fanout structurally but blocks duplicate effectful targets in v1 pre-apply', async () => {
    await inspect({ attributed: true, fanout: 2 }, async (f) => {
      const boundary = await readOnlyBoundary(f);
      try {
        const before = f.f.stats.completes;
        const decoded = await decodePreparedRecord(f.input.inputRef, f.record.recordId, f.context);
        assert.equal(decoded.counts.targets, '4');
        const result = await preapplyDryRun(
          f.input.inputRef,
          [f.record.recordId],
          f.context,
          boundary.management,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.code, 'UNRESOLVED');
        assert.equal(result.count, '0');
        assert(!result.reportRef);
        assert.equal(f.f.stats.completes, before);
        assert.equal(boundary.calls.length, 1);
      } finally {
        await boundary.close();
      }
    });
  });

  it('orders by sourceId first, not an invented cross-source operationKey meaning', async () => {
    await inspect({
      attributed: true,
      transform: (v) => (v.kind === 'target' ? {
        ...v, operationKey: v.sourceId === id(101) ? id(9000) : id(8000),
      } : v),
    }, async (f) => {
      const boundary = await readOnlyBoundary(f);
      try {
        const result = await preapplyDryRun(
          f.input.inputRef,
          [f.record.recordId],
          f.context,
          boundary.management,
        );
        assert.equal(result.status, 'complete');
        assert.equal(result.count, '0');
      } finally {
        await boundary.close();
      }
    });
  });

  [
    ['unmatched sourceId', {
      transform: (v) => (v.kind === 'target'
        ? { ...v, sourceId: id(9999) } : v),
    }],
    ['wrong exact raw-row digest', {
      transform: (v) => (v.kind === 'target'
        ? { ...v, sourceRecordDigest: 'f'.repeat(64) } : v),
    }],
    ['owner remap', {
      transform: (v) => (v.kind === 'target'
        ? { ...v, target: { organizationId: resourceId(999) } } : v),
    }],
    ['brand stripping', {
      transform: (v) => (v.kind === 'target' && v.target.brandId
        ? { ...v, target: { organizationId: v.target.organizationId } } : v),
    }],
    ['unmapped source row', { targets: 1 }],
  ].forEach(([name, options]) => {
    it(`blocks ${name} without retaining a readiness intent`, async () => {
      await inspect({ attributed: true, ...options }, async (f) => {
        const boundary = await readOnlyBoundary(f);
        try {
          const before = f.f.stats.completes;
          const result = await preapplyDryRun(
            f.input.inputRef,
            [f.record.recordId],
            f.context,
            boundary.management,
          );
          assert.equal(result.status, 'blocked');
          assert.equal(result.count, '0');
          assert(!result.reportRef);
          assert.equal(f.f.stats.completes, before);
          assert.deepEqual(f.source.requests, []);
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('does not infer import permission from inspect permission and denies before HTTP', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await readOnlyBoundary(f, { actions: ['management.inspect'] });
      try {
        const result = await preapplyDryRun(
          f.input.inputRef,
          [f.record.recordId],
          f.context,
          boundary.management,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.count, '0');
        assert.deepEqual(boundary.calls, []);
        assert.deepEqual(boundary.resourceCalls, []);
      } finally {
        await boundary.close();
      }
    });
  });

  it('blocks existing roots instead of overwriting or assuming own receipt resume', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await readOnlyBoundary(f, { existing: true });
      try {
        const before = f.f.stats.completes;
        const result = await preapplyDryRun(
          f.input.inputRef,
          [f.record.recordId],
          f.context,
          boundary.management,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.code, 'UNRESOLVED');
        assert.equal(f.f.stats.completes, before);
        assert.deepEqual(boundary.resourceCalls, []);
      } finally {
        await boundary.close();
      }
    });
  });

  it('blocks a moved current resource pair, never following the brand to its new owner', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await readOnlyBoundary(f, { moved: true });
      try {
        const result = await preapplyDryRun(
          f.input.inputRef,
          [f.record.recordId],
          f.context,
          boundary.management,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.count, '0');
        assert(boundary.resourceCalls.every((url) => !url.includes(resourceId(999))));
      } finally {
        await boundary.close();
      }
    });
  });
});

const applyOptions = {
  mode: 'apply', reason: 'Synthetic approved import', batchRows: 2, journalBytes: 16384,
};

/** Client-side HTTP response vectors, NOT a SQL idempotency implementation or proof.
 * The existing read-only identity/controller/resource boundary runs unchanged.
 * Mutation responses exercise importer contract validation; native core proof is separate.
 */
async function applyBoundary(f, state = {}) {
  const reads = state.readOptions || {};
  const boundary = await readOnlyBoundary(f, reads);
  const calls = [];
  let children = 0;
  const management = {
    ...boundary.management,
    request: async (path, request) => {
      if (request.method === 'GET') {
        return boundary.management.request(path, request);
      }
      const body = JSON.parse(request.body);
      calls.push({
        path, method: request.method, headers: request.headers, body,
      });
      assert.equal(request.headers['If-None-Match'], '*');
      assert(!request.headers['If-Match']);
      assert(!Object.hasOwn(body, 'actor') && !Object.hasOwn(body, 'updated_by'));
      if (state.beforeResponse) {
        await state.beforeResponse({
          path, request, body, calls, children,
        });
      }
      let payload;
      let status;
      let headers;
      if (request.method === 'POST') {
        assert.equal(path, '/feature-flags');
        assert.deepEqual(body.definition, f.definition);
        assert.deepEqual(body.migration, {
          importId: resourceId(900),
          manifestDigest: f.source.wave.manifestDigest,
          sourceRecordDigest: 'e'.repeat(64),
        });
        const ack = rootAck(f).result;
        if (state.rootId) {
          ack.record.flagId = state.rootId;
          ack.receipt.flagId = state.rootId;
        }
        if (state.rootEditVersion) {
          ack.record.editVersion = state.rootEditVersion;
        }
        if (state.rootEvaluationVersion) {
          ack.record.evaluationVersion = state.rootEvaluationVersion;
        }
        if (state.rootReceiptId) {
          ack.receipt.receiptId = state.rootReceiptId;
        }
        if (state.rootEtag) {
          ack.record.etag = state.rootEtag;
          ack.receipt.resultEtag = state.rootEtag;
        }
        payload = { definition: ack.record, receipt: ack.receipt };
        status = state.resumed ? 200 : 201;
        headers = { ETag: ack.record.etag, 'X-FF-Receipt': ack.receipt.receiptId };
      } else {
        children += 1;
        assert.equal(request.method, 'PUT');
        const expected = `/feature-flags/flag/${f.record.newContract.fullName}`
          + `/assignments/organizations/${ORG}${children === 2 ? `/brands/${BRAND}` : ''}`;
        assert.equal(path, expected);
        assert.equal(request.headers['X-FF-Parent-Id'], resourceId(901));
        assert.equal(request.headers['X-FF-Parent-Revision'], '1');
        assert.equal(request.headers['X-FF-Import-Id'], resourceId(900));
        assert.equal(request.headers['X-FF-Manifest-Digest'], f.source.wave.manifestDigest);
        const rowText = f.source.rowTexts[children - 1];
        assert.equal(request.headers['X-FF-Source-Record-Digest'], sha256(rowText));
        assert.deepEqual(body, { value: f.definition.defaultValue });
        const ack = childAck(f, children).result;
        ack.receipt.sourceRecordDigest = sha256(rowText);
        ack.slot.type = f.definition.type;
        ack.slot.value = body.value;
        payload = { changed: !state.resumed, slot: ack.slot, receipt: ack.receipt };
        status = state.resumed ? 200 : 201;
        headers = { 'X-FF-Receipt': ack.receipt.receiptId };
      }
      if (state.response) {
        return state.response({
          path, request, body, payload, status, headers, calls, children,
        });
      }
      return new Response(JSON.stringify(payload), {
        status, headers: { ...headers, 'cache-control': 'no-store' },
      });
    },
  };
  return {
    ...boundary, management, calls, reads,
  };
}

async function checkedIntent(f, boundary) {
  const intent = await preapplyDryRun(
    f.input.inputRef,
    [f.record.recordId],
    f.context,
    boundary.management,
  );
  assert.equal(intent.status, 'complete');
  assert.equal(intent.count, '0');
  return intent;
}

describe('9642 create-only apply and explicit guarded resume client candidate', () => {
  [
    ['boolean', false], ['int', 0], ['uint', 0], ['double', 0.25], ['string', ''],
  ].forEach(([type, value]) => {
    it(`applies exact approved ${type} data with sealed roots before guarded children`, async () => {
      await inspect({ attributed: true, type, value }, async (f) => {
        const boundary = await applyBoundary(f);
        try {
          const intent = await checkedIntent(f, boundary);
          const before = f.f.stats.completes;
          const original = boundary.management.request;
          boundary.management.request = async (path, request) => {
            if (request.method === 'PUT') {
              assert(f.f.stats.completes > before); // Root checkpoint ACK precedes every child.
            }
            return original(path, request);
          };
          const result = await applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            applyOptions,
          );
          assert.equal(result.status, 'complete');
          assert.equal(result.count, '3');
          assert.deepEqual(boundary.calls.map((c) => c.method), ['POST', 'PUT', 'PUT']);
          assert.deepEqual(f.source.requests, []);
          const frames = await retainedFrames(f, result.reportRef);
          assert.equal(frames.at(-1).status, 'complete');
          assert(!Object.hasOwn(result, 'waveReady'));
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('stops on an unknown root response and never retries until an explicit resume invocation', async () => {
    await inspect({ attributed: true }, async (f) => {
      const state = {
        beforeResponse: () => {
          throw Error('SYNTHETIC_REPLY_WITHHELD');
        },
      };
      const boundary = await applyBoundary(f, state);
      try {
        const intent = await checkedIntent(f, boundary);
        const first = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(first.code, 'OUTCOME_UNKNOWN');
        assert.equal(first.count, '0');
        assert.deepEqual(first.reportRef, intent.reportRef);
        assert.deepEqual(boundary.calls.map((c) => c.method), ['POST']);
        state.beforeResponse = null;
        state.resumed = true;
        boundary.reads.existing = true;
        const blocked = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(blocked.status, 'blocked');
        assert.equal(boundary.calls.length, 1);
        const resumed = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          { ...applyOptions, mode: 'resume' },
        );
        assert.equal(resumed.count, '3');
        assert.equal(resumed.status, 'complete');
        assert.deepEqual(boundary.calls.map((c) => c.method), ['POST', 'POST', 'PUT', 'PUT']);
      } finally {
        await boundary.close();
      }
    });
  });

  it('does not adopt an ID returned by current-name GET during explicit resume', async () => {
    await inspect({ attributed: true }, async (f) => {
      const state = {};
      const boundary = await applyBoundary(f, state);
      try {
        const intent = await checkedIntent(f, boundary);
        boundary.reads.existing = true;
        boundary.reads.existingRecord = {
          ...rootAck(f).result.record, flagId: resourceId(999), etag: '"ff1.b3RoZXI"',
        };
        state.resumed = true;
        const resumed = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          { ...applyOptions, mode: 'resume' },
        );
        assert.equal(resumed.status, 'complete');
        assert(boundary.calls.filter((c) => c.method === 'PUT')
          .every((c) => c.headers['X-FF-Parent-Id'] === resourceId(901)));
      } finally {
        await boundary.close();
      }
    });
  });

  it('keeps a historical deleted-generation conflict blocked instead of creating or adopting children', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await applyBoundary(f, {
        response: () => new Response(JSON.stringify({
          error: { code: 'IMPORT_CONFLICT', message: 'Conflict', requestId: 'synthetic' },
        }), { status: 409, headers: { 'cache-control': 'no-store' } }),
      });
      try {
        const intent = await checkedIntent(f, boundary);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          { ...applyOptions, mode: 'resume' },
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.count, '0');
        assert.deepEqual(boundary.calls.map((c) => c.method), ['POST']);
      } finally {
        await boundary.close();
      }
    });
  });

  it('stops immediately on a child transport ambiguity and keeps only actual known ACK count', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await applyBoundary(f, {
        beforeResponse: ({ request }) => {
          if (request.method === 'PUT') {
            throw Error('SYNTHETIC_CHILD_REPLY_LOST');
          }
        },
      });
      try {
        const intent = await checkedIntent(f, boundary);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(result.code, 'OUTCOME_UNKNOWN');
        assert.equal(result.count, '1');
        assert.deepEqual(boundary.calls.map((c) => c.method), ['POST', 'PUT']);
        const frames = await retainedFrames(f, result.reportRef);
        assert.equal(frames.find((frame) => frame.kind === 'outcome_unknown').index, '1');
      } finally {
        await boundary.close();
      }
    });
  });

  it('retains partial roots on a definite guarded child conflict without issuing the next child', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await applyBoundary(f, {
        response: ({
          request, payload, status, headers,
        }) => {
          if (request.method === 'PUT') {
            return new Response(JSON.stringify({
              error: { code: 'PARENT_CHANGED', message: 'Conflict', requestId: 'synthetic' },
            }), { status: 409, headers: { 'cache-control': 'no-store' } });
          }
          return new Response(JSON.stringify(payload), {
            status, headers: { ...headers, 'cache-control': 'no-store' },
          });
        },
      });
      try {
        const intent = await checkedIntent(f, boundary);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(result.status, 'partial');
        assert.equal(result.count, '1');
        assert.deepEqual(boundary.calls.map((c) => c.method), ['POST', 'PUT']);
      } finally {
        await boundary.close();
      }
    });
  });

  it('rechecks revoked import permission before any POST instead of trusting the retained intent', async () => {
    await inspect({ attributed: true }, async (f) => {
      const actions = ['management.inspect', 'import.definition', 'import.managed'];
      const boundary = await applyBoundary(f, { readOptions: { actions } });
      try {
        const intent = await checkedIntent(f, boundary);
        actions.splice(actions.indexOf('import.managed'), 1);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.count, '0');
        assert.deepEqual(boundary.calls, []);
      } finally {
        await boundary.close();
      }
    });
  });

  it('rechecks exact current resource ownership before any POST without remapping a moved brand', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await applyBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        boundary.reads.moved = true;
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.count, '0');
        assert.deepEqual(boundary.calls, []);
      } finally {
        await boundary.close();
      }
    });
  });

  it('treats a protocol-invalid receipt as unknown, not a successful commit or a retry', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await applyBoundary(f, {
        response: ({ payload, status, headers }) => {
          const changed = {
            ...payload, receipt: { ...payload.receipt, manifestDigest: 'f'.repeat(64) },
          };
          return new Response(JSON.stringify(changed), {
            status, headers: { ...headers, 'cache-control': 'no-store' },
          });
        },
      });
      try {
        const intent = await checkedIntent(f, boundary);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(result.code, 'OUTCOME_UNKNOWN');
        assert.equal(result.count, '0');
        assert.equal(boundary.calls.length, 1);
      } finally {
        await boundary.close();
      }
    });
  });

  [
    ['flagId', 'rootId', resourceId(999)],
    ['edit revision', 'rootEditVersion', '2'],
    ['evaluation revision', 'rootEvaluationVersion', '2'],
    ['receiptId', 'rootReceiptId', resourceId(990)],
    ['result ETag', 'rootEtag', '"ff1.b3RoZXI"'],
  ].forEach(([field, stateField, changed]) => {
    it(`requires the original saved root ${field} independently`, async () => {
      await inspect({ attributed: true }, async (f) => {
        const state = {};
        const boundary = await applyBoundary(f, state);
        try {
          const intent = await checkedIntent(f, boundary);
          const ack = rootAck(f);
          ack.requestDigest = sha256(stableJson({
            method: 'POST',
            path: '/feature-flags',
            condition: 'create_only',
            body: {
              definition: f.definition,
              migration: {
                importId: resourceId(900),
                manifestDigest: f.source.wave.manifestDigest,
                sourceRecordDigest: 'e'.repeat(64),
              },
            },
          }));
          const saved = await retainRootCheckpoint(
            f.f.store,
            intent.reportRef,
            [ack],
            progressOptions,
          );
          state.resumed = true;
          state[stateField] = changed;
          boundary.reads.existing = true;
          const result = await applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            { ...applyOptions, mode: 'resume', rootCheckpointRef: saved.reportRef },
          );
          assert.equal(result.code, 'OUTCOME_UNKNOWN');
          assert.equal(result.count, '0');
          assert.equal(boundary.calls.length, 1);
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('does not start children when root checkpoint retention is UNKNOWN', async () => {
    const storageOptions = {};
    await inspect({ attributed: true, storageOptions }, async (f) => {
      const boundary = await applyBoundary(f, {
        beforeResponse: () => {
          storageOptions.lostComplete = true;
        },
      });
      try {
        const intent = await checkedIntent(f, boundary);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(result.code, 'ARTIFACT_UNKNOWN');
        assert.equal(result.count, '1');
        assert(result.recoveryRef);
        assert.deepEqual(boundary.calls.map((c) => c.method), ['POST']);
      } finally {
        await boundary.close();
      }
    });
  });

  [
    ['UNKNOWN', 'lostComplete', 'ARTIFACT_UNKNOWN'],
    ['integrity', 'wrongDigest', 'ARTIFACT_INTEGRITY'],
  ].forEach(([name, option, code]) => {
    it(`keeps journal artifact ${name} distinct after an actual valid client ACK`, async () => {
      const storageOptions = {};
      await inspect({ attributed: true, storageOptions }, async (f) => {
        const boundary = await applyBoundary(f, {
          beforeResponse: ({ request }) => {
            if (request.method === 'PUT') {
              storageOptions[option] = true;
            }
          },
        });
        try {
          const intent = await checkedIntent(f, boundary);
          const run = () => applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            { ...applyOptions, batchRows: 1 },
          );
          if (name === 'UNKNOWN') {
            const result = await run();
            assert.equal(result.code, code);
            assert.equal(result.count, '2');
            assert(result.recoveryRef);
          } else {
            await assert.rejects(run(), (e) => e.code === code);
          }
          assert.deepEqual(boundary.calls.map((c) => c.method), ['POST', 'PUT']);
        } finally {
          await boundary.close();
        }
      });
    });
  });
});

/** Real API/auth/typed writer adapter and evaluator; only the SQL transport is
 * intercepted. This is not a native SQL transaction/idempotency test. */
async function controllerBoundary(f, options = {}) {
  const state = {
    root: null, rootReceipt: null, slots: new Map(), writes: [], usage: 0,
  };
  const unset = () => ({
    state: 'unset', version: '0', etag: '"ff1.dW5zZXQ"', changedAt: null,
  });
  const slot = (target) => state.slots.get(target.brandId || target.organizationId);
  const scope = (target) => ({
    flagId: state.root.flagId,
    target,
    organization: {
      managed: slot({ organizationId: target.organizationId })?.slot || unset(),
      selfService: unset(),
    },
    ...(target.brandId ? {
      brand: {
        managed: slot(target)?.slot || unset(),
        selfService: unset(),
      },
    } : {}),
    activeSelfServiceScope: null,
  });
  const scopeNock = nock('http://data-svc.internal').persist();
  const interceptor = scopeNock.post(/\/rpc\/(?:rpc_fflags_read_definition|wrpc_fflags_create_definition|wrpc_fflags_write_managed|rpc_fflags_inspect_scopes|rpc_fflags_snapshot)$/);
  interceptor.reply(200, (uri, body) => {
    const input = body.p_request;
    if (uri.endsWith('rpc_fflags_read_definition')) {
      return state.root || { status: 'error', code: 'FLAG_NOT_FOUND' };
    }
    if (uri.endsWith('wrpc_fflags_create_definition')) {
      state.writes.push('root');
      assert.equal(input.condition.kind, 'create_only');
      assert.equal(input.actor.kind, 'technical_account');
      if (state.root) {
        return { status: 'resumed', record: state.root, receipt: state.rootReceipt };
      }
      state.root = { ...rootAck(f).result.record, ...input.definition };
      state.rootReceipt = { ...rootAck(f).result.receipt, ...input.migration };
      return { status: 'ok', record: state.root, receipt: state.rootReceipt };
    }
    if (uri.endsWith('wrpc_fflags_write_managed')) {
      state.writes.push('child');
      assert.equal(input.condition.kind, 'create_only');
      assert.equal(input.migration.parent.flagId, state.root.flagId);
      assert.equal(input.migration.parent.definitionEditVersion, state.root.editVersion);
      const key = input.target.brandId || input.target.organizationId;
      const previous = state.slots.get(key);
      if (previous) {
        return { ...previous, status: 'resumed' };
      }
      const n = state.slots.size + 1;
      const entry = {
        status: 'ok',
        slot: {
          state: 'set',
          type: state.root.type,
          value: input.command.value,
          version: '1',
          etag: `"ff1.c2xvdF8${n}"`,
          changedAt: JOURNAL_TIME,
        },
        receipt: {
          ...input.migration,
          flagId: state.root.flagId,
          receiptId: resourceId(12000 + n),
          committedAt: JOURNAL_TIME,
          resultEtag: `"ff1.c2xvdF8${n}"`,
        },
      };
      state.slots.set(key, entry);
      return entry;
    }
    if (uri.endsWith('rpc_fflags_inspect_scopes')) {
      return scope(input.target);
    }
    if (uri.endsWith('rpc_fflags_snapshot')) {
      const d = state.root;
      return {
        contractVersion: '1',
        flags: input.flags.map((selected) => ({
          name: selected.name,
          definition: {
            name: d.name,
            flagId: d.flagId,
            type: d.type,
            disabled: d.disabled,
            defaultValue: d.defaultValue,
            disabledValue: d.disabledValue,
            rules: d.rules,
            evaluationVersion: d.evaluationVersion,
            sourceChangedAt: d.sourceChangedAt,
          },
          slots: {
            managedOrganization: scope(input.context).organization.managed,
            ...(input.context.brandId ? { managedBrand: scope(input.context).brand.managed } : {}),
          },
          groups: [],
        })),
      };
    }
    throw Error('Unexpected raw storage/usage/legacy route');
  });
  let boundary;
  try {
    const storage = createPostgrestAdapter({
      env: {
        POSTGREST_URL: 'http://data-svc-balanced.internal',
        POSTGREST_API_KEY: 'synthetic-only',
        AWS_ENV: 'test',
      },
    });
    const actions = [
      'management.inspect', 'import.definition', 'import.managed', 'management.preview',
    ];
    boundary = await readOnlyBoundary(f, { storage, actions });
    const targetController = TargetValuesController({
      ...boundary.api.dependencies,
      resolveTargetResources: resolveContextResources,
      createChoiceAuthorizer: () => async () => {
        throw Error('No customer writes');
      },
    });
    const preview = EvaluationController({
      ...boundary.api.dependencies,
      normalizeContext,
      resolveContextResources,
      evaluator: createEvaluator({ storage }),
      usageRecorder: {
        record: async () => {
          state.usage += 1;
          throw Error('No usage');
        },
      },
    });
    const calls = [];
    const management = {
      ...boundary.management,
      request: async (path, request) => {
        calls.push({ path, method: request.method });
        const headers = {
          authorization: boundary.api.identity.context.pathInfo.headers.authorization,
          ...request.headers,
        };
        const ctx = {
          ...boundary.api.identity.context,
          request: new Request(`https://test.invalid${path}`, {
            method: request.method, headers, ...(request.body ? { body: request.body } : {}),
          }),
          data: request.body ? JSON.parse(request.body) : undefined,
          params: { name: f.record.newContract.fullName },
          invocation: { id: 'synthetic-full-controller' },
        };
        if (path === '/feature-flags/preview') {
          return preview.preview(ctx);
        }
        if (path === '/feature-flags' && request.method === 'POST') {
          if (options.beforeRoot) {
            options.beforeRoot();
          }
          return boundary.api.controller.create(ctx);
        }
        if (path.includes('/assignments/organizations/')) {
          const parts = path.split('/');
          const [, , , , , , organizationId, targetScope, brandId] = parts;
          ctx.params.organizationId = organizationId;
          if (targetScope === 'brands') {
            ctx.params.brandId = brandId;
          }
          const response = await targetController.setManaged(ctx);
          if (options.dropChild) {
            throw Error('Synthetic delivered-to-server reply lost');
          }
          if (options.afterChild) {
            options.afterChild();
          }
          return response;
        }
        if (path.includes('/scopes?')) {
          return targetController.inspectScopes(ctx);
        }
        return boundary.api.controller.get(ctx);
      },
    };
    return {
      state,
      calls,
      management,
      actions,
      async close() {
        nock.removeInterceptor(interceptor);
        await boundary.close();
      },
    };
  } catch (error) {
    nock.removeInterceptor(interceptor);
    await boundary?.close();
    throw error;
  }
}

const managedExpectation = {
  status: 'ok',
  type: 'boolean',
  value: false,
  disabled: false,
  reason: 'MANAGED_BRAND',
  governingScope: 'brand',
};

describe('9642 complete controller apply/verify and named unbound CLI', () => {
  it('drives real root/target controllers and writer adapter before actual preview, with no usage', async () => {
    await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const applied = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(applied.status, 'complete');
        assert.deepEqual(boundary.state.writes, ['root', 'child', 'child']);
        boundary.actions.splice(boundary.actions.indexOf('import.managed'), 1);
        boundary.actions.splice(boundary.actions.indexOf('import.definition'), 1);
        const verified = await verifyAppliedIntent(
          intent.reportRef,
          applied.reportRef,
          f.context,
          boundary.management,
        );
        assert.equal(verified.status, 'complete');
        assert.equal(verified.count, '1');
        assert.equal(boundary.state.usage, 0);
        assert(boundary.calls.some((c) => c.path === '/feature-flags/preview'));
        const frames = await retainedFrames(f, verified.reportRef);
        assert.equal(frames.at(-1).readerActivation, 'held');
        assert.deepEqual(f.source.requests, []);
      } finally {
        await boundary.close();
      }
    });
  });

  it('closes the definition reader before POST rather than draining targets or retaining its lease', async () => {
    await inspect({ attributed: true }, async (f) => {
      let active = 0;
      const capturePasses = [];
      const context = {
        ...f.context,
        artifactStore: {
          ...f.context.artifactStore,
          openVerified: async (ref, options) => {
            const stream = await f.f.store.openVerified(ref, options);
            const pass = ref.artifactId === f.captureReceipt.artifactId
              ? {
                frames: 0, targets: 0, bytes: 0, closed: false,
              } : null;
            if (pass) {
              capturePasses.push(pass);
            }
            return (async function* tracked() {
              active += 1;
              try {
                let pending = Buffer.alloc(0);
                for await (const chunk of stream) {
                  if (!pass) {
                    yield chunk;
                  } else {
                    pending = Buffer.concat([pending, chunk]);
                    let newline = pending.indexOf(10);
                    while (newline !== -1) {
                      const line = pending.subarray(0, newline + 1);
                      pending = pending.subarray(newline + 1);
                      const frame = JSON.parse(line.toString('utf8'));
                      pass.frames += 1;
                      pass.targets += frame.kind === 'target' ? 1 : 0;
                      pass.bytes += line.length;
                      yield line; // Separate target chunks make draining observable.
                      newline = pending.indexOf(10);
                    }
                  }
                }
                if (pending.length) {
                  yield pending;
                }
              } finally {
                active -= 1;
                if (pass) {
                  pass.closed = true;
                }
              }
            }());
          },
        },
      };
      const boundary = await controllerBoundary(f, {
        beforeRoot: () => {
          assert.equal(active, 0);
          const definitionPass = capturePasses.at(-1);
          assert.equal(definitionPass.closed, true);
          assert.equal(definitionPass.frames, 2);
          assert.equal(definitionPass.targets, 0);
          assert(BigInt(definitionPass.bytes) < BigInt(f.captureReceipt.byteLength));
        },
      });
      try {
        const intent = await preapplyDryRun(
          f.input.inputRef,
          [f.record.recordId],
          context,
          boundary.management,
        );
        const applied = await applyPreparedIntent(
          intent.reportRef,
          context,
          boundary.management,
          applyOptions,
        );
        assert.equal(applied.status, 'complete');
        assert.equal(active, 0);
      } finally {
        await boundary.close();
      }
    });
  });

  it('never verifies an UNKNOWN/unsealed application, even if current preview values could match', async () => {
    await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
      const boundary = await controllerBoundary(f, { dropChild: true });
      try {
        const intent = await checkedIntent(f, boundary);
        const stopped = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(stopped.code, 'OUTCOME_UNKNOWN');
        assert.equal(boundary.state.slots.size, 1);
        const verified = await verifyAppliedIntent(
          intent.reportRef,
          stopped.reportRef,
          f.context,
          boundary.management,
        );
        assert.equal(verified.status, 'blocked');
        assert.equal(verified.count, '0');
        assert(!boundary.calls.some((c) => c.path === '/feature-flags/preview'));
      } finally {
        await boundary.close();
      }
    });
  });

  [
    ['UNKNOWN', 'lostComplete', 'ARTIFACT_UNKNOWN'],
    ['integrity', 'wrongDigest', 'ARTIFACT_INTEGRITY'],
  ].forEach(([name, field, code]) => {
    it(`keeps real-controller server ACK before journal artifact ${name}`, async () => {
      const storageOptions = {};
      await inspect({ attributed: true, storageOptions }, async (f) => {
        const boundary = await controllerBoundary(f, {
          afterChild: () => {
            storageOptions[field] = true;
          },
        });
        try {
          const intent = await checkedIntent(f, boundary);
          const run = () => applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            { ...applyOptions, batchRows: 1 },
          );
          if (name === 'UNKNOWN') {
            const result = await run();
            assert.equal(result.code, code);
            assert.equal(result.count, '2');
            assert(result.recoveryRef);
          } else {
            await assert.rejects(run(), (e) => e.code === code);
          }
          assert.deepEqual(boundary.state.writes, ['root', 'child']);
          assert.equal(boundary.state.slots.size, 1);
          assert.equal(boundary.state.usage, 0);
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('rejects value-only parity when the approved governing reason differs', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const applied = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        const verified = await verifyAppliedIntent(
          intent.reportRef,
          applied.reportRef,
          f.context,
          boundary.management,
        );
        assert.equal(verified.status, 'partial');
        assert.equal(verified.count, '1');
        const frames = await retainedFrames(f, verified.reportRef);
        assert.equal(frames.find((v) => v.kind === 'failure').code, 'PARITY_MISMATCH');
        assert.equal(boundary.state.usage, 0);
      } finally {
        await boundary.close();
      }
    });
  });

  it('requires management.preview separately and keeps failed diagnostics protected', async () => {
    await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const applied = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        boundary.actions.splice(boundary.actions.indexOf('management.preview'), 1);
        const verified = await verifyAppliedIntent(
          intent.reportRef,
          applied.reportRef,
          f.context,
          boundary.management,
        );
        assert.equal(verified.status, 'blocked');
        assert.equal(verified.count, '0');
        assert(verified.reportRef);
        assert(!boundary.calls.some((c) => c.path === '/feature-flags/preview'));
      } finally {
        await boundary.close();
      }
    });
  });

  it('rejects original-root revision changes even when current values still match', async () => {
    await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const applied = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        boundary.state.root.editVersion = '2';
        boundary.state.root.etag = '"ff1.ZWRpdA"';
        const result = await verifyAppliedIntent(
          intent.reportRef,
          applied.reportRef,
          f.context,
          boundary.management,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.count, '0');
        assert(!boundary.calls.some((c) => c.path === '/feature-flags/preview'));
      } finally {
        await boundary.close();
      }
    });
  });

  it('rejects authenticated but altered terminal/index coverage before any preview', async () => {
    await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const applied = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        const frames = await retainedFrames(f, applied.reportRef);
        frames.at(-1).knownCount = '2';
        const pending = await f.f.store.beginCreate();
        for (const frame of frames) {
          // eslint-disable-next-line no-await-in-loop -- Bounded serial operation.
          await pending.write(`${JSON.stringify(frame)}\n`);
        }
        const altered = asRef(await pending.complete());
        const result = await verifyAppliedIntent(
          intent.reportRef,
          altered,
          f.context,
          boundary.management,
        );
        assert.equal(result.status, 'blocked');
        assert.equal(result.count, '0');
        assert(!boundary.calls.some((c) => c.path === '/feature-flags/preview'));
      } finally {
        await boundary.close();
      }
    });
  });

  ['mixed', 'shared'].forEach((unsupported) => {
    it(`blocks approved ${unsupported} inputs without creating a flag or silently merging`, async () => {
      await inspect({ attributed: true, unsupported }, async (f) => {
        const boundary = await controllerBoundary(f);
        try {
          const result = await preapplyDryRun(
            f.input.inputRef,
            f.input.index.records.map((r) => r.recordId),
            f.context,
            boundary.management,
          );
          assert.equal(result.status, 'blocked');
          assert.equal(result.count, '0');
          assert.deepEqual(boundary.state.writes, []);
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('runs the three named commands only through an explicitly supplied approved binding', async () => {
    await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const commands = createMigrationCommands({
          context: f.context, management: boundary.management, journalBytes: 16384, batchRows: 2,
        });
        const events = [];
        const dependencies = { commands, output: (v) => events.push(v) };
        assert.equal(await runCli([
          'dry-run', '--input-ref', f.input.inputRef, '--record-id', f.record.recordId,
        ], dependencies), 0);
        const intentRef = events.at(-1).reportRef;
        assert.equal(await runCli([
          'apply', '--intent-ref', JSON.stringify(intentRef), '--reason', 'Synthetic import',
        ], dependencies), 0);
        const applied = events.at(-1).reportRef;
        assert.equal(await runCli([
          'verify', '--intent-ref', JSON.stringify(intentRef), '--apply-ref', JSON.stringify(applied),
        ], dependencies), 0);
        assert.equal(events.at(-1).count, '1');
        assert(!JSON.stringify(events).includes('recordedOld'));
        assert(!JSON.stringify(events).includes('SYNTHETIC_REPLY'));
        const unbound = [];
        assert.equal(await runCli(['verify'], { output: (v) => unbound.push(v) }), 1);
        assert.equal(unbound[0].code, 'COMMAND_UNAVAILABLE');
      } finally {
        await boundary.close();
      }
    });
  });
});

describe('PR633 R1 bounded technical regressions', () => {
  it('4680203666 preserves child OUTCOME_UNKNOWN when retaining its marker exceeds the journal budget', async () => {
    await inspect({ attributed: true }, async (f) => {
      const boundary = await controllerBoundary(f, { dropChild: true });
      try {
        const intent = await checkedIntent(f, boundary);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          { ...applyOptions, journalBytes: 10 },
        );
        assert.equal(result.status, 'unknown');
        assert.equal(result.code, 'OUTCOME_UNKNOWN');
        assert.equal(result.count, '1');
        assert(!result.recoveryRef);
        const frames = await retainedFrames(f, result.reportRef);
        assert.equal(frames[0].kind, 'root_checkpoint');
        assert.deepEqual(frames[0].intentRef, intent.reportRef);
        assert.deepEqual(boundary.state.writes, ['root', 'child']);
        assert.equal(boundary.state.slots.size, 1);
      } finally {
        await boundary.close();
      }
    });
  });

  it('4680203695 recognizes a committed canonical receipt from an uppercase approved importId', async () => {
    const upper = 'ABCDEFAB-1234-4ABC-8DEF-ABCDEFABCDEF';
    await inspect({ attributed: true, importId: upper }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const result = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        assert.equal(result.status, 'complete');
        assert.equal(result.count, '3');
        assert.equal(boundary.state.rootReceipt.importId, upper.toLowerCase());
        const [rawHeader] = await retainedFrames(f, asRef(f.captureReceipt));
        assert.equal(
          rawHeader.binding.importId,
          upper,
        ); // Retained approved bytes are not rewritten.
      } finally {
        await boundary.close();
      }
    });
  });

  [
    ['4680203739 uppercase destination', { uppercaseTargets: true }],
    ['UUID-only comparison context normalization', { uppercaseContext: true, contextText: true }],
  ].forEach(([name, options]) => {
    it(`verifies ${name} without changing non-UUID text or retained source evidence`, async () => {
      await inspect({
        attributed: true,
        letterUUIDs: true,
        expectedNew: managedExpectation,
        flagName: 'Synthetic.Gate',
        ...options,
      }, async (f) => {
        const boundary = await controllerBoundary(f);
        try {
          const digest = f.captureReceipt.contentDigest;
          const intent = await checkedIntent(f, boundary);
          const applied = await applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            applyOptions,
          );
          assert.equal(applied.status, 'complete');
          const verified = await verifyAppliedIntent(
            intent.reportRef,
            applied.reportRef,
            f.context,
            boundary.management,
          );
          assert.equal(verified.status, 'complete');
          assert.equal(verified.count, '1');
          assert.equal(boundary.state.root.name, 'Synthetic.Gate');
          const raw = await retainedFrames(f, asRef(f.captureReceipt));
          assert.equal(f.captureReceipt.contentDigest, digest);
          const sourceRow = JSON.parse(f.source.rowTexts[0]);
          const firstTarget = raw.find((frame) => frame.kind === 'target');
          assert.equal(firstTarget.sourceId, sourceRow[0]);
          assert.equal(firstTarget.sourceRecordDigest, sha256(f.source.rowTexts[0]));
          if (options.uppercaseTargets) {
            assert.equal(firstTarget.target.organizationId, f.apiIds.organizationId.toUpperCase());
          }
          if (options.uppercaseContext) {
            const comparison = raw.find((frame) => frame.kind === 'comparison');
            assert.equal(comparison.context.organizationId, f.apiIds.organizationId.toUpperCase());
            assert.equal(comparison.context.resourceImsOrgId, IMS);
            assert.equal(comparison.context.viewerImsOrgId, INTERNAL);
            assert.equal(comparison.context.userKey, 'AbCdEfAb-1234-4AbC-8DeF-AbCdEfAbCdEf');
          }
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('4680203704 verifies multiple nonempty ACK pages in original operation order', async () => {
    await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const applied = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          { ...applyOptions, batchRows: 1 },
        );
        assert.equal(applied.status, 'complete');
        const chain = await readCompletedApplication(
          f.f.store,
          intent.reportRef,
          applied.reportRef,
          progressOptions,
        );
        const observed = [];
        for await (const ack of chain.acknowledgements()) {
          observed.push({ index: ack.index, operationKey: ack.operationKey, target: ack.target });
        }
        assert.deepEqual(observed, [
          { index: '1', operationKey: id(1000), target: { organizationId: ORG } },
          { index: '2', operationKey: id(1001), target: { organizationId: ORG, brandId: BRAND } },
        ]);
        const verified = await verifyAppliedIntent(
          intent.reportRef,
          applied.reportRef,
          f.context,
          boundary.management,
        );
        assert.equal(verified.status, 'complete');
        assert.equal(verified.count, '1');
      } finally {
        await boundary.close();
      }
    });
  });

  ['root', 'child'].forEach((phase) => {
    it(`4680203683 keeps post-delivery HTTP400 ${phase} ambiguity and never retries`, async () => {
      await inspect({ attributed: true }, async (f) => {
        const boundary = await applyBoundary(f, {
          response: ({
            request, payload, status, headers,
          }) => {
            if ((phase === 'root') === (request.method === 'POST')) {
              return new Response(JSON.stringify({
                error: {
                  code: 'INVALID_REQUEST',
                  message: 'Synthetic post-delivery error',
                  requestId: 'synthetic',
                },
              }), { status: 400, headers: { 'cache-control': 'no-store' } });
            }
            return new Response(JSON.stringify(payload), {
              status, headers: { ...headers, 'cache-control': 'no-store' },
            });
          },
        });
        try {
          const intent = await checkedIntent(f, boundary);
          const result = await applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            applyOptions,
          );
          assert.equal(result.code, 'OUTCOME_UNKNOWN');
          assert.equal(result.count, phase === 'root' ? '0' : '1');
          assert.deepEqual(
            boundary.calls.map((c) => c.method),
            phase === 'root' ? ['POST'] : ['POST', 'PUT'],
          );
          assert(!result.recoveryRef);
          if (phase === 'root') {
            assert.deepEqual(result.reportRef, intent.reportRef);
          } else {
            const frames = await retainedFrames(f, result.reportRef);
            assert.equal(frames.find((frame) => frame.kind === 'outcome_unknown').index, '1');
          }
        } finally {
          await boundary.close();
        }
      });
    });
  });

  [
    ['4680203721 root configuration', 'POST'],
    ['4680203779 child scalar', 'PUT'],
  ].forEach(([name, method]) => {
    it(`rejects a schema-valid wrong ${name} ACK without counting or retrying it`, async () => {
      await inspect({ attributed: true }, async (f) => {
        const boundary = await applyBoundary(f, {
          response: ({
            request, payload, status, headers,
          }) => {
            let changed = payload;
            if (request.method === method) {
              changed = method === 'POST'
                ? { ...payload, definition: { ...payload.definition, defaultValue: true } }
                : { ...payload, slot: { ...payload.slot, value: true } };
            }
            return new Response(JSON.stringify(changed), {
              status, headers: { ...headers, 'cache-control': 'no-store' },
            });
          },
        });
        try {
          const intent = await checkedIntent(f, boundary);
          const result = await applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            applyOptions,
          );
          assert.equal(result.code, 'OUTCOME_UNKNOWN');
          assert.equal(result.count, method === 'POST' ? '0' : '1');
          assert.equal(boundary.calls.length, method === 'POST' ? 1 : 2);
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('4680203729 named CLI resume completes original receipts with an explicit saved root constraint', async () => {
    await inspect({ attributed: true }, async (f) => {
      const state = {};
      const boundary = await applyBoundary(f, state);
      try {
        const intent = await checkedIntent(f, boundary);
        const ack = rootAck(f);
        const [document] = await retainedFrames(f, intent.reportRef);
        ack.requestDigest = definitionRequestDigest(f.definition, document.binding, 'e'.repeat(64));
        const saved = await retainRootCheckpoint(
          f.f.store,
          intent.reportRef,
          [ack],
          progressOptions,
        );
        state.resumed = true;
        boundary.reads.existing = true;
        const commands = createMigrationCommands({
          context: f.context, management: boundary.management, journalBytes: 16384, batchRows: 2,
        });
        const events = [];
        assert.equal(await runCli([
          'apply', '--intent-ref', JSON.stringify(intent.reportRef), '--resume',
          '--root-ref', JSON.stringify(saved.reportRef), '--reason', 'Synthetic explicit resume',
        ], { commands, output: (value) => events.push(value) }), 0);
        assert.equal(events.at(-1).status, 'complete');
        assert.equal(events.at(-1).count, '3');
        assert.deepEqual(boundary.calls.map((c) => c.method), ['POST', 'PUT', 'PUT']);
      } finally {
        await boundary.close();
      }
    });
  });

  it('4680203769 CLI forwards the saved root identity constraint, not just the resume flag', async () => {
    await inspect({ attributed: true }, async (f) => {
      const state = {};
      const boundary = await applyBoundary(f, state);
      try {
        const intent = await checkedIntent(f, boundary);
        const ack = rootAck(f);
        const [document] = await retainedFrames(f, intent.reportRef);
        ack.requestDigest = definitionRequestDigest(f.definition, document.binding, 'e'.repeat(64));
        const saved = await retainRootCheckpoint(
          f.f.store,
          intent.reportRef,
          [ack],
          progressOptions,
        );
        state.resumed = true;
        state.rootId = resourceId(999);
        boundary.reads.existing = true;
        const commands = createMigrationCommands({
          context: f.context, management: boundary.management, journalBytes: 16384,
        });
        const events = [];
        assert.equal(await runCli([
          'apply', '--intent-ref', JSON.stringify(intent.reportRef), '--resume',
          '--root-ref', JSON.stringify(saved.reportRef), '--reason', 'Synthetic constrained resume',
        ], { commands, output: (value) => events.push(value) }), 1);
        assert.equal(events.at(-1).code, 'OUTCOME_UNKNOWN');
        assert.equal(events.at(-1).count, '0');
        assert.equal(boundary.calls.length, 1);
      } finally {
        await boundary.close();
      }
    });
  });

  [
    ['4680203816 preview revision', 'revision', 'PARITY_MISMATCH'],
    ['4680203826 typed preview error', 'unavailable', 'PREVIEW_UNAVAILABLE'],
  ].forEach(([name, mode, failure]) => {
    it(`protects ${name} diagnostics without configured-false or value-only acceptance`, async () => {
      await inspect({ attributed: true, expectedNew: managedExpectation }, async (f) => {
        const boundary = await controllerBoundary(f);
        try {
          const intent = await checkedIntent(f, boundary);
          const applied = await applyPreparedIntent(
            intent.reportRef,
            f.context,
            boundary.management,
            applyOptions,
          );
          const original = boundary.management.request;
          boundary.management.request = async (path, request) => {
            const response = await original(path, request);
            if (path !== '/feature-flags/preview') {
              return response;
            }
            const body = await response.json();
            const flagName = f.record.newContract.fullName;
            body.results[flagName] = mode === 'revision'
              ? {
                ...body.results[flagName],
                evaluationRevision: {
                  ...body.results[flagName].evaluationRevision, definition: '2',
                },
              } : { status: 'error', code: 'GROUP_UNAVAILABLE' };
            return new Response(JSON.stringify(body), {
              status: 200, headers: { 'cache-control': 'no-store' },
            });
          };
          const result = await verifyAppliedIntent(
            intent.reportRef,
            applied.reportRef,
            f.context,
            boundary.management,
          );
          assert.equal(result.status, 'partial');
          assert.equal(result.count, '1');
          const frames = await retainedFrames(f, result.reportRef);
          assert.equal(frames.find((frame) => frame.kind === 'failure').code, failure);
          const comparison = frames.find((frame) => frame.kind === 'comparison');
          assert.equal(comparison.outcome, mode === 'revision' ? 'mismatch' : 'unavailable');
          if (mode === 'unavailable') {
            assert(!Object.hasOwn(comparison.actual, 'value'));
          }
          assert.equal(boundary.state.usage, 0);
        } finally {
          await boundary.close();
        }
      });
    });
  });

  it('4680203845 preserves verification-report UNKNOWN pins and completed count after apply', async () => {
    const storageOptions = {};
    await inspect({
      attributed: true, storageOptions, expectedNew: managedExpectation,
    }, async (f) => {
      const boundary = await controllerBoundary(f);
      try {
        const intent = await checkedIntent(f, boundary);
        const applied = await applyPreparedIntent(
          intent.reportRef,
          f.context,
          boundary.management,
          applyOptions,
        );
        storageOptions.lostComplete = true;
        const result = await verifyAppliedIntent(
          intent.reportRef,
          applied.reportRef,
          f.context,
          boundary.management,
        );
        assert.equal(result.code, 'ARTIFACT_UNKNOWN');
        assert.equal(result.count, '1');
        assert.deepEqual(result.reportRef, applied.reportRef);
        assert(result.recoveryRef);
        const recovered = await f.f.store.openRecovery(result.recoveryRef);
        for await (const _ of recovered.stream) { /* authenticate retained synthetic report */ }
        assert.equal(boundary.state.usage, 0);
      } finally {
        await boundary.close();
      }
    });
  });
});
