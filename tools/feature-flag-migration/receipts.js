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
  contextSchema, families, idSchema, inputTimeSchema, targetSchema, versionSchema,
} from '../../src/feature-flag-service/storage/contracts.js';
import {
  frozenRecoveryRef, hasKeys, isDigest, isId, MigrationError, stableJson,
} from './ledger.js';
import { isDecimal } from './export.js';
import { readFrames } from './reconcile.js';

/** @typedef {{artifactId: string, contentDigest: string, cipherDigest: string}} ArtifactRef */
/** @typedef {{allocatedartifactId: string, expectedcontentDigest: string,
 * expectedbyteLength: string}} RecoveryRef */
/** @typedef {{status: 'complete'|'partial'|'unknown'|'blocked', code: string,
 * count: string, reportRef?: Readonly<ArtifactRef>,
 * recoveryRef?: Readonly<RecoveryRef>}} CommandResult */

/** @returns {never} */
function invalidResult() {
  throw new MigrationError('cli', 'INVALID_RESPONSE', undefined);
}

/** Shape validation only: an opaque reference does not confer storage authority.
 * @param {unknown} value
 * @returns {Readonly<ArtifactRef>}
 */
function reportReference(value) {
  if (!hasKeys(value, ['artifactId', 'contentDigest', 'cipherDigest'])) {
    invalidResult();
  }
  const ref = /** @type {Record<string, unknown>} */ (value);
  const { artifactId, contentDigest, cipherDigest } = ref;
  if (typeof artifactId !== 'string' || !isId(artifactId)
    || typeof contentDigest !== 'string' || !isDigest(contentDigest)
    || typeof cipherDigest !== 'string' || !isDigest(cipherDigest)) {
    invalidResult();
  }
  return Object.freeze({ artifactId, contentDigest, cipherDigest });
}
export { reportReference as snapshotReportReference };

/** Normalize only the explicitly selected new command-result mode.
 * Producers must obtain report references from acknowledged protected completion;
 * recovery references must be the existing client-derived UNKNOWN artifact pins.
 * No request, actor, target, value or upstream error is forwarded.
 * @param {unknown} value
 * @returns {Readonly<CommandResult>}
 */
export function normalizeCommandResult(value) {
  if (!hasKeys(value, ['status', 'code', 'count'], ['reportRef', 'recoveryRef'])) {
    invalidResult();
  }
  const result = /** @type {Record<string, unknown>} */ (value);
  const { status, code, count } = result;
  if ((status !== 'complete' && status !== 'partial'
    && status !== 'unknown' && status !== 'blocked')
    || typeof code !== 'string' || typeof count !== 'string' || !isDecimal(count)) {
    invalidResult();
  }
  const reportRef = Object.hasOwn(result, 'reportRef')
    ? reportReference(result.reportRef) : undefined;
  const recoveryRef = Object.hasOwn(result, 'recoveryRef')
    ? frozenRecoveryRef(result.recoveryRef) : undefined;
  if (Object.hasOwn(result, 'recoveryRef') && !recoveryRef) {
    invalidResult();
  }
  if (status === 'complete') {
    if (code !== 'COMPLETE' || !reportRef || recoveryRef) {
      invalidResult();
    }
  } else if (status === 'partial') {
    if (code !== 'PARTIAL' || count === '0' || !reportRef || recoveryRef) {
      invalidResult();
    }
  } else if (status === 'unknown') {
    if (!((code === 'OUTCOME_UNKNOWN' && reportRef && !recoveryRef)
      || (code === 'ARTIFACT_UNKNOWN' && recoveryRef))) {
      invalidResult();
    }
  } else if (count !== '0' || !['UNRESOLVED', 'VALIDATION_FAILED'].includes(code)) {
    invalidResult();
  }
  return Object.freeze({
    status,
    code,
    count,
    ...(reportRef ? { reportRef } : {}),
    ...(recoveryRef ? { recoveryRef } : {}),
  });
}

