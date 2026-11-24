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
import { families } from '../../src/feature-flag-service/storage/contracts.js';
import { previewResultSchema } from '../../src/controllers/feature-flag-service/evaluation.js';
import { requirePrincipal } from '../../src/feature-flag-service/auth/identity.js';
import { AuthorizationError } from '../../src/feature-flag-service/auth/errors.js';
import { hasKeys, MigrationError, stableJson } from './ledger.js';
import {
  beginVerificationReport,
  normalizeCommandResult,
  readCompletedApplication,
  snapshotReportReference,
} from './receipts.js';
import { inspectVerificationPlan, readManagementBody } from './dry-run.js';
import {
  canonicalDefinition, definitionRequestDigest, managedOperation,
} from './apply.js';

/** @typedef {import('./dry-run.js').PreparedContext} PreparedContext */
/** @typedef {import('./apply.js').ApplyManagement} Management */
/** @typedef {Awaited<ReturnType<typeof inspectVerificationPlan>>} Plan */
/** @typedef {ReturnType<Plan['comparisons']> extends AsyncGenerator<infer T> ? T : never} Case */
/** @typedef {Awaited<ReturnType<typeof readCompletedApplication>>} Chain */
/** @param {unknown} condition @param {string} [code] */
function check(condition, code = 'VALIDATION_FAILED') {
  if (!condition) {
    throw new MigrationError('ledger', code, undefined);
  }
}
/** @param {unknown} left @param {unknown} right */
function same(left, right) {
  return stableJson(left) === stableJson(right);
}
/** @param {Management} management @param {string} path
 * @param {AbortSignal} [signal] */
async function get(management, path, signal) {
  const response = await management.request(path, { method: 'GET', signal });
  const body = await readManagementBody(response, signal);
  check(response.status === 200, 'SOURCE_UNAVAILABLE');
  return { response, body };
}
/** @param {Management} management @param {string} name @param {string} type
 * @param {{organizationId:string,brandId?:string}} target @param {AbortSignal} [signal] */
async function scopes(management, name, type, target, signal) {
  const query = new URLSearchParams({ organizationId: target.organizationId, expectedType: type });
  if (target.brandId) {
    query.set('brandId', target.brandId);
  }
  const value = await get(
    management,
    `/feature-flags/flag/${encodeURIComponent(name)}/scopes?${query}`,
    signal,
  );
  const parsed = families.inspectScopes.response.safeParse(value.body);
  if (!parsed.success || 'status' in parsed.data) {
    throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
  }
  check(same(parsed.data.target, target), 'BINDING_MISMATCH');
  return parsed.data;
}

/**
 * Verify only a complete bound mutation chain and approved frozen comparisons.
 * Current HTTP reads are separately authorized, not a fictional SQL snapshot.
 * No mutation, usage/evaluate, raw legacy lookup, automatic retry or reader switch.
 * @param {unknown} intentReference @param {unknown} applyReference
 * @param {PreparedContext} context @param {Management} management
 * @param {{signal?:AbortSignal}} [options]
 */
