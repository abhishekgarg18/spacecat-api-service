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
// @ts-check
import { z } from 'zod';
import {
  families, inputTimeSchema, scalarMatches, scalarSchema, typeSchema,
} from '../../src/feature-flag-service/storage/contracts.js';
import { preparedOutcomeSchema } from '../../src/controllers/feature-flag-service/evaluation.js';
import {
  isDigest, isId, isText, MigrationError, recordDigest, requireThat, stableJson,
} from './ledger.js';
import { compareKeys, isDecimal } from './export.js';
import {
  createPreparedReadOperation, loadPreparedRecord, readFrames,
} from './reconcile.js';
import {
  normalizeCommandResult, preparedApiUuidSchema, preparedContextSchema,
  preparedTargetSchema, retainPreparedIntent,
} from './receipts.js';
import { requirePrincipal } from '../../src/feature-flag-service/auth/identity.js';
import { AuthorizationError } from '../../src/feature-flag-service/auth/errors.js';

/** @typedef {Pick<import('./reconcile.js').ReconciliationContext,
 * 'environment'|'sourceIdentityRef'|'resolveInput'|'migrationLeadRef'|'limits'>
 * & {artifactStore: import('./receipts.js').ProgressStore}
 * } PreparedContext */
const referenceId = z.string().refine(isId);
const digest = z.string().refine(isDigest);
const decimal = z.string().refine(isDecimal);
const artifactRef = z.object({
  artifactId: referenceId, contentDigest: digest, cipherDigest: digest,
}).strict();
const header = z.object({
  kind: z.literal('header'),
  schemaVersion: z.literal('1'),
  recordId: referenceId,
  recordDigest: digest,
  binding: z.object({
    environment: z.string().min(1).refine(isText),
    sourceIdentityRef: referenceId,
    scopeDigest: digest,
    exportArtifactRef: artifactRef,
    waveId: referenceId,
    epoch: decimal,
    manifestDigest: digest,
    datasetDigest: digest,
    importId: preparedApiUuidSchema,
  }).strict(),
  references: z.object({
    contextRef: referenceId,
    authRef: referenceId,
    mappingRef: referenceId,
    differencesRef: referenceId,
    semantics: z.record(referenceId),
    execution: z.record(referenceId),
  }).strict(),
}).strict();
const definition = z.object({
  kind: z.literal('definition'),
  definition: families.createDefinition.request.shape.p_request.shape.definition,
  sourceRecordDigest: digest,
}).strict();
const target = z.object({
  kind: z.literal('target'),
  sourceId: referenceId,
  operationKey: referenceId,
  sourceRecordDigest: digest,
  target: preparedTargetSchema,
  command: z.object({ value: scalarSchema }).strict(),
}).strict();
const oldMetadata = {
  evidenceRef: referenceId, lifetimeRef: referenceId, observedAt: inputTimeSchema,
};
const oldOutcome = z.union([
  z.object({
    status: z.literal('ok'), type: typeSchema, value: scalarSchema, ...oldMetadata,
  }).strict().refine((v) => scalarMatches(v.type, v.value)),
  z.object({
    status: z.literal('error'), code: z.string().min(1).refine(isText), ...oldMetadata,
  }).strict(),
]);
const comparison = z.object({
  kind: z.literal('comparison'),
  comparisonId: referenceId,
  // Membership in the already validated declared consumer list closes this object.
  consumer: z.unknown(),
  context: preparedContextSchema,
  recordedOld: oldOutcome,
  expectedNew: preparedOutcomeSchema,
  differenceRef: referenceId.nullable(),
}).strict();
const terminal = z.object({
  kind: z.literal('terminal'),
  schemaVersion: z.literal('1'),
  definitions: z.literal('1'),
  targets: decimal,
  comparisons: decimal,
}).strict();

/** @template {z.ZodTypeAny} T @param {T} schema @param {unknown} value
 * @returns {z.infer<T>} */
function decode(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new MigrationError('ledger', 'INVALID_LEDGER', undefined);
  }
  return result.data;
}