/** @typedef {Pick<ReturnType<import('./artifact-store.js').createArtifactStore>,
 * 'beginCreate'|'openVerified'>} ProgressStore */
/** @typedef {{artifactBytes: string, signal?: AbortSignal}} ReportOptions */
const refId = z.string().refine(isId);
const digest = z.string().refine(isDigest);
const decimal = z.string().refine(isDecimal);
const refSchema = z.object({
  artifactId: refId, contentDigest: digest, cipherDigest: digest,
}).strict();
const resultEtag = z.string().regex(/^"ff1\.[A-Za-z0-9_-]+"$/);
// Private copies use the API's canonical UUID spelling. Never transform raw
// source IDs/text/digests, opaque evidence refs, IMS IDs, names or user keys.
export const preparedApiUuidSchema = idSchema.transform((value) => value.toLowerCase());
export const preparedTargetSchema = targetSchema.transform((value) => ({
  ...value,
  organizationId: value.organizationId.toLowerCase(),
  ...(value.brandId === undefined ? {} : { brandId: value.brandId.toLowerCase() }),
}));
export const preparedContextSchema = contextSchema.transform((value) => {
  const { organizationId, brandId, siteId } = value;
  return {
    ...value,
    ...(organizationId === undefined ? {} : { organizationId: organizationId.toLowerCase() }),
    ...(brandId === undefined ? {} : { brandId: brandId.toLowerCase() }),
    ...(siteId === undefined ? {} : { siteId: siteId.toLowerCase() }),
  };
});
const intentSchema = z.object({
  kind: z.literal('prepared_intent'),
  schemaVersion: z.literal('1'),
  inputRef: refId,
  inputDigest: digest,
  binding: z.object({
    environment: z.string().min(1),
    sourceIdentityRef: refId,
    scopeDigest: digest,
    exportArtifactRef: refSchema,
    waveId: refId,
    epoch: decimal,
    manifestDigest: digest,
    datasetDigest: digest,
    importId: preparedApiUuidSchema,
  }).strict(),
  pageRows: z.number().int().min(1).max(500),
  preapply: z.object({
    status: z.literal('checked'),
    behavioralVerification: z.literal('deferred'),
    inspections: decimal,
  }).strict().optional(),
  records: z.array(z.object({
    recordId: refId,
    captureRef: refSchema,
    scopeDigest: digest,
    sourceRecordDigest: digest,
    targets: decimal,
  }).strict()).min(1).max(32),
}).strict();
const rootSchema = z.object({
  recordId: refId,
  requestDigest: digest,
  flagId: idSchema,
  definitionEditVersion: versionSchema,
  evaluationVersion: versionSchema,
  resultEtag,
  receiptId: idSchema,
  committedAt: inputTimeSchema,
}).strict();
const rootCheckpointSchema = z.object({
  kind: z.literal('root_checkpoint'),
  schemaVersion: z.literal('1'),
  intentRef: refSchema,
  knownCount: decimal,
  roots: z.array(rootSchema).min(1).max(32),
}).strict();
const operationSchema = z.object({
  index: decimal,
  recordId: refId,
  operationKey: refId,
  requestDigest: digest,
  sourceRecordDigest: digest,
  target: preparedTargetSchema,
}).strict();
/** @typedef {z.infer<typeof operationSchema>} JournalOperation */
const ackSchema = operationSchema.extend({ result: z.unknown() }).strict();
const MAX_COUNT = '9223372036854775807';

/** @param {unknown} condition @param {string} [code] @returns {void} */
function progressCheck(condition, code = 'INVALID_INPUT') {
  if (!condition) {
    throw new MigrationError('ledger', code, undefined);
  }
}
/** @template {z.ZodTypeAny} T @param {T} schema @param {unknown} value
 * @returns {z.infer<T>} */