export async function verifyAppliedIntent(
  intentReference,
  applyReference,
  context,
  management,
  { signal } = {},
) {
  requirePrincipal(management.principal);
  const intentRef = snapshotReportReference(intentReference);
  const applyRef = snapshotReportReference(applyReference);
  const options = { artifactBytes: context.limits.artifactBytes, signal };
  const report = await beginVerificationReport(context.artifactStore, {
    kind: 'verification', schemaVersion: '1', intentRef, applyRef, scope: 'declared-cases',
  }, options);
  let completed = 0n;
  let failure;
  let reportFailure = false;
  /** @type {Chain|undefined} */
  let chain;
  /** @param {unknown} frame */
  async function emit(frame) {
    try {
      await report.write(frame);
    } catch (error) {
      reportFailure = true;
      throw error;
    }
  }
  try {
    chain = await readCompletedApplication(context.artifactStore, intentRef, applyRef, options);
    const plan = await inspectVerificationPlan(
      chain.intent.inputRef,
      chain.intent.records.map((r) => r.recordId),
      context,
      management,
      { signal },
    );
    check(same(plan.document, chain.intent), 'BINDING_MISMATCH');
    // Validate original roots, not value-only equality or a recreated same-name flag.
    for await (const planned of plan.definitions()) {
      const root = chain.roots.find((r) => r.recordId === planned.recordId);
      check(root, 'BINDING_MISMATCH');
      if (!root) {
        throw new MigrationError('ledger', 'BINDING_MISMATCH', undefined);
      }
      check(
        root.requestDigest === definitionRequestDigest(
          planned.definition,
          chain.intent.binding,
          planned.sourceRecordDigest,
        ),
        'BINDING_MISMATCH',
      );
      // eslint-disable-next-line no-await-in-loop -- One original generation read per bounded root.
      const current = await get(
        management,
        `/feature-flags/flag/${encodeURIComponent(planned.definition.name)}`,
        signal,
      );
      const parsed = families.readDefinition.response.safeParse(current.body);
      if (!parsed.success || 'status' in parsed.data) {
        throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
      }
      check(
        parsed.data.flagId === root.flagId
        && parsed.data.editVersion === root.definitionEditVersion
        && parsed.data.evaluationVersion === root.evaluationVersion
        && parsed.data.etag === root.resultEtag
        && current.response.headers.get('etag') === root.resultEtag
        && same(canonicalDefinition(parsed.data), canonicalDefinition(planned.definition)),
        'BINDING_MISMATCH',
      );
    }
    // Join the complete forward ACK pages to the approved operation stream.
    // Ref metadata is bounded; only one ACK segment is buffered, never all ACKs.
    const acknowledgements = chain.acknowledgements();
    try {
      let index = 0n;
      for await (const planned of plan.targets()) {
        index += 1n;
        // eslint-disable-next-line no-await-in-loop -- Bounded serial operation.
        const next = await acknowledgements.next();
        check(!next.done, 'COUNT_MISMATCH');
        if (next.done) {
          throw new MigrationError('ledger', 'COUNT_MISMATCH', undefined);
        }
        const root = chain.roots.find((r) => r.recordId === planned.recordId);
        if (!root) {
          throw new MigrationError('ledger', 'BINDING_MISMATCH', undefined);
        }
        const expected = managedOperation(planned, root, chain.intent.binding, index.toString());
        const ack = next.value;
        check(
          Object.entries(expected.operation).every(([key, value]) => same(
            value,
            Object.getOwnPropertyDescriptor(ack, key)?.value,
          )),
          'BINDING_MISMATCH',
        );
        // eslint-disable-next-line no-await-in-loop -- Current slot inspection, never evaluation.
        const current = await scopes(
          management,
          planned.name,
          planned.type,
          planned.target,
          signal,
        );
        const pair = planned.target.brandId ? current.brand : current.organization;
        check(pair && current.flagId === root.flagId, 'BINDING_MISMATCH');
        if (!pair || pair.managed.state !== 'set') {
          throw new MigrationError('ledger', 'BINDING_MISMATCH', undefined);
        }
        check(pair.managed.version === ack.slotVersion && pair.managed.etag === ack.resultEtag
          && pair.managed.type === planned.type && pair.managed.value === planned.command.value
          && pair.selfService.state === 'unset', 'BINDING_MISMATCH');
      }
      check((await acknowledgements.next()).done, 'COUNT_MISMATCH');
    } finally {
      await acknowledgements.return(undefined);
    }
    /** @type {Case[]} */
    let batch = [];
    async function flush() {
      if (!batch.length || !chain) {
        return;
      }
      const names = batch.map((item) => item.name);
      await management.authorizeManagement(management.principal, {
        action: 'management.preview', names,
      });
      const body = {
        context: batch[0].context,
        flags: batch.map((item) => ({ name: item.name, expectedType: item.type })),
      };
      check(Buffer.byteLength(JSON.stringify(body)) <= 262144, 'BYTE_LIMIT');
      const response = await management.request('/feature-flags/preview', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      });
      const received = await readManagementBody(response, signal);
      check(response.status === 200 && hasKeys(received, ['results'])
        && hasKeys(received.results, names), 'SOURCE_UNAVAILABLE');
      /** @type {Map<string,
   * {managedOrganization?:string,managedBrand?:string,selfService?:string}>} */
      const revisions = new Map();
      for (const item of batch) {
        if (item.context.organizationId) {
          // eslint-disable-next-line no-await-in-loop -- Bounded serial operation.
          const current = await scopes(management, item.name, item.type, {
            organizationId: item.context.organizationId,
            ...(item.context.brandId ? { brandId: item.context.brandId } : {}),
          }, signal);
          const root = chain.roots.find((r) => r.recordId === item.recordId);
          check(root && current.flagId === root.flagId
            && (!item.context.brandId || current.brand), 'BINDING_MISMATCH');
          let choice;
          if (current.activeSelfServiceScope === 'organization') {
            choice = current.organization.selfService;
          } else if (current.activeSelfServiceScope === 'brand') {
            choice = current.brand?.selfService;
          }
          check(!choice || choice.state === 'unset', 'BINDING_MISMATCH');
          revisions.set(item.name, {
            managedOrganization: current.organization.managed.version,
            ...(current.brand ? { managedBrand: current.brand.managed.version } : {}),
            ...(choice ? { selfService: choice.version } : {}),
          });
        } else {
          revisions.set(item.name, {});
        }
      }
      for (const item of batch) {
        const root = chain.roots.find((r) => r.recordId === item.recordId);
        const parsed = previewResultSchema.safeParse(received.results[item.name]);
        check(parsed.success && root, 'INVALID_RESPONSE');
        if (!parsed.success || !root) {
          throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
        }
        const actual = parsed.data;
        completed += 1n; // A typed error/mismatch is a completed diagnostic, never a passed result.
        let matches = false;
        if (actual.status === 'ok') {
          const slotVersions = revisions.get(item.name);
          if (!slotVersions) {
            throw new MigrationError('ledger', 'INVALID_RESPONSE', undefined);
          }
          const literal = {
            status: actual.status,
            type: actual.type,
            value: actual.value,
            disabled: actual.disabled,
            reason: actual.reason,
            ...(actual.governingScope ? { governingScope: actual.governingScope } : {}),
            ...(actual.ruleId ? { ruleId: actual.ruleId } : {}),
          };
          matches = actual.flagId === root.flagId
            && actual.evaluationRevision.definition === root.evaluationVersion
            && actual.evaluationRevision.managedOrganization === slotVersions.managedOrganization
            && actual.evaluationRevision.managedBrand === slotVersions.managedBrand
            && actual.evaluationRevision.selfService === slotVersions.selfService
            && same(literal, item.expectedNew);
        }
        // No old oracle: decode already validated the approved recordedOld and
        // literal differenceRef relation. Actual unavailable is not configured false.
        let outcome = 'pass';
        if (!matches) {
          outcome = actual.status === 'error' ? 'unavailable' : 'mismatch';
        }
        // eslint-disable-next-line no-await-in-loop -- Backpressured bounded comparison report.
        await emit({
          kind: 'comparison',
          comparisonId: item.comparisonId,
          recordId: item.recordId,
          context: item.context,
          recordedOld: item.recordedOld,
          expectedNew: item.expectedNew,
          differenceRef: item.differenceRef,
          actual,
          outcome,
        });
        if (!matches) {
          failure = actual.status === 'error' ? 'PREVIEW_UNAVAILABLE' : 'PARITY_MISMATCH';
          break;
        }
      }
      batch = [];
    }
    for await (const item of plan.comparisons()) {
      if (batch.length && (!same(batch[0].context, item.context)
        || batch.some((prior) => prior.name === item.name)
        || batch.length >= chain.intent.pageRows)) {
        // eslint-disable-next-line no-await-in-loop -- Complete one bounded preview batch.
        await flush();
        if (failure) {
          break;
        }
      }
      batch.push(item);
    }
    if (!failure) {
      await flush();
    }
    if (!completed && !failure) {
      failure = 'NO_COMPARISONS';
    }
  } catch (error) {
    if (reportFailure) {
      await report.abort();
      throw error;
    }
    if (error instanceof AuthorizationError) {
      failure = 'PERMISSION_DENIED';
    } else {
      failure = error instanceof MigrationError ? error.code : 'VERIFICATION_UNAVAILABLE';
    }
  }
  try {
    if (failure) {
      await emit({ kind: 'failure', code: failure });
    }
    await emit({
      kind: 'terminal',
      status: failure ? 'failed' : 'verified',
      completedComparisons: completed.toString(),
      readerActivation: 'held',
    });
    const reportRef = await report.complete();
    if (!failure) {
      return normalizeCommandResult({
        status: 'complete', code: 'COMPLETE', count: completed.toString(), reportRef,
      });
    }
    return normalizeCommandResult(completed > 0n ? {
      status: 'partial', code: 'PARTIAL', count: completed.toString(), reportRef,
    } : {
      status: 'blocked', code: 'VALIDATION_FAILED', count: '0', reportRef,
    });
  } catch (error) {
    await report.abort();
    if (error instanceof MigrationError && error.stage === 'artifact'
      && error.code === 'ARTIFACT_UNKNOWN') {
      return normalizeCommandResult({
        status: 'unknown',
        code: 'ARTIFACT_UNKNOWN',
        count: completed.toString(),
        recoveryRef: Object.getOwnPropertyDescriptor(error, 'recoveryRef')?.value,
        ...(chain ? { reportRef: chain.applyRef } : {}),
      });
    }
    throw error;
  }
}
