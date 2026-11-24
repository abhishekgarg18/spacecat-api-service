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
import { families, text } from '../../src/feature-flag-service/storage/contracts.js';
import { AuthorizationError } from '../../src/feature-flag-service/auth/errors.js';
import { requirePrincipal } from '../../src/feature-flag-service/auth/identity.js';
import {
  hasKeys, MigrationError, sha256, stableJson,
} from './ledger.js';
import {
  createAckJournal, normalizeCommandResult, readImportIntent, readRootProgress,
  retainRootEntries, rootProgressEntry,
  snapshotReportReference,
} from './receipts.js';
import { inspectPreparedImport, readManagementBody } from './dry-run.js';

/** @typedef {import('./dry-run.js').PreparedContext} PreparedContext */
/** @typedef {import('./dry-run.js').DryRunManagement} DryRunManagement */
/** @typedef {import('./receipts.js').ArtifactRef} ArtifactRef */
/** @typedef {object} MutationOptions
 * @property {'GET'|'POST'|'PUT'} method
 * @property {Record<string,string>} [headers]
 * @property {string} [body]
 * @property {AbortSignal} [signal] */
/** @typedef {Omit<DryRunManagement,'request'> & {
 * request:(path:string, options:MutationOptions) => Promise<Response>}} ApplyManagement */
/** @typedef {object} ApplyOptions
 * @property {'apply'|'resume'} mode Explicit selection, never an automatic retry.
 * @property {string} reason
 * @property {number} journalBytes
 * @property {number} [batchRows]
 * @property {ArtifactRef} [rootCheckpointRef] Operator-held original root identity constraints.
 * @property {AbortSignal} [signal] */
/** @typedef {typeof families.createDefinition.request.shape.p_request} DefinitionRequestSchema */
/** @typedef {import('zod').infer<DefinitionRequestSchema['shape']['definition']>} Definition */
/** @typedef {Awaited<ReturnType<typeof inspectPreparedImport>>} Inspected */
/** @typedef {Awaited<ReturnType<typeof retainRootEntries>>} RootResult */
/** @typedef {Awaited<ReturnType<typeof createAckJournal>>} AckJournal */
/** @typedef {ReturnType<typeof rootProgressEntry>} RootEntry */

class MutationOutcome extends Error {
  /** @param {'unknown'|'refused'} kind */
  constructor(kind) {
    super('Mutation did not produce an accepted acknowledgement');
    this.kind = kind;
  }
}
/** @param {unknown} error @param {'unknown'|'refused'} kind */
function isOutcome(error, kind) {
  return error instanceof MutationOutcome && error.kind === kind;
}
/** @param {unknown} condition @param {string} [code] */
function check(condition, code = 'BINDING_MISMATCH') {
  if (!condition) {
    throw new MigrationError('ledger', code, undefined);
  }
}
/** @param {unknown} left @param {unknown} right */
function same(left, right) {
  return stableJson(left) === stableJson(right);
}

/** Canonical UUID spelling only, matching the existing configuration writer.
 * No values, conditions or business mappings are evaluated or defaulted.
 * @param {Definition} value */
export function canonicalDefinition(value) {
  return {
    name: value.name,
    type: value.type,
    disabled: value.disabled,
    defaultValue: value.defaultValue,
    disabledValue: value.disabledValue,
    rules: value.rules.map((rule) => ({
      ...rule,
      conditions: rule.conditions.map((condition) => {
        if (condition.op === 'inGroup') {
          return { ...condition, groupId: condition.groupId.toLowerCase() };
        }
        if (['organizationId', 'brandId', 'siteId'].includes(condition.attribute)) {
          return condition.op === 'eq'
            ? { ...condition, value: condition.value.toLowerCase() }
            : { ...condition, values: condition.values.map((v) => v.toLowerCase()) };
        }
        return condition;
      }),
    })),
    ...(value.selfService === undefined ? {} : { selfService: value.selfService }),
    ...(value.description === undefined ? {} : { description: value.description }),
    ...(value.owner === undefined ? {} : { owner: value.owner }),
  };
}

/** @typedef {Awaited<ReturnType<typeof readImportIntent>>['binding']} ImportBinding */
/** @typedef {{recordId:string,name:string,operationKey:string,sourceRecordDigest:string,
 * target:{organizationId:string,brandId?:string},
 * command:{value:
 * import('../../src/feature-flag-service/storage/contracts.js').Scalar}}} TargetPlan */
/** Same public request identity for apply and verification; no permission is conferred.
 * @param {TargetPlan} planned
 * @param {Pick<RootEntry,'flagId'|'definitionEditVersion'>} parent
 * @param {ImportBinding} binding @param {string} index */