function progressValue(schema, value) {
  const parsed = schema.safeParse(value);
  progressCheck(parsed.success, 'INVALID_RESPONSE');
  if (!parsed.success) {
    throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
  }
  return parsed.data;
}
/** @param {unknown} frame */
function progressFrame(frame) {
  const data = `${stableJson(frame)}\n`;
  progressCheck(Buffer.byteLength(data) <= 2097152, 'BYTE_LIMIT');
  return data;
}
/** @param {ReportOptions} options */
function reportBudget(options) {
  progressCheck(isDecimal(options.artifactBytes) && options.artifactBytes !== '0', 'BYTE_LIMIT');
  return BigInt(options.artifactBytes);
}
/** ArtifactStore already validates the full ACK; ordinary references retain only pins.
 * @param {ArtifactRef} receipt */
function acknowledgedReference(receipt) {
  return reportReference({
    artifactId: receipt.artifactId,
    contentDigest: receipt.contentDigest,
    cipherDigest: receipt.cipherDigest,
  });
}
/** @param {ProgressStore} store @param {unknown} document @param {ReportOptions} options */
async function retainReport(store, document, options) {
  const data = progressFrame(document);
  progressCheck(Buffer.byteLength(data) <= 1048576
    && BigInt(Buffer.byteLength(data)) <= reportBudget(options), 'BYTE_LIMIT');
  const pending = await store.beginCreate({ signal: options.signal });
  try {
    await pending.write(data);
    return acknowledgedReference(await pending.complete());
  } catch (error) {
    await pending.abort();
    throw error; // Preserve artifact UNKNOWN pins/integrity; never assert rollback.
  }
}
/** @template {z.ZodTypeAny} T @param {ProgressStore} store @param {unknown} ref
 * @param {T} schema @param {ReportOptions} options @returns {Promise<z.infer<T>>} */
async function readReport(store, ref, schema, options) {
  reportBudget(options);
  let value;
  let seen = false;
  for await (const frame of readFrames(
    store,
    reportReference(ref),
    options.artifactBytes,
    options.signal,
  )) {
    progressCheck(!seen, 'ARTIFACT_INTEGRITY');
    progressCheck(Buffer.byteLength(stableJson(frame)) <= 1048576, 'BYTE_LIMIT');
    value = frame;
    seen = true;
  }
  progressCheck(seen, 'ARTIFACT_INTEGRITY');
  return progressValue(schema, value);
}
/** @param {z.infer<typeof intentSchema>} intent */
function checkIntent(intent) {
  let previous = '';
  let targets = 0n;
  for (const record of intent.records) {
    progressCheck(record.recordId > previous
      && record.scopeDigest === intent.binding.scopeDigest, 'BINDING_MISMATCH');
    previous = record.recordId;
    targets += BigInt(record.targets);
  }
  progressCheck(isDecimal((targets + BigInt(intent.records.length)).toString()), 'COUNT_MISMATCH');
  return targets;
}

/**
 * Internal persistence only. An ACK locates prepared data; it does not certify
 * dry-run/wave readiness, resources, coverage, grants or live migration approval.
 * G2 count stays zero: no management ACK/resume or comparison completes here.
 * Planned root/target counts remain only in the protected intent metadata.
 * @param {ProgressStore} store @param {unknown} document @param {ReportOptions} options
 */
export async function retainPreparedIntent(store, document, options) {
  const intent = progressValue(intentSchema, document);
  checkIntent(intent);
  const reportRef = await retainReport(store, intent, options);
  return normalizeCommandResult({
    status: 'complete',
    code: 'COMPLETE',
    count: '0',
    reportRef,
  });
}

/** Read the existing protected operator-held intent, not a new API/receipt lookup.
 * @param {ProgressStore} store @param {unknown} reference @param {ReportOptions} options */
export async function readImportIntent(store, reference, options) {
  const intent = await readReport(store, reference, intentSchema, options);
  checkIntent(intent);
  return intent;
}

/** Prefix progress is useful after a stopped root phase, but cannot unlock children.
 * @param {ProgressStore} store @param {unknown} intentReference
 * @param {unknown} reference @param {ReportOptions} options */