/** @param {unknown} condition @param {string} [code] */
function check(condition, code = 'BINDING_MISMATCH') {
  requireThat(condition, code, 'ledger');
}
/** @param {unknown} left @param {unknown} right */
function same(left, right) {
  return stableJson(left) === stableJson(right);
}
/** @param {string|null} previous @param {string} key */
function ordered(previous, key) {
  check(
    previous === null || Buffer.compare(Buffer.from(previous), Buffer.from(key)) < 0,
    'CURSOR_MISMATCH',
  );
}

/**
 * Decode one complete approved capture without retaining targets/comparisons.
 * This is a record-scoped structural pass, NOT a persisted intent or wave-ready
 * result. Current resource preflight, per-target mapping/row attribution and
 * whole-wave coverage must still qualify before any management mutation.
 * No writer, names source, usage or management call occurs here.
 * @param {Awaited<ReturnType<typeof loadPreparedRecord>>} loaded
 * @param {AbortSignal} [signal]
 */
async function decodeLoadedPreparedRecord(loaded, signal) {
  const { record, exportMetadata: source } = loaded;
  if (!source) {
    throw new MigrationError('ledger', 'VALIDATION_FAILED', undefined);
  }
  const contract = record.newContract;
  let phase = 'header';
  /** @type {z.infer<typeof header>['binding']|undefined} */
  let binding;
  /** @type {string|null} */
  let lastTarget = null;
  /** @type {string|null} */
  let lastComparison = null;
  let targets = 0n;
  let comparisons = 0n;
  let definitionSourceRecordDigest;
  for await (const raw of readFrames(
    loaded.context.artifactStore,
    loaded.captureRef,
    loaded.context.limits.artifactBytes,
    signal,
  )) {
    check(raw !== null && typeof raw === 'object' && !Array.isArray(raw), 'INVALID_LEDGER');
    if (phase === 'header') {
      const value = decode(header, raw);
      binding = value.binding;
      check(value.recordId === record.recordId && value.recordDigest === recordDigest(record));
      check(binding.environment === loaded.input.environment
        && binding.sourceIdentityRef === loaded.context.sourceIdentityRef
        && binding.scopeDigest === loaded.scope
        && same(binding.exportArtifactRef, source.artifactRef)
        && binding.waveId === source.waveId && binding.epoch === source.epoch
        && binding.manifestDigest === source.manifestDigest
        && binding.datasetDigest === source.datasetDigest);
      check(same(value.references, {
        contextRef: contract.contextRef,
        authRef: contract.authRef,
        mappingRef: contract.mappingRef,
        differencesRef: contract.differencesRef,
        semantics: record.semantics,
        execution: record.execution,
      }));
      phase = 'definition';
    } else if (phase === 'definition') {
      const value = decode(definition, raw);
      definitionSourceRecordDigest = value.sourceRecordDigest;
      if (!binding) {
        throw new MigrationError('ledger', 'INVALID_LEDGER', undefined);
      }
      check(value.definition.name === contract.fullName && value.definition.type === contract.type
        && value.definition.defaultValue === contract.defaultValue
        && value.definition.disabledValue === contract.disabledValue);
      const body = {
        definition: value.definition,
        migration: {
          importId: binding.importId,
          manifestDigest: binding.manifestDigest,
          sourceRecordDigest: value.sourceRecordDigest,
        },
      };
      check(Buffer.byteLength(JSON.stringify(body)) <= 262144, 'BYTE_LIMIT');
      // The API separately checks the actual formed p_request's 256KiB budget.
      // Do not forge actor/reason/requestId metadata or subtract the 64KiB record cap.
      phase = 'targets';
    } else if (raw.kind === 'target' && phase === 'targets') {
      const value = decode(target, raw);
      ordered(lastTarget, `${value.sourceId}/${value.operationKey}`);
      check(scalarMatches(contract.type, value.command.value), 'ROW_INVALID');
      lastTarget = `${value.sourceId}/${value.operationKey}`;
      targets += 1n;
    } else if (raw.kind === 'comparison' && ['targets', 'comparisons'].includes(phase)) {
      const value = decode(comparison, raw);
      ordered(lastComparison, value.comparisonId);
      check(record.consumers.some(/** @param {unknown} c */ (c) => same(c, value.consumer)));
      const evidence = loaded.evidence.get(value.recordedOld.evidenceRef);
      check(evidence && ['runtime', 'record_support'].includes(evidence.kind)
        && evidence.sourceIdentityRef === loaded.context.sourceIdentityRef
        && value.recordedOld.lifetimeRef === record.semantics.cacheLifetimeRef);
      check(value.expectedNew.status !== 'ok' || value.expectedNew.type === contract.type);
      if (value.differenceRef === null) {
        check(value.recordedOld.status === value.expectedNew.status
          && (value.recordedOld.status === 'ok' && value.expectedNew.status === 'ok'
            ? value.recordedOld.type === value.expectedNew.type
              && value.recordedOld.value === value.expectedNew.value
            : value.recordedOld.status === 'error' && value.expectedNew.status === 'error'
              && value.recordedOld.code === value.expectedNew.code));
      } else {
        check(value.differenceRef === contract.differencesRef);
      }
      lastComparison = value.comparisonId;
      comparisons += 1n;
      phase = 'comparisons';
    } else if (raw.kind === 'terminal' && ['targets', 'comparisons'].includes(phase)) {
      const value = decode(terminal, raw);
      check(value.targets === targets.toString()
        && value.comparisons === comparisons.toString(), 'COUNT_MISMATCH');
      phase = 'done';
    } else {
      throw new MigrationError('ledger', 'INVALID_LEDGER', undefined);
    }
  }
  check(phase === 'done', 'VALIDATION_FAILED');
  if (!binding || !definitionSourceRecordDigest) {
    throw new MigrationError('ledger', 'VALIDATION_FAILED', undefined);
  }
  return Object.freeze({
    inputRef: loaded.input.inputRef,
    inputDigest: loaded.inputDigest,
    recordId: record.recordId,
    scopeDigest: loaded.scope,
    captureRef: Object.freeze({ ...loaded.captureRef }),
    counts: Object.freeze({
      definitions: '1', targets: targets.toString(), comparisons: comparisons.toString(),
    }),
    sourceCounts: Object.freeze({ ...source.counts }),
    binding: Object.freeze({
      ...binding, exportArtifactRef: Object.freeze({ ...binding.exportArtifactRef }),
    }),
    pageRows: loaded.pageRows,
    definitionSourceRecordDigest,
  });
}

