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
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  contextSchema, selectionSchema, idSchema, versionSchema, typeSchema, nameSchema,
  scalarSchema, scalarMatches, producedTimeSchema, parse, text,
} from '../../feature-flag-service/storage/contracts.js';
import { StorageError } from '../../feature-flag-service/storage/errors.js';
import { AuthorizationError } from '../../feature-flag-service/auth/errors.js';
import { requirePrincipal } from '../../feature-flag-service/auth/identity.js';

/** @typedef {import('../../feature-flag-service/storage/contracts.js').FlagContext} FlagContext */
/** @typedef {import('../../feature-flag-service/evaluation/revision.js').Revision} Revision */
/** @typedef {{request: Request, data?: unknown, invocation?: {id?: string},
 * [key: string]: unknown}} EvaluationContext */
/** @typedef {typeof import('../../feature-flag-service/auth/identity.js')} Identity */
/** @typedef {typeof import('../../feature-flag-service/evaluation/reader.js')} Reader */
/** @typedef {typeof import('../../feature-flag-service/usage/recorder.js')} Usage */
/** @typedef {{authenticate: ReturnType<Identity['createIdentityAdapter']>,
 * authorizeContext: (principal: unknown, input: unknown, selection: {names: string[]})
 * => Promise<{context: FlagContext}>,
 * authorizeManagement: (principal: unknown, selection: {action: string, names: string[]})
 * => Promise<unknown>,
 * normalizeContext: (input: unknown) => FlagContext,
 * resolveContextResources: (principal: unknown, target: FlagContext) => Promise<unknown>,
 * evaluator: ReturnType<Reader['createEvaluator']>,
 * usageRecorder: ReturnType<Usage['createUsageRecorder']>,
 * getDeadline?: (context: EvaluationContext) => number}} Dependencies */
/** @typedef {{timeoutMs?: number, requestBytes?: number, responseBytes?: number,
 * serialize?: (value: unknown) => string}} Options */
const NO_STORE = { 'content-type': 'application/json', 'cache-control': 'no-store' };
/** @type {Record<string, number>} */
const STATUS = {
  INVALID_REQUEST: 400,
  DUPLICATE_FLAG_NAME: 400,
  INVALID_CONTEXT: 400,
  INVALID_CAPABILITY: 400,
  UNSUPPORTED_SCOPE: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  POLICY_UNMAPPED: 403,
  RESOURCE_NOT_FOUND: 404,
  PAYLOAD_TOO_LARGE: 413,
  WORK_BUDGET_EXCEEDED: 413,
  CONCURRENCY_LIMIT: 429,
  STORAGE_UNAVAILABLE: 503,
  AUTHORIZATION_UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 503,
  APPROVAL_REQUIRED: 503,
};
const revisionSchema = z.object({
  definition: versionSchema,
  managedOrganization: versionSchema.optional(),
  managedBrand: versionSchema.optional(),
  selfService: versionSchema.optional(),
  groups: z.array(z.object({
    groupId: idSchema,
    membershipVersion: versionSchema,
  }).strict()).refine((groups) => new Set(groups.map((g) => g.groupId.toLowerCase()))
    .size === groups.length).optional(),
}).strict();
const knownResult = z.object({
  flagId: idSchema,
  type: typeSchema,
  evaluationRevision: revisionSchema,
}).strict();
const knownSchema = z.object({
  context: contextSchema, results: z.unknown(),
}).strict();
const envelope = z.object({
  context: z.unknown(), flags: z.array(selectionSchema).min(1), known: z.unknown().optional(),
}).strict();
const previewEnvelope = envelope.omit({ known: true });
const errorResult = z.object({
  status: z.literal('error'),
  code: z.enum(['FLAG_NOT_FOUND', 'TYPE_MISMATCH', 'INVALID_CONFIGURATION', 'GROUP_UNAVAILABLE']),
  expectedType: typeSchema.optional(),
  actualType: typeSchema.optional(),
}).strict().refine((r) => r.code !== 'TYPE_MISMATCH' || (r.expectedType && r.actualType));
const okResultShape = z.object({
  status: z.literal('ok'),
  flagId: idSchema,
  type: typeSchema,
  value: scalarSchema,
  disabled: z.boolean(),
  evaluationRevision: revisionSchema,
  reason: z.enum(['DISABLED', 'MANAGED_BRAND', 'MANAGED_ORGANIZATION', 'SELF_SERVICE', 'RULE', 'DEFAULT']),
  governingChangedAt: producedTimeSchema,
  governingScope: z.enum(['organization', 'brand']).optional(),
  ruleId: text(128).optional(),
}).strict();
/** @param {{type: import('../../feature-flag-service/storage/contracts.js').FlagType,
 * value: import('../../feature-flag-service/storage/contracts.js').Scalar,
 * disabled: boolean, reason: string, ruleId?: string, governingScope?: string}} r */