export async function readRootProgress(store, intentReference, reference, options) {
  const intent = await readImportIntent(store, intentReference, options);
  const checkpoint = await readReport(store, reference, rootCheckpointSchema, options);
  progressCheck(
    stableJson(checkpoint.intentRef) === stableJson(reportReference(intentReference))
    && checkpoint.knownCount === String(checkpoint.roots.length)
    && checkpoint.roots.length <= intent.records.length
    && checkpoint.roots.every((root, n) => root.recordId === intent.records[n].recordId),
    'BINDING_MISMATCH',
  );
  return checkpoint;
}

/** Reuse the root ACK validator without retaining a full definition per root.
 * @param {Awaited<ReturnType<typeof readImportIntent>>} intent
 * @param {number} position @param {unknown} raw */
export function rootProgressEntry(intent, position, raw) {
  const ack = progressValue(z.object({
    recordId: refId, requestDigest: digest, result: z.unknown(),
  }).strict(), raw);
  const expected = intent.records[position];
  progressCheck(expected && ack.recordId === expected.recordId, 'BINDING_MISMATCH');
  const result = progressValue(families.createDefinition.response, ack.result);
  if (result.status === 'error' || !result.receipt) {
    throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
  }
  const { record, receipt } = result;
  progressCheck(!receipt.parent && receipt.flagId === record.flagId
    && receipt.resultEtag === record.etag && receipt.importId === intent.binding.importId
    && receipt.manifestDigest === intent.binding.manifestDigest
    && receipt.sourceRecordDigest === expected.sourceRecordDigest, 'BINDING_MISMATCH');
  return {
    recordId: ack.recordId,
    requestDigest: ack.requestDigest,
    flagId: record.flagId,
    definitionEditVersion: record.editVersion,
    evaluationVersion: record.evaluationVersion,
    resultEtag: receipt.resultEtag,
    receiptId: receipt.receiptId,
    committedAt: receipt.committedAt,
  };
}

/** Retain compact client progress only; this does not grant management authority.
 * Entries come from validated ACKs, never a current-name lookup or caller actor.
 * @param {ProgressStore} store @param {unknown} intentReference
 * @param {ReturnType<typeof rootProgressEntry>[]} entries
 * @param {ReportOptions & {partial?:boolean}} options */
export async function retainRootEntries(store, intentReference, entries, options) {
  const intentRef = reportReference(intentReference);
  const intent = await readImportIntent(store, intentRef, options);
  const roots = progressValue(z.array(rootSchema).min(1).max(32), entries);
  progressCheck(roots.every((root, n) => root.recordId === intent.records[n]?.recordId)
    && (options.partial ? roots.length <= intent.records.length
      : roots.length === intent.records.length), 'COUNT_MISMATCH');
  const reportRef = await retainReport(store, {
    kind: 'root_checkpoint',
    schemaVersion: '1',
    intentRef,
    knownCount: String(roots.length),
    roots,
  }, options);
  return normalizeCommandResult({
    status: 'partial', code: 'PARTIAL', count: String(roots.length), reportRef,
  });
}

/**
 * Seal all bounded root receipts BEFORE a caller may start children.
 * The iterator yields actual parsed API results, not raw storage credentials.
 * No management operation is performed by this primitive.
 * @param {ProgressStore} store @param {unknown} intentReference
 * @param {AsyncIterable<unknown>|Iterable<unknown>} acknowledgements
 * @param {ReportOptions & {partial?:boolean}} options
 */
export async function retainRootCheckpoint(store, intentReference, acknowledgements, options) {
  const intentRef = reportReference(intentReference);
  const intent = await readReport(store, intentRef, intentSchema, options);
  checkIntent(intent);
  const roots = [];
  for await (const raw of acknowledgements) {
    roots.push(rootProgressEntry(intent, roots.length, raw));
  }
  progressCheck(options.partial ? roots.length > 0 && roots.length <= intent.records.length
    : roots.length === intent.records.length, 'COUNT_MISMATCH');
  return retainRootEntries(store, intentRef, roots, options);
}