/** Standalone structural compatibility entrypoint; no readiness claim.
 * @param {string} inputRef @param {string} recordId @param {PreparedContext} context
 * @param {{signal?: AbortSignal}} [options] */
export async function decodePreparedRecord(inputRef, recordId, context, { signal } = {}) {
  const loaded = await loadPreparedRecord(inputRef, recordId, context, signal);
  return decodeLoadedPreparedRecord(loaded, signal);
}

/**
 * Persist the fully decoded prepared intent before any future mutation stage.
 * The returned locator must reach the operator BEFORE apply starts. This internal
 * primitive is not CLI activation or current-resource/whole-wave readiness.
 * Its G2 completion acknowledges intent persistence only, with zero completed
 * management operations/comparisons; planned counts are protected metadata.
 * At most32 record summaries are retained, never target or comparison arrays.
 * @param {string} inputRef @param {string[]} recordIds @param {PreparedContext} context
 * @param {{signal?: AbortSignal}} [options]
 */
export async function persistPreparedIntent(inputRef, recordIds, context, { signal } = {}) {
  check(
    Array.isArray(recordIds) && recordIds.length > 0 && recordIds.length <= 32,
    'INVALID_INPUT',
  );
  const records = [];
  /** @type {Awaited<ReturnType<typeof decodePreparedRecord>>|undefined} */
  let first;
  /** @type {string|null} */
  let previous = null;
  const operation = await createPreparedReadOperation(inputRef, context, signal);
  for (const recordId of recordIds) {
    ordered(previous, recordId);
    // eslint-disable-next-line no-await-in-loop -- One operation-scoped metadata/export verifier.
    const loaded = await operation.loadRecord(recordId);
    // eslint-disable-next-line no-await-in-loop -- Complete every capture before retaining intent.
    const decoded = await decodeLoadedPreparedRecord(loaded, signal);
    if (first) {
      check(decoded.inputDigest === first.inputDigest && same(decoded.binding, first.binding)
        && decoded.pageRows === first.pageRows);
    } else {
      first = decoded;
    }
    records.push({
      recordId,
      captureRef: decoded.captureRef,
      scopeDigest: decoded.scopeDigest,
      sourceRecordDigest: decoded.definitionSourceRecordDigest,
      targets: decoded.counts.targets,
    });
    previous = recordId;
  }
  if (!first) {
    throw new MigrationError('ledger', 'UNRESOLVED', undefined);
  }
  return retainPreparedIntent(context.artifactStore, {
    kind: 'prepared_intent',
    schemaVersion: '1',
    inputRef,
    inputDigest: first.inputDigest,
    binding: first.binding,
    pageRows: first.pageRows,
    records,
  }, { artifactBytes: context.limits.artifactBytes, signal });
}