export function managedOperation(planned, parent, binding, index) {
  const path = `/feature-flags/flag/${encodeURIComponent(planned.name)}`
    + `/assignments/organizations/${planned.target.organizationId.toLowerCase()}${
      planned.target.brandId ? `/brands/${planned.target.brandId.toLowerCase()}` : ''}`;
  const headers = {
    'If-None-Match': '*',
    'X-FF-Parent-Id': parent.flagId,
    'X-FF-Parent-Revision': parent.definitionEditVersion,
    'X-FF-Import-Id': binding.importId,
    'X-FF-Manifest-Digest': binding.manifestDigest,
    'X-FF-Source-Record-Digest': planned.sourceRecordDigest,
  };
  return {
    path,
    headers,
    operation: {
      index,
      recordId: planned.recordId,
      operationKey: planned.operationKey,
      requestDigest: sha256(stableJson({
        method: 'PUT', path, body: planned.command, headers,
      })),
      sourceRecordDigest: planned.sourceRecordDigest,
      target: planned.target,
    },
  };
}
/** @param {Definition} definition @param {ImportBinding} binding
 * @param {string} sourceRecordDigest */
export function definitionRequestDigest(definition, binding, sourceRecordDigest) {
  return sha256(stableJson({
    method: 'POST',
    path: '/feature-flags',
    condition: 'create_only',
    body: {
      definition,
      migration: {
        importId: binding.importId, manifestDigest: binding.manifestDigest, sourceRecordDigest,
      },
    },
  }));
}

/**
 * One actual HTTP invocation. Neither abort nor a lost response triggers replay.
 * Once a response arrives, consume its bounded ACK without racing/discarding it
 * merely because the external signal expired. The transport owns its read budget.
 * @param {ApplyManagement} management @param {string} path
 * @param {MutationOptions} request
 */
async function mutate(management, path, request) {
  request.signal?.throwIfAborted();
  check(typeof request.body === 'string'
    && Buffer.byteLength(request.body) <= 262144, 'BYTE_LIMIT');
  let response;
  let body;
  try {
    response = await management.request(path, request);
    body = await readManagementBody(response);
  } catch {
    throw new MutationOutcome('unknown');
  }
  // Only definite conditional conflicts are treated as non-commits. A 4xx
  // serialization/budget error can follow a commit, so do not blanket-trust 4xx.
  if ([409, 412].includes(response.status) && hasKeys(body, ['error'])
    && hasKeys(body.error, ['code', 'message', 'requestId'])
    && ['IMPORT_CONFLICT', 'CONDITION_FAILED', 'PARENT_CHANGED',
      'GENERATION_CHANGED', 'POLICY_CHANGED', 'NAME_RESERVED'].includes(body.error.code)) {
    throw new MutationOutcome('refused');
  }
  if (![200, 201].includes(response.status)) {
    throw new MutationOutcome('unknown');
  }
  return { response, body };
}

/** @param {unknown} ref @param {string} count */
function stopped(ref, count) {
  return normalizeCommandResult({
    status: 'unknown', code: 'OUTCOME_UNKNOWN', count, reportRef: ref,
  });
}
/** @param {unknown} error @param {unknown} ref @param {string} count */
function artifactUnknown(error, ref, count) {
  if (error instanceof MigrationError && error.stage === 'artifact'
    && error.code === 'ARTIFACT_UNKNOWN') {
    return normalizeCommandResult({
      status: 'unknown',
      code: 'ARTIFACT_UNKNOWN',
      count,
      reportRef: ref,
      recoveryRef: Object.getOwnPropertyDescriptor(error, 'recoveryRef')?.value,
    });
  }
  throw error; // Integrity is not UNKNOWN and does not gain recovery permission.
}

/**
 * Unused, explicitly injected foundation candidate; no standalone production
 * bootstrap or CLI activation. Apply completes mutations, NOT wave readiness.
 * Resume replays the original approved stream ONCE under server-owned permanent
 * receipt/generation guards, never by adopting a current-name GET or retry loop.
 * Earlier child journals need not be flattened/discovered: the operator-held
 * intent plus exact replay lets the existing API recognize its durable receipts.
 * @param {unknown} intentReference @param {PreparedContext} context
 * @param {ApplyManagement} management @param {ApplyOptions} options
 */