/**
 * One serial child-ACK journal. Open writes are NOT retained checkpoints.
 * Holds <=32 roots plus one frame/counters, never a target/ACK dataset array.
 * Caller must match each operation to the approved plan and await real SQL ACKs.
 * No automatic SQL retry, latest-object discovery or management client exists.
 * @param {ProgressStore} store @param {unknown} intentReference
 * @param {unknown} rootReference
 * @param {ReportOptions & {batchRows: number, journalBytes: number}} options
 */
export async function createAckJournal(store, intentReference, rootReference, options) {
  const settings = Object.freeze({ ...options });
  const intentRef = reportReference(intentReference);
  const rootCheckpointRef = reportReference(rootReference);
  const intent = await readReport(store, intentRef, intentSchema, settings);
  const totalTargets = checkIntent(intent);
  const checkpoint = await readReport(store, rootCheckpointRef, rootCheckpointSchema, settings);
  progressCheck(
    stableJson(checkpoint.intentRef) === stableJson(intentRef)
    && checkpoint.knownCount === String(intent.records.length)
    && checkpoint.roots.length === intent.records.length
    && checkpoint.roots.every((root, n) => root.recordId === intent.records[n].recordId),
    'BINDING_MISMATCH',
  );
  progressCheck(Number.isInteger(settings.batchRows) && settings.batchRows >= 1
    && settings.batchRows <= intent.pageRows && settings.batchRows <= 500
    && Number.isSafeInteger(settings.journalBytes) && settings.journalBytes > 0
    && BigInt(settings.journalBytes) <= reportBudget(settings), 'BYTE_LIMIT');
  let previousRef = rootCheckpointRef;
  let known = BigInt(checkpoint.knownCount);
  let durable = known;
  let index = 0n;
  let writtenKnown = known;
  let writtenIndex = index;
  let rows = 0;
  let bytes = 0;
  let busy = false;
  let closed = false;
  /** @type {unknown} */
  let failure;
  /** @type {Awaited<ReturnType<ProgressStore['beginCreate']>>|undefined} */
  let pending;
  const terminalReserve = Buffer.byteLength(progressFrame({
    kind: 'terminal', status: 'checkpoint', knownCount: MAX_COUNT, lastIndex: MAX_COUNT,
  }));
  const snapshot = () => Object.freeze({
    knownCount: known.toString(),
    durableCount: durable.toString(),
    lastIndex: index.toString(),
    reportRef: previousRef,
    closed,
  });
  /** @param {'checkpoint'|'complete'|'partial'|'unknown'} status */
  async function seal(status) {
    if (!pending) {
      if (status === 'checkpoint') {
        return;
      }
      const data = progressFrame({
        kind: 'ack_journal',
        schemaVersion: '1',
        intentRef,
        rootCheckpointRef,
        previousRef,
        beforeCount: durable.toString(),
      });
      progressCheck(Buffer.byteLength(data) + terminalReserve <= settings.journalBytes, 'BYTE_LIMIT');
      pending = await store.beginCreate({ signal: settings.signal });
      await pending.write(data);
    }
    await pending.write(progressFrame({
      kind: 'terminal',
      status,
      knownCount: writtenKnown.toString(),
      lastIndex: writtenIndex.toString(),
    }));
    previousRef = acknowledgedReference(await pending.complete());
    durable = writtenKnown;
    pending = undefined;
    rows = 0;
    bytes = 0;
  }
  /** @param {string} data */
  async function append(data) {
    const header = progressFrame({
      kind: 'ack_journal',
      schemaVersion: '1',
      intentRef,
      rootCheckpointRef,
      previousRef,
      beforeCount: MAX_COUNT,
    });
    progressCheck(Buffer.byteLength(header) + Buffer.byteLength(data) + terminalReserve
      <= settings.journalBytes, 'BYTE_LIMIT');
    if (pending && bytes + Buffer.byteLength(data) + terminalReserve > settings.journalBytes) {
      await seal('checkpoint');
    }
    if (!pending) {
      pending = await store.beginCreate({ signal: settings.signal });
      // Recompute previousRef after a size-triggered checkpoint.
      const actualHeader = progressFrame({
        kind: 'ack_journal',
        schemaVersion: '1',
        intentRef,
        rootCheckpointRef,
        previousRef,
        beforeCount: durable.toString(),
      });
      await pending.write(actualHeader);
      bytes = Buffer.byteLength(actualHeader);
    }
    await pending.write(data);
    writtenKnown = known;
    writtenIndex = index;
    bytes += Buffer.byteLength(data);
    rows += 1;
  }
  /** @template T @param {() => Promise<T>} action @returns {Promise<T>} */
  async function serial(action) {
    progressCheck(!closed && !busy, 'INVALID_INPUT');
    busy = true;
    try {
      return await action();
    } catch (error) {
      closed = true;
      failure = error;
      await pending?.abort();
      throw error;
    } finally {
      busy = false;
    }
  }
  /** @param {JournalOperation} operation */
  function checkOperation(operation) {
    progressCheck(
      BigInt(operation.index) === index + 1n && index < totalTargets,
      'BINDING_MISMATCH',
    );
    const root = checkpoint.roots.find((r) => r.recordId === operation.recordId);
    progressCheck(!!root, 'BINDING_MISMATCH');
    if (!root) {
      throw new MigrationError('ledger', 'BINDING_MISMATCH', undefined);
    }
    return root;
  }
  return Object.freeze({
    snapshot,
    async abort() {
      return serial(async () => {
        await pending?.abort();
        pending = undefined;
        closed = true;
        return snapshot(); // Known SQL ACKs survive; open journal bytes are not retained.
      });
    },
    /** @param {unknown} raw */
    async appendAck(raw) {
      return serial(async () => {
        const ack = progressValue(ackSchema, raw);
        const root = checkOperation(ack);
        const result = progressValue(families.writeManaged.response, ack.result);
        if (result.status === 'error' || result.status === 'noop' || !result.receipt
          || result.slot.state !== 'set') {
          throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
        }
        const { receipt, slot } = result;
        progressCheck(receipt.flagId === root.flagId
          && receipt.parent?.flagId === root.flagId
          && receipt.parent.definitionEditVersion === root.definitionEditVersion
          && receipt.importId === intent.binding.importId
          && receipt.manifestDigest === intent.binding.manifestDigest
          && receipt.sourceRecordDigest === ack.sourceRecordDigest
          && receipt.resultEtag === slot.etag, 'BINDING_MISMATCH');
        const data = progressFrame({
          kind: 'ack',
          index: ack.index,
          recordId: ack.recordId,
          operationKey: ack.operationKey,
          requestDigest: ack.requestDigest,
          sourceRecordDigest: ack.sourceRecordDigest,
          target: ack.target,
          parent: { flagId: root.flagId, definitionEditVersion: root.definitionEditVersion },
          receiptId: receipt.receiptId,
          committedAt: receipt.committedAt,
          resultEtag: receipt.resultEtag,
          slotVersion: slot.version,
        });
        // A validated SQL ACK is known even if the following artifact write fails.
        index += 1n;
        known += 1n;
        await append(data);
        if (rows >= settings.batchRows) {
          await seal('checkpoint');
        }
        return snapshot();
      });
    },
    async finish() {
      return serial(async () => {
        progressCheck(index === totalTargets, 'COUNT_MISMATCH');
        await seal('complete');
        closed = true;
        return normalizeCommandResult({
          status: 'complete', code: 'COMPLETE', count: known.toString(), reportRef: previousRef,
        });
      });
    },
    async stopPartial() {
      return serial(async () => {
        await seal('partial');
        closed = true;
        return normalizeCommandResult({
          status: 'partial', code: 'PARTIAL', count: known.toString(), reportRef: previousRef,
        });
      });
    },
    /** @param {unknown} raw Exact attempted operation, not a fictional receipt. */
    async stopUnknown(raw) {
      return serial(async () => {
        const operation = progressValue(operationSchema, raw);
        checkOperation(operation);
        await append(progressFrame({ kind: 'outcome_unknown', ...operation }));
        await seal('unknown');
        closed = true;
        return normalizeCommandResult({
          status: 'unknown',
          code: 'OUTCOME_UNKNOWN',
          count: known.toString(),
          reportRef: previousRef,
        });
      });
    },
    failureResult() {
      if (failure instanceof MigrationError && failure.stage === 'artifact'
        && failure.code === 'ARTIFACT_UNKNOWN') {
        return normalizeCommandResult({
          status: 'unknown',
          code: 'ARTIFACT_UNKNOWN',
          count: known.toString(),
          reportRef: previousRef,
          recoveryRef: Object.getOwnPropertyDescriptor(failure, 'recoveryRef')?.value,
        });
      }
      if (failure) {
        throw failure; // Integrity is not UNKNOWN; use the existing safe formatter.
      }
      throw new MigrationError('cli', 'INVALID_INPUT', undefined);
    },
  });
}