function validOkOutcome(r) {
  return scalarMatches(r.type, r.value)
    && r.disabled === (r.reason === 'DISABLED')
    && (r.reason !== 'RULE' || !!r.ruleId)
    && (!['MANAGED_BRAND', 'MANAGED_ORGANIZATION', 'SELF_SERVICE'].includes(r.reason) || !!r.governingScope);
}
const okResult = okResultShape.refine(validOkOutcome);
// Approved literal expectations have no prospective server ID/revision/timestamp.
export const preparedOutcomeSchema = z.union([
  okResultShape.omit({ flagId: true, evaluationRevision: true, governingChangedAt: true })
    .refine(validOkOutcome),
  errorResult,
]);
const resultSchema = z.union([okResult, errorResult]);
// Same complete runtime validator; preview cannot return an unchanged result.
export const previewResultSchema = resultSchema;
/** @param {string} code @returns {never} */
function fail(code) {
  throw new StorageError(code);
}
/** Shared parse() intentionally validates WITHOUT returning Zod clones/transforms.
 * Normalize approved UUID fields explicitly; preserve all slot presence/version
 * strings and the complete positive/negative membership vector.
 * @param {Revision} revision @returns {Revision}
 */
function canonicalRevision(revision) {
  return {
    ...revision,
    ...(revision.groups ? {
      groups: revision.groups.map((g) => ({
        groupId: g.groupId.toLowerCase(), membershipVersion: g.membershipVersion,
      })).sort((a, b) => {
        if (a.groupId === b.groupId) {
          return 0;
        }
        return a.groupId < b.groupId ? -1 : 1;
      }),
    } : {}),
  };
}
/** @param {unknown} a @param {unknown} b @returns {boolean} */
function sameObject(a, b) {
  // Flat explicit contexts and parsed revision objects only. Never stringify
  // unvalidated objects or compare a partial client-supplied subset.
  if (a === b) {
    return true;
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const left = Object.keys(a);
  return left.length === Object.keys(b).length && left.every((key) => (
    Object.hasOwn(b, key) && sameObject(Reflect.get(a, key), Reflect.get(b, key))
  ));
}
/** Detached request factory. Runtime bindings and all root routing stay with9647.
 * @param {Dependencies} dependencies @param {Options} [options]
 */
export default function EvaluationController(dependencies, options = {}) {
  const {
    timeoutMs = 5000, requestBytes = 262144, responseBytes = 1048576,
    serialize = JSON.stringify,
  } = options;
  for (const [value, max] of [
    [timeoutMs, 5000], [requestBytes, 262144], [responseBytes, 1048576],
  ]) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > max) {
      fail('INVALID_REQUEST');
    }
  }
  /** @param {EvaluationContext} context @param {boolean} preview */
  async function run(context, preview) {
    const requestId = typeof context.invocation?.id === 'string'
      && /^[A-Za-z0-9._:-]{1,128}$/.test(context.invocation.id) ? context.invocation.id : randomUUID();
    const controller = new AbortController();
    const external = context.request?.signal;
    const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal;
    let deadline = Date.now() + timeoutMs;
    let timer;
    /** @type {unknown} Original request-local sealed principal; never reload grants. */
    let principal;
    const guard = () => {
      if (principal !== undefined) {
        requirePrincipal(principal);
      }
      if (signal.aborted || Date.now() >= deadline) {
        fail('DEADLINE_EXCEEDED');
      }
    };
    /** Bound caller-visible waits even when existing SDK/resource ports cannot
     * cancel their transport. Late resolution/rejection is consumed by race;
     * never continue to known/value I/O after the request aborts.
     * @template T @param {() => Promise<T>} operation @returns {Promise<T>}
     */
    async function beforeDecision(operation) {
      guard();
      let abort = () => {};
      /** @type {Promise<never>} */
      const aborted = new Promise((_resolve, reject) => {
        abort = () => reject(new StorageError('DEADLINE_EXCEEDED'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) {
          abort();
        }
      });
      try {
        const pending = Promise.resolve().then(() => {
          guard();
          return operation();
        });
        return await Promise.race([pending, aborted]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    try {
      const supplied = dependencies.getDeadline?.(context);
      if (supplied !== undefined && !Number.isFinite(supplied)) {
        fail('APPROVAL_REQUIRED');
      }
      deadline = Math.min(deadline, supplied ?? Infinity);
      timer = setTimeout(() => controller.abort(), Math.max(0, deadline - Date.now()));
      guard();
      if (typeof dependencies.authenticate !== 'function') {
        fail('APPROVAL_REQUIRED');
      }
      principal = await beforeDecision(() => dependencies.authenticate(context.request, context));
      requirePrincipal(principal);
      guard();
      // 9647 must additionally bound raw request bytes BEFORE bodyData parses JSON.
      const encoded = JSON.stringify(context.data);
      if (encoded === undefined) {
        fail('INVALID_REQUEST');
      }
      if (Buffer.byteLength(encoded) > requestBytes) {
        fail('PAYLOAD_TOO_LARGE');
      }
      const input = parse(preview ? previewEnvelope : envelope, context.data, 'INVALID_REQUEST');
      const names = input.flags.map((f) => f.name);
      const selectedNames = new Set(names);
      if (selectedNames.size !== names.length) {
        fail('DUPLICATE_FLAG_NAME');
      }
      /** @type {FlagContext} */
      let target;
      if (preview) {
        if (typeof dependencies.authorizeManagement !== 'function') {
          fail('APPROVAL_REQUIRED');
        }
        await beforeDecision(() => dependencies.authorizeManagement(principal, {
          action: 'management.preview', names,
        }));
        guard();
        if (typeof dependencies.normalizeContext !== 'function'
          || typeof dependencies.resolveContextResources !== 'function') {
          fail('APPROVAL_REQUIRED');
        }
        target = dependencies.normalizeContext(input.context);
        await beforeDecision(() => dependencies.resolveContextResources(principal, target));
      } else {
        if (typeof dependencies.authorizeContext !== 'function') {
          fail('APPROVAL_REQUIRED');
        }
        const authorized = await beforeDecision(
          () => dependencies.authorizeContext(principal, input.context, { names }),
        );
        target = authorized.context;
      }
      guard();
      /** @type {{context: FlagContext,
       * results: Record<string, z.infer<typeof knownResult>>} | undefined} */
      let known;
      if ('known' in input) {
        const baseline = parse(knownSchema, input.known, 'INVALID_REQUEST');
        if (typeof dependencies.normalizeContext !== 'function') {
          fail('APPROVAL_REQUIRED');
        }
        if (!baseline.results || typeof baseline.results !== 'object'
          || Array.isArray(baseline.results)) {
          fail('INVALID_REQUEST');
        }
        // Zod's generic record parser deliberately drops __proto__. Full flag
        // names are data: parse entries independently into an own-property map.
        /** @type {Record<string, z.infer<typeof knownResult>>} */
        const validators = Object.create(null);
        for (const [name, value] of Object.entries(baseline.results)) {
          parse(nameSchema, name, 'INVALID_REQUEST');
          if (!selectedNames.has(name)) {
            fail('INVALID_REQUEST');
          }
          const validated = parse(knownResult, value, 'INVALID_REQUEST');
          validators[name] = {
            ...validated,
            flagId: validated.flagId.toLowerCase(),
            evaluationRevision: canonicalRevision(validated.evaluationRevision),
          };
        }
        known = { context: dependencies.normalizeContext(baseline.context), results: validators };
      }
      if (typeof dependencies.evaluator?.evaluate !== 'function'
        || (!preview && typeof dependencies.usageRecorder?.record !== 'function')) {
        fail('APPROVAL_REQUIRED');
      }
      const current = await beforeDecision(() => dependencies.evaluator.evaluate(
        { context: target, flags: input.flags },
        { signal, deadline },
      ));
      guard();
      if (!current || !current.results || Object.keys(current.results).length !== names.length
        || names.some((name) => !Object.hasOwn(current.results, name))) {
        fail('STORAGE_UNAVAILABLE');
      }
      const matches = known && sameObject(target, known.context);
      /** @type {Record<string, unknown>} */
      const results = Object.create(null);
      /** @type {string[]} */
      const ids = [];
      for (const selection of input.flags) {
        const result = parse(resultSchema, current.results[selection.name]);
        if (result.status === 'ok' && result.type !== selection.expectedType) {
          fail('STORAGE_UNAVAILABLE');
        }
        const prior = matches && known && Object.hasOwn(known.results, selection.name)
          ? known.results[selection.name] : undefined;
        results[selection.name] = result;
        if (result.status === 'ok') {
          ids.push(result.flagId);
          if (prior && result.flagId === prior.flagId && result.type === prior.type
            && sameObject(canonicalRevision(result.evaluationRevision), prior.evaluationRevision)) {
            results[selection.name] = {
              status: 'unchanged',
              flagId: result.flagId,
              type: result.type,
              evaluationRevision: result.evaluationRevision,
            };
          }
        }
      }
      const body = serialize({ results });
      if (typeof body !== 'string') {
        fail('STORAGE_UNAVAILABLE');
      }
      if (Buffer.byteLength(body) > responseBytes) {
        fail('PAYLOAD_TOO_LARGE');
      }
      guard();
      const response = new Response(body, { status: 200, headers: NO_STORE });
      // The decision is complete and prepared BEFORE its independent observation.
      // Usage failure/remaining-budget expiry cannot revoke this valid response.
      if (!preview && ids.length) {
        try {
          await dependencies.usageRecorder.record(ids, { signal, deadline });
        } catch { /* recorder/observer faults are not evaluation failures */ }
      }
      return response;
    } catch (error) {
      const code = (error instanceof StorageError || error instanceof AuthorizationError)
        && Object.hasOwn(STATUS, error.code) ? error.code : 'STORAGE_UNAVAILABLE';
      return new Response(
        JSON.stringify({ error: { code, message: 'Feature flag request failed', requestId } }),
        { status: STATUS[code], headers: NO_STORE },
      );
    } finally {
      clearTimeout(timer);
    }
  }
  return Object.freeze({
    /** @param {EvaluationContext} context */
    evaluate: (context) => run(context, false),
    /** @param {EvaluationContext} context */
    preview: (context) => run(context, true),
  });
}