export async function applyPreparedIntent(intentReference, context, management, options) {
  requirePrincipal(management.principal);
  const intentRef = snapshotReportReference(intentReference);
  const settings = Object.freeze({
    ...options,
    ...(options.rootCheckpointRef
      ? { rootCheckpointRef: snapshotReportReference(options.rootCheckpointRef) } : {}),
  });
  check(['apply', 'resume'].includes(settings.mode), 'INVALID_INPUT');
  check(text(1024).safeParse(settings.reason).success, 'INVALID_INPUT');
  check(settings.mode === 'resume' || !settings.rootCheckpointRef, 'INVALID_INPUT');
  const reportOptions = { artifactBytes: context.limits.artifactBytes, signal: settings.signal };
  const intent = await readImportIntent(context.artifactStore, intentRef, reportOptions);
  check(intent.preapply?.status === 'checked'
    && intent.preapply.behavioralVerification === 'deferred', 'UNRESOLVED');
  const batchRows = settings.batchRows ?? intent.pageRows;
  check(Number.isInteger(batchRows) && batchRows > 0 && batchRows <= intent.pageRows
    && batchRows <= 500 && Number.isSafeInteger(settings.journalBytes)
    && settings.journalBytes > 0
    && BigInt(settings.journalBytes) <= BigInt(context.limits.artifactBytes), 'BYTE_LIMIT');
  /** @type {RootEntry[]} */
  const roots = [];
  /** @type {AckJournal|undefined} */
  let journal;
  /** @type {RootResult|undefined} */
  let rootResult;
  /** @type {Inspected} */
  let inspected;
  try {
    inspected = await inspectPreparedImport(
      intent.inputRef,
      intent.records.map((record) => record.recordId),
      context,
      management,
      { signal: settings.signal, resume: settings.mode === 'resume' },
    );
    // Same immutable input/captures/wave/run/plan, not a new baseline.
    check(same(intent, inspected.document));
    const saved = settings.rootCheckpointRef
      ? await readRootProgress(
        context.artifactStore,
        intentRef,
        settings.rootCheckpointRef,
        reportOptions,
      ) : undefined;
    for await (const planned of inspected.definitions()) {
      const body = {
        definition: planned.definition,
        migration: {
          importId: intent.binding.importId,
          manifestDigest: intent.binding.manifestDigest,
          sourceRecordDigest: planned.sourceRecordDigest,
        },
      };
      const requestDigest = definitionRequestDigest(
        planned.definition,
        intent.binding,
        planned.sourceRecordDigest,
      );
      const prior = saved?.roots.find((root) => root.recordId === planned.recordId);
      check(!prior || prior.requestDigest === requestDigest);
      let written;
      try {
        // eslint-disable-next-line no-await-in-loop -- Exactly one serial create-only root request.
        written = await mutate(management, '/feature-flags', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'If-None-Match': '*',
            'X-Change-Reason': settings.reason,
          },
          body: JSON.stringify(body),
          signal: settings.signal,
        });
        check(hasKeys(written.body, ['definition', 'receipt']), 'INVALID_RESPONSE');
        const parsed = families.createDefinition.response.safeParse({
          status: written.response.status === 201 ? 'ok' : 'resumed',
          record: written.body.definition,
          receipt: written.body.receipt,
        });
        if (!parsed.success || parsed.data.status === 'error' || !parsed.data.receipt) {
          throw new MutationOutcome('unknown');
        }
        const result = parsed.data;
        const { receipt } = result;
        if (!receipt || !same(
          canonicalDefinition(result.record),
          canonicalDefinition(planned.definition),
        )
          || receipt.flagId !== result.record.flagId || receipt.resultEtag !== result.record.etag
          || receipt.parent || receipt.importId !== intent.binding.importId
          || receipt.manifestDigest !== intent.binding.manifestDigest
          || receipt.sourceRecordDigest !== planned.sourceRecordDigest
          || written.response.headers.get('etag') !== result.record.etag
          || written.response.headers.get('X-FF-Receipt') !== receipt.receiptId
          || (prior && (prior.flagId !== result.record.flagId
            || prior.definitionEditVersion !== result.record.editVersion
            || prior.evaluationVersion !== result.record.evaluationVersion
            || prior.receiptId !== receipt.receiptId || prior.resultEtag !== receipt.resultEtag))) {
          throw new MutationOutcome('unknown');
        }
        roots.push(rootProgressEntry(intent, roots.length, {
          recordId: planned.recordId, requestDigest, result,
        }));
      } catch (error) {
        const unknown = isOutcome(error, 'unknown')
          || (!!written && !(isOutcome(error, 'refused')));
        if (!(isOutcome(error, 'unknown')) && !(isOutcome(error, 'refused'))) {
          // Response-shape failure after sending is ambiguous, not a non-commit.
          if (!written) {
            throw error;
          }
        }
        if (roots.length) {
          try {
            // eslint-disable-next-line no-await-in-loop -- Prefix never unlocks children.
            rootResult = await retainRootEntries(
              context.artifactStore,
              intentRef,
              roots,
              { ...reportOptions, partial: true },
            );
          } catch (persistenceError) {
            return artifactUnknown(persistenceError, intentRef, String(roots.length));
          }
        }
        if (unknown) {
          return stopped(rootResult?.reportRef ?? intentRef, String(roots.length));
        }
        return normalizeCommandResult(roots.length ? {
          status: 'partial',
          code: 'PARTIAL',
          count: String(roots.length),
          reportRef: rootResult?.reportRef,
        } : { status: 'blocked', code: 'UNRESOLVED', count: '0' });
      }
    }
    try {
      rootResult = await retainRootEntries(
        context.artifactStore,
        intentRef,
        roots,
        reportOptions,
      );
    } catch (error) {
      return artifactUnknown(error, intentRef, String(roots.length));
    }
    const checkpoint = await readRootProgress(
      context.artifactStore,
      intentRef,
      rootResult.reportRef,
      reportOptions,
    );
    journal = await createAckJournal(
      context.artifactStore,
      intentRef,
      rootResult.reportRef,
      { ...reportOptions, batchRows, journalBytes: settings.journalBytes },
    );
    let index = 0n;
    for await (const planned of inspected.targets()) {
      const parent = checkpoint.roots.find((root) => root.recordId === planned.recordId);
      check(parent, 'UNRESOLVED');
      if (!parent) {
        throw new MigrationError('ledger', 'UNRESOLVED', undefined);
      }
      index += 1n;
      const { path, headers: conditions, operation } = managedOperation(
        planned,
        parent,
        intent.binding,
        index.toString(),
      );
      const headers = {
        ...conditions, 'content-type': 'application/json', 'X-Change-Reason': settings.reason,
      };
      let received;
      try {
        // eslint-disable-next-line no-await-in-loop -- One operation, never retry.
        received = await mutate(management, path, {
          method: 'PUT', headers, body: JSON.stringify(planned.command), signal: settings.signal,
        });
        check(hasKeys(received.body, ['changed', 'slot', 'receipt']), 'INVALID_RESPONSE');
        const parsed = families.writeManaged.response.safeParse({
          status: received.response.status === 201 ? 'ok' : 'resumed',
          slot: received.body.slot,
          receipt: received.body.receipt,
        });
        if (!parsed.success || parsed.data.status === 'error' || !parsed.data.receipt
          || parsed.data.slot.state !== 'set') {
          throw new MutationOutcome('unknown');
        }
        const { receipt, slot } = parsed.data;
        if (slot.type !== planned.type || slot.value !== planned.command.value
          || receipt.flagId !== parent.flagId || receipt.parent?.flagId !== parent.flagId
          || receipt.parent.definitionEditVersion !== parent.definitionEditVersion
          || receipt.importId !== intent.binding.importId
          || receipt.manifestDigest !== intent.binding.manifestDigest
          || receipt.sourceRecordDigest !== planned.sourceRecordDigest
          || receipt.resultEtag !== slot.etag
          || received.body.changed !== (received.response.status === 201)
          || received.response.headers.get('X-FF-Receipt') !== receipt.receiptId) {
          throw new MutationOutcome('unknown');
        }
        // eslint-disable-next-line no-await-in-loop -- Backpressured bounded ACK journal.
        await journal.appendAck({ ...operation, result: parsed.data });
      } catch (error) {
        if (isOutcome(error, 'refused')) {
          return await journal.stopPartial();
        }
        if (isOutcome(error, 'unknown')
          || (received && !journal.snapshot().closed
            && error instanceof MigrationError && error.code === 'INVALID_RESPONSE')) {
          try {
            return await journal.stopUnknown(operation);
          } catch (markerFailure) {
            if (markerFailure instanceof MigrationError && markerFailure.stage === 'ledger'
              && markerFailure.code === 'BYTE_LIMIT') {
              const last = journal.snapshot();
              // Lack of marker capacity cannot turn an unknown SQL outcome into
              // a definite partial commit. Keep the last ACK ref and known count.
              return stopped(last.reportRef, last.knownCount);
            }
            throw markerFailure; // Existing outer path preserves artifact UNKNOWN/integrity.
          }
        }
        throw error;
      }
    }
    return await journal.finish(); // Mutation completion only; verification/readers remain held.
  } catch (error) {
    if (journal && error instanceof MigrationError && error.stage === 'artifact'
      && error.code === 'ARTIFACT_UNKNOWN') {
      return journal.failureResult();
    }
    if (journal && !journal.snapshot().closed) {
      await journal.abort();
    }
    if (error instanceof MigrationError && error.stage === 'artifact') {
      throw error;
    }
    const count = journal?.snapshot().knownCount ?? String(roots.length);
    if (count !== '0') {
      return normalizeCommandResult({
        status: 'partial',
        code: 'PARTIAL',
        count,
        reportRef: journal?.snapshot().reportRef ?? rootResult?.reportRef ?? intentRef,
      });
    }
    if (error instanceof MigrationError || error instanceof AuthorizationError) {
      return normalizeCommandResult({ status: 'blocked', code: 'UNRESOLVED', count: '0' });
    }
    throw error;
  }
}