const journalHeader = z.object({
  kind: z.literal('ack_journal'),
  schemaVersion: z.literal('1'),
  intentRef: refSchema,
  rootCheckpointRef: refSchema,
  previousRef: refSchema,
  beforeCount: decimal,
}).strict();
const retainedAck = operationSchema.extend({
  kind: z.literal('ack'),
  parent: z.object({ flagId: idSchema, definitionEditVersion: versionSchema }).strict(),
  receiptId: idSchema,
  committedAt: inputTimeSchema,
  resultEtag,
  slotVersion: versionSchema,
}).strict();
const journalTerminal = z.object({
  kind: z.literal('terminal'),
  status: z.enum(['checkpoint', 'complete']),
  knownCount: decimal,
  lastIndex: decimal,
}).strict();

/** Fully consume/close one segment before a caller performs HTTP inspection.
 * The optional page is <=approved pageRows, never the entire ACK dataset.
 * @param {ProgressStore} store @param {ArtifactRef} ref
 * @param {Awaited<ReturnType<typeof readImportIntent>>} intent
 * @param {ArtifactRef} intentRef @param {ReportOptions} options
 * @param {boolean} collect */
async function readAckSegment(store, ref, intent, intentRef, options, collect) {
  /** @type {z.infer<typeof journalHeader>|undefined} */
  let header;
  /** @type {z.infer<typeof journalTerminal>|undefined} */
  let terminal;
  /** @type {z.infer<typeof retainedAck>[]} */
  const page = [];
  let count = 0n;
  for await (const frame of readFrames(store, ref, options.artifactBytes, options.signal)) {
    if (!header) {
      header = progressValue(journalHeader, frame);
      progressCheck(stableJson(header.intentRef) === stableJson(intentRef), 'BINDING_MISMATCH');
      progressCheck(BigInt(header.beforeCount) >= BigInt(intent.records.length), 'COUNT_MISMATCH');
    } else if (frame.kind === 'ack' && !terminal) {
      const ack = progressValue(retainedAck, frame);
      count += 1n;
      progressCheck(count <= BigInt(intent.pageRows)
        && BigInt(ack.index) === BigInt(header.beforeCount)
          - BigInt(intent.records.length) + count, 'COUNT_MISMATCH');
      if (collect) {
        page.push(ack);
      }
    } else {
      progressCheck(!terminal, 'VALIDATION_FAILED');
      terminal = progressValue(journalTerminal, frame); // UNKNOWN/partial/unsealed cannot qualify.
    }
  }
  if (!header || !terminal) {
    throw new MigrationError('ledger', 'VALIDATION_FAILED', undefined);
  }
  progressCheck(BigInt(terminal.knownCount) === BigInt(header.beforeCount) + count
    && BigInt(terminal.lastIndex) === BigInt(terminal.knownCount)
      - BigInt(intent.records.length), 'COUNT_MISMATCH');
  return {
    header, terminal, count, page,
  };
}