/** @typedef {Awaited<ReturnType<typeof loadPreparedRecord>>} LoadedRecord */
/** @typedef {{loaded: LoadedRecord,
 * decoded: Awaited<ReturnType<typeof decodeLoadedPreparedRecord>>}} CheckedRecord */
/** Consumed views only. The original object must still pass requirePrincipal's
 * sealed-identity check at runtime; these declarations confer no authority.
 * @typedef {{readonly kind:string,readonly environment:string}} ManagementPrincipalView
 * @typedef {'management.inspect'|'management.preview'|'import.definition'|'import.managed'}
 * PreapplyAction
 * @typedef {z.infer<typeof preparedContextSchema>} PreparedFlagContext
 * @typedef {{organizationId:string,brandId:string|null}} ResourcePair
 * @typedef {ResourcePair & {status:'current_pair'|'wrong_owner'|'nonexistent'|
 * 'not_checked'|'lookup_unavailable',evidenceRef:string|null}} ResourceObservation
 */
/** @callback AuthorizeManagement
 * @param {ManagementPrincipalView} principal
 * @param {{action:PreapplyAction,names:string[]}} selection
 * @returns {Promise<unknown>} */
/** @callback ResolveComparisonResources
 * @param {ManagementPrincipalView} principal @param {PreparedFlagContext} context
 * @returns {Promise<unknown>} */
/** @callback InspectResourcePage
 * @param {ResourcePair[]} pairs @param {{signal?:AbortSignal}} [options]
 * @returns {Promise<ResourceObservation[]>} */
/** @callback ManagementRequest
 * @param {string} path @param {{method:'GET',signal?:AbortSignal}} options
 * @returns {Promise<Response>} */
/** @typedef {object} DryRunManagement
 * @property {ManagementPrincipalView} principal
 * @property {AuthorizeManagement} authorizeManagement
 * @property {ResolveComparisonResources} resolveContextResources
 * @property {ManagementRequest} request
 * @property {{inspectPage: InspectResourcePage}} resourceInspector Existing qualified projection.
 */
/** @type {ReadonlyArray<PreapplyAction>} */
const PREAPPLY_ACTIONS = Object.freeze([
  'management.inspect', 'import.definition', 'import.managed',
]);

/** Thin named-GET response read: exporter readEnvelope requires SQL status=ok and
 * discards non-2xx bodies, so it cannot identify this API's FLAG_NOT_FOUND error.
 * @param {Response} response @param {AbortSignal} [signal] */