/**
 * Validate the entire backward chain first, then expose a forward bounded ACK
 * page stream. Only ref/range metadata is stacked (existing1MiB metadata budget);
 * no all-ACK array, latest-object discovery, spool or new range protocol.
 * @param {ProgressStore} store @param {unknown} intentReference
 * @param {unknown} applyReference @param {ReportOptions} options
 */
export async function readCompletedApplication(store, intentReference, applyReference, options) {
  const intentRef = reportReference(intentReference);
  const applyRef = reportReference(applyReference);
  const intent = await readImportIntent(store, intentRef, options);
  const targets = checkIntent(intent);
  /** @type {ArtifactRef[]} */
  const segments = [];
  const visited = new Set();
  let reference = applyRef;
  /** @type {ArtifactRef|undefined} */
  let rootRef;
  let expectedKnown = targets + BigInt(intent.records.length);
  let expectedIndex = targets;
  let metadataBytes = 0;
  while (true) {
    const key = stableJson(reference);
    progressCheck(!visited.has(key), 'VALIDATION_FAILED');
    metadataBytes += Buffer.byteLength(key) * 2 + 128;
    progressCheck(metadataBytes <= 1048576, 'BYTE_LIMIT');
    visited.add(key);
    // eslint-disable-next-line no-await-in-loop -- One immutable segment, no ACK accumulation.
    const segment = await readAckSegment(store, reference, intent, intentRef, options, false);
    progressCheck(segment.terminal.status === (segments.length ? 'checkpoint' : 'complete')
      && BigInt(segment.terminal.knownCount) === expectedKnown
      && BigInt(segment.terminal.lastIndex) === expectedIndex
      && (!segments.length || segment.count > 0n), 'VALIDATION_FAILED');
    if (!rootRef) {
      rootRef = reportReference(segment.header.rootCheckpointRef);
    }
    progressCheck(
      stableJson(rootRef) === stableJson(segment.header.rootCheckpointRef),
      'BINDING_MISMATCH',
    );
    segments.push(reference);
    expectedKnown = BigInt(segment.header.beforeCount);
    expectedIndex = expectedKnown - BigInt(intent.records.length);
    if (stableJson(segment.header.previousRef) === stableJson(rootRef)) {
      break;
    }
    reference = reportReference(segment.header.previousRef);
  }
  progressCheck(
    expectedKnown === BigInt(intent.records.length) && expectedIndex === 0n,
    'COUNT_MISMATCH',
  );
  const checkpoint = await readRootProgress(store, intentRef, rootRef, options);
  progressCheck(checkpoint.roots.length === intent.records.length, 'COUNT_MISMATCH');
  return Object.freeze({
    intent,
    intentRef,
    applyRef,
    rootRef,
    roots: checkpoint.roots,
    async* acknowledgements() {
      for (let n = segments.length - 1; n >= 0; n -= 1) {
        // eslint-disable-next-line no-await-in-loop -- One bounded page, closed before HTTP calls.
        const segment = await readAckSegment(store, segments[n], intent, intentRef, options, true);
        for (const ack of segment.page) {
          const root = checkpoint.roots.find((r) => r.recordId === ack.recordId);
          progressCheck(
            root && ack.parent.flagId === root.flagId
            && ack.parent.definitionEditVersion === root.definitionEditVersion,
            'BINDING_MISMATCH',
          );
          yield ack;
        }
      }
    },
  });
}

/** Existing protected store, one streamed verification report, not a new ledger.
 * @param {ProgressStore} store @param {unknown} header
 * @param {ReportOptions} options */
export async function beginVerificationReport(store, header, options) {
  const pending = await store.beginCreate({ signal: options.signal });
  let bytes = 0n;
  async function write(/** @type {unknown} */ frame) {
    const data = progressFrame(frame);
    bytes += BigInt(Buffer.byteLength(data));
    progressCheck(bytes <= reportBudget(options), 'BYTE_LIMIT');
    await pending.write(data);
  }
  try {
    await write(header);
  } catch (error) {
    await pending.abort();
    throw error;
  }
  return Object.freeze({
    write,
    async complete() { return acknowledgedReference(await pending.complete()); },
    abort: () => pending.abort(),
  });
}