export async function readManagementBody(response, signal) {
  const chunks = [];
  let bytes = 0;
  try {
    check(
      response.body && response.headers.get('cache-control') === 'no-store',
      'INVALID_RESPONSE',
    );
    if (!response.body) {
      throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
    }
    for await (const chunk of response.body) {
      signal?.throwIfAborted();
      bytes += chunk.byteLength;
      check(bytes <= 1048576, 'BYTE_LIMIT');
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } finally {
    if (response.body && !response.body.locked) {
      await response.body.cancel().catch(() => {});
    }
  }
}

/** @param {{product:string,flagName:string}} source */
function sourceKey(source) {
  return [source.product, source.flagName, ''];
}

/**
 * Pre-apply checks only: no mutation/evaluate/preview RPC or proposed-value oracle.
 * Missing planned roots defer behavior; actual preview verification is mandatory
 * AFTER create-only seed and BEFORE wave/readers can become ready.
 * Current existing roots block here: saved-own-receipt reconciliation is a later,
 * separately guarded apply path, never an assumption that existing data is ours.
 * @param {string} inputRef @param {string[]} recordIds @param {PreparedContext} context
 * @param {DryRunManagement} management
 * @param {{signal?:AbortSignal,resume?:boolean,actions?:ReadonlyArray<PreapplyAction>}} [options]
 */
async function inspectPreparedPlan(
  inputRef,
  recordIds,
  context,
  management,
  { signal, resume = false, actions = PREAPPLY_ACTIONS } = {},
) {
  requirePrincipal(management.principal); // Existing sealed identity, not caller fields.
  check(management.principal.kind === 'technical_account'
      && management.principal.environment === context.environment, 'UNRESOLVED');
  check(Array.isArray(recordIds) && recordIds.length > 0 && recordIds.length <= 32
      && new Set(recordIds).size === recordIds.length, 'INVALID_INPUT');
  const operation = await createPreparedReadOperation(inputRef, context, signal);
  /** @type {CheckedRecord[]} */
  const records = [];
  for (const recordId of recordIds) {
    // eslint-disable-next-line no-await-in-loop -- One operation, bounded metadata.
    const loaded = await operation.loadRecord(recordId);
    // eslint-disable-next-line no-await-in-loop -- Complete capture integrity before inspection.
    const decoded = await decodeLoadedPreparedRecord(loaded, signal);
    records.push({ loaded, decoded });
  }
  records.sort((a, b) => compareKeys(
    sourceKey(a.loaded.record.source),
    sourceKey(b.loaded.record.source),
  ));
  const first = records[0];
  check(first && records.length === first.loaded.waveKeys.length, 'UNRESOLVED');
  // Shared-root merge orchestration needs an explicit single root operation.
  // Do not silently schedule duplicate root creates from separate source records.
  check(new Set(records.map((item) => item.loaded.record.newContract.fullName)).size
      === records.length, 'UNRESOLVED');
  const keys = new Set(first.loaded.waveKeys.map(
    /** @param {{product:string,flagName:string}} key */
    (key) => stableJson(sourceKey(key)),
  ));
  for (let n = 0; n < records.length; n += 1) {
    const item = records[n];
    check(same(item.decoded.binding, first.decoded.binding)
        && item.decoded.inputDigest === first.decoded.inputDigest
        && item.decoded.pageRows === first.decoded.pageRows
        && same(item.loaded.waveKeys, first.loaded.waveKeys)
        && keys.delete(stableJson(sourceKey(item.loaded.record.source))), 'BINDING_MISMATCH');
    const names = [item.loaded.record.newContract.fullName];
    for (const action of actions) {
      // eslint-disable-next-line no-await-in-loop -- Fresh authorizer, no implied grants.
      await management.authorizeManagement(management.principal, { action, names });
    }
  }
  check(keys.size === 0, 'UNRESOLVED');
  // Exactly one shared retained-export second pass, independent of record count.
  const iterator = operation.rows(first.decoded.binding.exportArtifactRef);
  let current = await iterator.next();
  let matched = false;
  let inspections = 0n;
  /** @type {ResourcePair[]} */
  let pairs = [];
  async function inspectPairs() {
    if (!pairs.length) {
      return;
    }
    signal?.throwIfAborted();
    requirePrincipal(management.principal);
    const observations = await management.resourceInspector.inspectPage(pairs, { signal });
    check(Array.isArray(observations) && observations.length === pairs.length, 'UNRESOLVED');
    observations.forEach((value, n) => {
      check(value.status === 'current_pair' && isId(value.evidenceRef)
          && value.organizationId === pairs[n].organizationId
          && value.brandId === pairs[n].brandId, 'UNRESOLVED');
    });
    pairs = [];
  }
  try {
    for (const item of records) {
      const name = item.loaded.record.newContract.fullName;
      // eslint-disable-next-line no-await-in-loop -- Restricted named GET only.
      const response = await management.request(
        `/feature-flags/flag/${encodeURIComponent(name)}`,
        { method: 'GET', signal },
      );
        // eslint-disable-next-line no-await-in-loop -- Bound owned response before the next record.
      const body = await readManagementBody(response, signal);
      if (response.status === 200) {
        const definitionResult = families.readDefinition.response.safeParse(body);
        check(definitionResult.success
            && !('status' in definitionResult.data)
            && definitionResult.data.name === name, 'INVALID_RESPONSE');
        if (!resume) {
          throw new MigrationError('ledger', 'UNRESOLVED', undefined);
        }
        // Explicit resume only: never return/adopt the current-name GET's IDs,
        // values or revisions. The original create-only POST must prove its receipt.
      } else {
        check(response.status === 404 && body?.error?.code === 'FLAG_NOT_FOUND', 'UNRESOLVED');
      }
      inspections += 1n;
      const rowKey = sourceKey(item.loaded.record.source);
      // eslint-disable-next-line no-await-in-loop -- One bounded immutable capture at a time.
      for await (const frame of readFrames(
        context.artifactStore,
        item.decoded.captureRef,
        context.limits.artifactBytes,
        signal,
      )) {
        if (frame.kind === 'target') {
          const value = decode(target, frame);
          if (matched && !current.done && current.value.sourceId !== value.sourceId) {
            // eslint-disable-next-line no-await-in-loop -- Once per source row.
            current = await iterator.next();
            matched = false;
          }
          check(!current.done, 'BINDING_MISMATCH');
          if (current.done) {
            throw new MigrationError('ledger', 'BINDING_MISMATCH', undefined);
          }
          const row = current.value;
          check(compareKeys(sourceKey(row), rowKey) === 0
              && row.sourceId === value.sourceId
              && row.sourceRecordDigest === value.sourceRecordDigest, 'BINDING_MISMATCH');
          // Canonical import safety still forbids brand stripping or owner remapping.
          check(row.organizationId.toLowerCase() === value.target.organizationId.toLowerCase()
              && (row.brandId?.toLowerCase() ?? null)
                === (value.target.brandId?.toLowerCase() ?? null), 'BINDING_MISMATCH');
          // In v1, exact pair + one destination flag means the same effectful slot.
          // Private frames may describe future fanout, but do not schedule it twice.
          check(!matched, 'UNRESOLVED');
          matched = true;
          pairs.push({ organizationId: row.organizationId, brandId: row.brandId });
          if (pairs.length >= item.decoded.pageRows) {
            // eslint-disable-next-line no-await-in-loop -- Existing <=pageRows resource batching.
            await inspectPairs();
          }
        } else if (frame.kind === 'comparison') {
          const value = decode(comparison, frame);
          // Current context/resource checks only. Frozen old decisions are not evaluated here.
          // eslint-disable-next-line no-await-in-loop -- Resource check, not preview.
          await management.resolveContextResources(management.principal, value.context);
        }
      }
      if (matched) {
        // eslint-disable-next-line no-await-in-loop -- Finish the last attributed source group.
        current = await iterator.next();
        matched = false;
      }
      check(current.done || compareKeys(sourceKey(current.value), rowKey) > 0, 'UNRESOLVED');
    }
    await inspectPairs();
    check(current.done, 'UNRESOLVED'); // No unaccounted source rows or silent missing mappings.
  } finally {
    await iterator.return(undefined);
  }
  const intentRecords = records.map(({ loaded, decoded }) => ({
    recordId: loaded.record.recordId,
    captureRef: decoded.captureRef,
    scopeDigest: decoded.scopeDigest,
    sourceRecordDigest: decoded.definitionSourceRecordDigest,
    targets: decoded.counts.targets,
  })).sort((a, b) => Buffer.compare(Buffer.from(a.recordId), Buffer.from(b.recordId)));
  const document = {
    kind: 'prepared_intent',
    schemaVersion: '1',
    inputRef,
    inputDigest: first.decoded.inputDigest,
    binding: first.decoded.binding,
    pageRows: first.decoded.pageRows,
    records: intentRecords,
    preapply: {
      status: 'checked', behavioralVerification: 'deferred', inspections: inspections.toString(),
    },
  };
  const orderedRecords = [...records].sort((a, b) => Buffer.compare(
    Buffer.from(a.loaded.record.recordId),
    Buffer.from(b.loaded.record.recordId),
  ));
  return Object.freeze({
    document,
    async* definitions() {
      for (const item of orderedRecords) {
        const definitionReader = readFrames(
          context.artifactStore,
          item.decoded.captureRef,
          context.limits.artifactBytes,
          signal,
        );
        /** @type {ReturnType<typeof definition.parse>|undefined} */
        let value;
        try {
          // Full immutable capture was already validated. Read only the bounded
          // header/definition, then close BEFORE yielding to an HTTP caller.
          // eslint-disable-next-line no-await-in-loop -- One fully preflighted definition.
          for await (const frame of definitionReader) {
            if (frame.kind === 'definition') {
              value = decode(definition, frame);
              break;
            }
          }
        } finally {
          // eslint-disable-next-line no-await-in-loop -- Release the owned reader before POST.
          await definitionReader.return(undefined);
        }
        if (!value) {
          throw new MigrationError('ledger', 'VALIDATION_FAILED', undefined);
        }
        yield { ...value, recordId: item.loaded.record.recordId };
      }
    },
    async* targets() {
      for (const item of records) {
        // eslint-disable-next-line no-await-in-loop -- One bounded target stream per record.
        for await (const frame of readFrames(
          context.artifactStore,
          item.decoded.captureRef,
          context.limits.artifactBytes,
          signal,
        )) {
          if (frame.kind === 'target') {
            yield {
              ...decode(target, frame),
              recordId: item.loaded.record.recordId,
              name: item.loaded.record.newContract.fullName,
              type: decode(typeSchema, item.loaded.record.newContract.type),
            };
          }
        }
      }
    },
    async* comparisons() {
      for (const item of records) {
        // eslint-disable-next-line no-await-in-loop -- Bounded capture stream, no comparison array.
        for await (const frame of readFrames(
          context.artifactStore,
          item.decoded.captureRef,
          context.limits.artifactBytes,
          signal,
        )) {
          if (frame.kind === 'comparison') {
            yield {
              ...decode(comparison, frame),
              recordId: item.loaded.record.recordId,
              name: item.loaded.record.newContract.fullName,
              type: decode(typeSchema, item.loaded.record.newContract.type),
            };
          }
        }
      }
    },
  });
}

/** @param {string} inputRef @param {string[]} recordIds @param {PreparedContext} context
 * @param {DryRunManagement} management @param {{signal?:AbortSignal,resume?:boolean}} [options] */
export async function inspectPreparedImport(
  inputRef,
  recordIds,
  context,
  management,
  options = {},
) {
  return inspectPreparedPlan(inputRef, recordIds, context, management, {
    ...options, actions: PREAPPLY_ACTIONS,
  });
}
/** Read-only verification has its own grants; import permission is not implied/required.
 * @param {string} inputRef @param {string[]} recordIds @param {PreparedContext} context
 * @param {DryRunManagement} management @param {{signal?:AbortSignal}} [options] */
export async function inspectVerificationPlan(
  inputRef,
  recordIds,
  context,
  management,
  options = {},
) {
  /** @type {ReadonlyArray<PreapplyAction>} */
  const actions = ['management.inspect', 'management.preview'];
  return inspectPreparedPlan(inputRef, recordIds, context, management, {
    ...options, resume: true, actions,
  });
}
/** Retain the checked pre-apply intent; explicit resume belongs only to apply.
 * @param {string} inputRef @param {string[]} recordIds @param {PreparedContext} context
 * @param {DryRunManagement} management @param {{signal?:AbortSignal}} [options] */
export async function preapplyDryRun(inputRef, recordIds, context, management, { signal } = {}) {
  try {
    const inspected = await inspectPreparedImport(
      inputRef,
      recordIds,
      context,
      management,
      { signal },
    );
    return await retainPreparedIntent(context.artifactStore, inspected.document, {
      artifactBytes: context.limits.artifactBytes, signal,
    });
  } catch (error) {
    if (error instanceof AuthorizationError
      || (error instanceof MigrationError && error.stage !== 'artifact')) {
      return normalizeCommandResult({
        status: 'blocked',
        code: error instanceof AuthorizationError || error.code === 'UNRESOLVED'
          ? 'UNRESOLVED' : 'VALIDATION_FAILED',
        count: '0',
      });
    }
    throw error; // Preserve artifact UNKNOWN/integrity and abort, never manufacture readiness.
  }
}
