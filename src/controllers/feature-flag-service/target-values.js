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
  idSchema, nameSchema, versionSchema, typeSchema, scalarSchema,
  scalarMatches, slotSchema, families, parse,
} from '../../feature-flag-service/storage/contracts.js';
import { StorageError } from '../../feature-flag-service/storage/errors.js';
import { AuthorizationError } from '../../feature-flag-service/auth/errors.js';
import { requirePrincipal } from '../../feature-flag-service/auth/identity.js';
import { evaluateSnapshot } from '../../feature-flag-service/evaluation/reader.js';
/** @typedef {import('../../feature-flag-service/storage/contracts.js').Slot} Slot */
/** @import { SnapshotData, Request } from '../../feature-flag-service/storage/contracts.js' */
/** @typedef {Request<'writeChoice'>} ChoiceRequest */
/** @typedef {Request<'writeManaged'>} ManagedRequest */
/** @typedef {ChoiceRequest['target']} Target */
/** @typedef {ChoiceRequest['condition']} Condition */
/** Consumer-side view only; requirePrincipal still verifies the original sealed object.
 * @typedef {Readonly<{kind: 'human'|'technical_account', subjectId: string}>} Principal */
/** @typedef {{url: string, headers: Pick<Headers, 'get'|'has'>,
 * signal?: AbortSignal, body?: unknown}} RequestLike */
/** @typedef {{request: RequestLike, params: Record<string, string>, data?: unknown,
 * invocation?: {id?: string}, [key: string]: unknown}} TargetContext */
/** @typedef {typeof import('../../feature-flag-service/storage/postgrest-adapter.js')}
 * AdapterModule */
/** @typedef {Pick<ReturnType<AdapterModule['createPostgrestAdapter']>,
 * 'readDefinition'|'readPrefixes'|'readChoice'|
 * 'writeChoice'|'writeManaged'|'inspectScopes'>} Storage */
/** @typedef {import('../../feature-flag-service/storage/contracts.js').FlagType} FlagType */
/** @typedef {(principal: Principal, input: {action: string, names: string[]})
 * => Promise<unknown>} ManagementAuthorizer */
/** @typedef {{flagId: string, name: string,
 * type: import('../../feature-flag-service/storage/contracts.js').FlagType,
 * editVersion: string, writePolicyVersion: string, prefixId: string,
 * selfService?: {scope: 'organization'|'brand', requiredCapability?: string},
 * prefix?: PrefixPolicy}} ChoicePolicy */
/** @typedef {{actor: {kind: 'human'|'technical_account', subjectId: string},
 * target: Target, parent: {flagId: string, editVersion: string},
 * policyBasis?: ChoiceRequest['policyBasis'], operation: 'read'|'write',
 * permission?: {capability: string, mappingApprovalReference: string}}} ChoiceProof */
/** @typedef {(principal: Principal, input: {name: string, target: Target,
 * command?: ChoiceRequest['command'], operation?: 'read'|'write', managementReset?: boolean})
 * => Promise<ChoiceProof>} ChoiceAuthorizer */
/** @typedef {(options: {readPolicy: (input: {name: string, target: Target})
 * => Promise<ChoicePolicy|null>}) => ChoiceAuthorizer} ChoiceAuthorizerFactory */
/** @typedef {{storage: Storage, authenticate: (request: RequestLike, context: TargetContext)
 * => Promise<unknown>, authorizeManagement: ManagementAuthorizer,
 * createChoiceAuthorizer: ChoiceAuthorizerFactory,
 * resolveTargetResources: (principal: Principal, target: Target) => Promise<unknown>,
 * getDeadline?: (context: TargetContext) => number}} Dependencies */
/** @typedef {{timeoutMs?: number, requestBytes?: number, responseBytes?: number,
 * comparisons?: number, evaluate?: typeof evaluateSnapshot,
 * serialize?: (value: unknown) => string}} Options */
/** @typedef {{changed: boolean, choice: Slot}} ChoiceAck */
/** @typedef {{prefixId: string, policyVersion: string,
 * selfServiceDefaults: {
 * capabilityNamespace: 'llmo'|'aso', defaultCapability: string
 * }|null}} PrefixPolicy */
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
  FLAG_NOT_FOUND: 404,
  GROUP_NOT_FOUND: 404,
  PREFIX_NOT_FOUND: 404,
  NAME_RESERVED: 409,
  GROUP_IN_USE: 409,
  PARENT_CHANGED: 409,
  POLICY_CHANGED: 409,
  IMPORT_CONFLICT: 409,
  CONDITION_FAILED: 412,
  GENERATION_CHANGED: 412,
  PAYLOAD_TOO_LARGE: 413,
  WORK_BUDGET_EXCEEDED: 413,
  VALUE_TYPE_MISMATCH: 422,
  INVALID_CONFIGURATION: 422,
  PRECONDITION_REQUIRED: 428,
  CONCURRENCY_LIMIT: 429,
  STORAGE_UNAVAILABLE: 503,
  AUTHORIZATION_UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 503,
  APPROVAL_REQUIRED: 503,
  URI_TOO_LONG: 414,
};
const NO_STORE = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const managedCommand = z.object({ value: scalarSchema }).strict();
const choiceCommand = z.union([
  z.object({ value: z.boolean() }).strict(),
  z.object({ reset: z.literal(true) }).strict(),
]);
const etag = z.string().max(512).regex(/^"ff1\.[A-Za-z0-9_-]+"$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const text = (/** @type {number} */ maximum) => z.string().refine((s) => [...s].length >= 1 && [...s].length <= maximum && !s.includes('\0'));
/** @param {unknown} error @returns {string} */
function codeFor(error) {
  return (error instanceof StorageError || error instanceof AuthorizationError)
        && typeof error.code === 'string' && Object.hasOwn(STATUS, error.code)
    ? error.code : 'STORAGE_UNAVAILABLE';
}
/** @param {string} code @returns {never} */
function fail(code) {
  throw new StorageError(code);
}
/** @param {unknown} value */
function uuid(value) {
  return parse(idSchema, value, 'INVALID_REQUEST').toLowerCase();
}
/** @param {unknown} value @returns {Slot} */
function customerSlot(value) {
  const slot = parse(slotSchema, value);
  if (slot.state === 'set' && slot.type !== 'boolean') {
    fail('STORAGE_UNAVAILABLE');
  }
  return slot;
}
/** @param {unknown} error @returns {ChoiceAck | undefined} */
function recoveredChoice(error) {
  if (!(error instanceof StorageError) || !('outcome' in error)
        || error.outcome !== 'committed' || !('savedChoice' in error)
        || !('savedChoiceChanged' in error) || typeof error.savedChoiceChanged !== 'boolean') {
    return undefined;
  }
  try {
    return { changed: error.savedChoiceChanged, choice: customerSlot(error.savedChoice) };
  } catch {
    return undefined;
  }
}
/** @param {RequestLike} request @param {boolean} reset @returns {Condition} */
function condition(request, reset) {
  const match = request.headers.get('If-Match');
  const create = request.headers.get('If-None-Match');
  if (match === null && create === null) {
    fail('PRECONDITION_REQUIRED');
  }
  if (match !== null && create !== null) {
    fail('INVALID_REQUEST');
  }
  if (create !== null) {
    if (reset || create !== '*') {
      fail('INVALID_REQUEST');
    }
    return { kind: 'create_only' };
  }
  return { kind: 'match', etag: parse(etag, match, 'INVALID_REQUEST') };
}
/** @param {RequestLike} request @param {string} flagId
 * @returns {ManagedRequest['migration']} */
function migration(request, flagId) {
  const names = ['X-FF-Parent-Revision', 'X-FF-Import-Id',
    'X-FF-Manifest-Digest', 'X-FF-Source-Record-Digest'];
  const values = names.map((name) => request.headers.get(name));
  if (values.every((v) => v === null)) {
    return undefined;
  }
  if (values.some((v) => v === null)) {
    fail('INVALID_REQUEST');
  }
  return {
    parent: {
      flagId, definitionEditVersion: parse(versionSchema, values[0], 'INVALID_REQUEST'),
    },
    importId: uuid(values[1]),
    manifestDigest: parse(digest, values[2], 'INVALID_REQUEST'),
    sourceRecordDigest: parse(digest, values[3], 'INVALID_REQUEST'),
  };
}
/** @param {URLSearchParams} query @param {string[]} allowed */
function queryFields(query, allowed) {
  for (const key of query.keys()) {
    if (!allowed.includes(key) || query.getAll(key).length !== 1) {
      fail('INVALID_REQUEST');
    }
  }
}
/** @param {Slot} a @param {Slot | undefined} b */
function sameSlot(a, b) {
  if (!b) {
    return false;
  }
  return a.state === b.state && a.version === b.version && a.etag === b.etag
        && a.changedAt === b.changedAt
        && (a.state === 'unset' || (b.state === 'set' && a.type === b.type && a.value === b.value));
}
/**
 * Unmounted trusted-runtime factory. No registration, new grant, flag-dependent
 * auth, ambient targeting, legacy provider or HTTP-to-self call is performed here.
 * @param {Dependencies} dependencies @param {Options} [options]
 */
export default function TargetValuesController(dependencies, options = {}) {
  const {
    timeoutMs = 5000,
    requestBytes = 262144,
    responseBytes = 1048576,
    comparisons = 25000,
    evaluate = evaluateSnapshot,
    serialize = JSON.stringify,
  } = options;
  for (const [value, maximum] of [[timeoutMs, 5000], [requestBytes, 262144],
    [responseBytes, 1048576], [comparisons, 25000]]) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
      fail('INVALID_REQUEST');
    }
  }
  /** @param {unknown} value @param {number} status @param {Record<string,string>} [headers] */
  function respond(value, status, headers = {}) {
    const body = serialize(value);
    if (typeof body !== 'string' || Buffer.byteLength(body) > responseBytes) {
      fail('PAYLOAD_TOO_LARGE');
    }
    return new Response(body, { status, headers: { ...NO_STORE, ...headers } });
  }
  /** @param {TargetContext} context
     * @param {'readChoice'|'writeChoice'|'setManaged'|'resetManaged'|'inspectScopes'} operation */
  async function run(context, operation) {
    const requestId = text(128).safeParse(context.invocation?.id).success
      ? /** @type {string} */ (context.invocation?.id) : randomUUID();
    const controller = new AbortController();
    const external = context.request?.signal;
    const abort = () => controller.abort();
    external?.addEventListener('abort', abort, { once: true });
    if (external?.aborted) {
      abort();
    }
    let suppliedDeadline;
    try {
      suppliedDeadline = dependencies.getDeadline?.(context);
    } catch {
      suppliedDeadline = NaN;
    }
    const deadline = Math.min(Date.now() + timeoutMs, suppliedDeadline ?? Infinity);
    const timer = setTimeout(abort, Number.isFinite(deadline)
      ? Math.max(0, deadline - Date.now()) : 0);
    let committed = false;
    let uncertain = false;
    /** @type {Principal | undefined} */
    let sealedPrincipal;
    const guard = () => {
      if (!Number.isFinite(deadline)) {
        fail('APPROVAL_REQUIRED');
      }
      if (controller.signal.aborted || Date.now() >= deadline) {
        fail('DEADLINE_EXCEEDED');
      }
      if (sealedPrincipal) {
        requirePrincipal(sealedPrincipal);
      }
    };
    const callOptions = { deadline, signal: controller.signal };
    /** Bound only pre-write authorization waits, not a mutation acknowledgement.
     * SDK work may continue after abort; existing guards prevent late flag I/O.
     * @template T @param {() => Promise<T>} work @returns {Promise<T>}
     */
    function waitForAuthorization(work) {
      guard();
      return new Promise((resolve, reject) => {
        const abortAuthorizationWait = () => {
          controller.signal.removeEventListener('abort', abortAuthorizationWait);
          reject(new StorageError('DEADLINE_EXCEEDED'));
        };
        controller.signal.addEventListener('abort', abortAuthorizationWait, { once: true });
        if (controller.signal.aborted) {
          abortAuthorizationWait();
          return;
        }
        Promise.resolve().then(() => {
          guard();
          return work();
        }).then((result) => {
          controller.signal.removeEventListener('abort', abortAuthorizationWait);
          resolve(result);
        }, (error) => {
          controller.signal.removeEventListener('abort', abortAuthorizationWait);
          reject(error);
        });
      });
    }
    try {
      guard();
      if (typeof dependencies.authenticate !== 'function') {
        fail('APPROVAL_REQUIRED');
      }
      const authenticated = await waitForAuthorization(
        () => dependencies.authenticate(context.request, context),
      );
      requirePrincipal(authenticated);
      if (!authenticated || typeof authenticated !== 'object'
                || !('kind' in authenticated)
                || (authenticated.kind !== 'human' && authenticated.kind !== 'technical_account')
                || !('subjectId' in authenticated) || typeof authenticated.subjectId !== 'string') {
        fail('UNAUTHENTICATED');
      }
      const principal = /** @type {Principal} */ (authenticated);
      sealedPrincipal = principal;
      guard(); // Existing resource/session SDK calls may not themselves support cancellation.
      const { storage } = dependencies;
      if (!storage) {
        fail('STORAGE_UNAVAILABLE');
      }
      const name = parse(nameSchema, context.params.name, 'INVALID_REQUEST');
      const query = new URL(context.request.url).searchParams;
      const inspect = operation === 'inspectScopes';
      queryFields(query, inspect ? ['organizationId', 'brandId', 'expectedType'] : []);
      /** @type {Target} */
      const target = {
        organizationId: uuid(inspect ? query.get('organizationId') : context.params.organizationId),
      };
      const brand = inspect ? query.get('brandId') : context.params.brandId;
      if (brand !== undefined && brand !== null) {
        target.brandId = uuid(brand);
      }
      const expectedType = inspect
        ? parse(typeSchema, query.get('expectedType'), 'INVALID_REQUEST') : undefined;
      const mutating = ['writeChoice', 'setManaged', 'resetManaged'].includes(operation);
      if (!mutating && context.request.body) {
        fail('INVALID_REQUEST');
      }
      const encoded = JSON.stringify(context.data);
      if (encoded !== undefined && Buffer.byteLength(encoded) > requestBytes) {
        fail('PAYLOAD_TOO_LARGE');
      }
      /** @type {ChoiceRequest['command'] | undefined} */
      let customerCommand;
      /** @type {ManagedRequest['command'] | undefined} */
      let operatorCommand;
      if (operation === 'writeChoice') {
        customerCommand = parse(choiceCommand, context.data, 'INVALID_REQUEST');
      }
      if (operation === 'setManaged') {
        operatorCommand = parse(managedCommand, context.data, 'INVALID_REQUEST');
      }
      if (operation === 'resetManaged') {
        if (context.request.body || (context.data && Object.keys(context.data).length)) {
          fail('INVALID_REQUEST');
        }
        operatorCommand = { reset: true };
      }
      const reset = operation === 'resetManaged'
                || (!!customerCommand && 'reset' in customerCommand);
      const writeCondition = mutating ? condition(context.request, reset) : undefined;
      const flagId = mutating ? uuid(context.request.headers.get('X-FF-Parent-Id')) : undefined;
      const reason = mutating
        ? parse(text(1024), context.request.headers.get('X-Change-Reason'), 'INVALID_REQUEST') : '';
      const imported = mutating
        ? migration(context.request, /** @type {string} */ (flagId)) : undefined;
      if (imported && (operation !== 'setManaged' || writeCondition?.kind !== 'create_only')) {
        fail('INVALID_REQUEST');
      }
      const actor = {
        kind: principal.kind, subjectId: principal.subjectId,
      };
      /** @param {boolean} managementReset */
      function choiceAuthorizer(managementReset) {
        /** @param {string} prefixId @param {string | undefined} cursor
                 * @param {Set<string>} seen @returns {Promise<PrefixPolicy>} */
        async function readBoundPrefix(prefixId, cursor, seen) {
          guard();
          const page = await storage.readPrefixes({
            contractVersion: '1', ...(cursor ? { page: { cursor } } : {}),
          }, callOptions);
          guard();
          if ('status' in page) {
            fail(page.code);
          }
          const found = page.items.find((p) => p.prefixId.toLowerCase() === prefixId);
          if (found) {
            return {
              prefixId: uuid(found.prefixId),
              policyVersion: found.policyVersion,
              selfServiceDefaults: found.selfServiceDefaults,
            };
          }
          if (!page.nextCursor || seen.has(page.nextCursor)) {
            fail('AUTHORIZATION_UNAVAILABLE');
          }
          seen.add(page.nextCursor);
          return readBoundPrefix(prefixId, page.nextCursor, seen);
        }
        if (typeof dependencies.createChoiceAuthorizer !== 'function') {
          fail('APPROVAL_REQUIRED');
        }
        const authorization = {
          readPolicy: async (/** @type {{name: string, target: Target}} */ input) => {
            try {
              guard();
              if (input.name !== name || input.target.organizationId !== target.organizationId
                                || input.target.brandId !== target.brandId
                                || Object.keys(input.target).some((key) => !['organizationId', 'brandId'].includes(key))) {
                fail('AUTHORIZATION_UNAVAILABLE');
              }
              const definition = await storage.readDefinition({ contractVersion: '1', name }, callOptions);
              guard();
              if ('status' in definition) {
                if (definition.code === 'FLAG_NOT_FOUND') {
                  return null;
                }
                fail(definition.code);
              }
              const policy = {
                flagId: uuid(definition.flagId),
                name: definition.name,
                type: definition.type,
                editVersion: definition.editVersion,
                writePolicyVersion: definition.writePolicyVersion,
                selfService: definition.selfService,
                prefixId: uuid(definition.prefixId),
                prefix: /** @type {PrefixPolicy | undefined} */ (undefined),
              };
              const scope = target.brandId ? 'brand' : 'organization';
              if (operation === 'writeChoice' && !managementReset && definition.type === 'boolean'
                                && definition.selfService?.scope === scope
                                && definition.selfService.requiredCapability === undefined) {
                policy.prefix = await readBoundPrefix(policy.prefixId, undefined, new Set());
              }
              return policy;
            } catch (error) {
              const code = codeFor(error);
              throw new AuthorizationError(code, STATUS[code]);
            }
          },
        };
        return dependencies.createChoiceAuthorizer(authorization);
      }
      if (operation === 'readChoice' || operation === 'writeChoice') {
        /** @param {boolean} initialManagementReset @param {boolean} retryPolicy
                 * @param {boolean} allowManagementReset @returns {Promise<Response>} */
        async function customerOperation(
          initialManagementReset,
          retryPolicy,
          allowManagementReset,
        ) {
          let managementReset = initialManagementReset;
          let proof;
          try {
            proof = await waitForAuthorization(() => choiceAuthorizer(managementReset)(principal, {
              name,
              target,
              command: customerCommand,
              operation: mutating ? 'write' : 'read',
              managementReset,
            }));
          } catch (error) {
            if (!allowManagementReset || operation !== 'writeChoice' || !customerCommand
                            || !('reset' in customerCommand) || !(error instanceof AuthorizationError)
                            || !['FORBIDDEN', 'POLICY_UNMAPPED'].includes(error.code)) {
              throw error;
            }
            guard();
            managementReset = true;
            proof = await waitForAuthorization(() => choiceAuthorizer(true)(principal, {
              name, target, command: customerCommand, managementReset: true,
            }));
          }
          guard();
          if (operation === 'readChoice') {
            const result = await storage.readChoice({ contractVersion: '1', name, target }, callOptions);
            guard();
            if ('status' in result) {
              fail(result.code);
            }
            return respond(customerSlot(result), 200);
          }
          if (proof.parent.flagId !== flagId) {
            fail('GENERATION_CHANGED');
          }
          /** @type {ChoiceAck | undefined} */
          let ack;
          try {
            guard();
            uncertain = true;
            const result = await storage.writeChoice({
              contractVersion: '1',
              actor,
              reason,
              requestId,
              name,
              flagId: /** @type {string} */ (flagId),
              target,
              command: /** @type {ChoiceRequest['command']} */ (customerCommand),
              condition: /** @type {Condition} */ (writeCondition),
              policyBasis: /** @type {ChoiceRequest['policyBasis']} */ (proof.policyBasis),
            }, callOptions);
            if (result.status === 'error') {
              uncertain = false;
              if (result.code === 'POLICY_CHANGED' && retryPolicy) {
                return customerOperation(managementReset, false, false);
              }
              fail(result.code);
            }
            if (!['ok', 'noop'].includes(result.status)) {
              fail('STORAGE_UNAVAILABLE');
            }
            ack = { changed: result.status === 'ok', choice: customerSlot(result.slot) };
            committed = true;
            uncertain = false;
            guard();
            let work = 0;
            const effective = evaluate({
              context: target, flags: [{ name, expectedType: 'boolean' }],
            }, { contractVersion: '1', flags: [result.evaluationSnapshot] }, () => {
              work += 1;
              if (work > comparisons) {
                fail('WORK_BUDGET_EXCEEDED');
              }
              guard();
            }).results[name];
            guard();
            if (effective.status !== 'ok' || effective.type !== 'boolean'
                            || typeof effective.value !== 'boolean' || effective.flagId !== flagId) {
              fail('STORAGE_UNAVAILABLE');
            }
            const snapshot = /** @type {SnapshotData} */ (result.evaluationSnapshot);
            if (snapshot.definition.selfService?.scope === (target.brandId ? 'brand' : 'organization')
                            && !sameSlot(ack.choice, snapshot.slots.selfService)) {
              fail('STORAGE_UNAVAILABLE');
            }
            return respond({ changed: ack.changed, choice: ack.choice, effective }, 200);
          } catch (error) {
            const saved = ack ?? recoveredChoice(error);
            if (!saved) {
              throw error;
            }
            committed = true;
            uncertain = false;
            return respond({
              changed: saved.changed,
              choice: saved.choice,
              effective: { status: 'error', code: 'EVALUATION_FAILED' },
            }, 200);
          }
        }
        return await customerOperation(false, true, true);
      }
      if (typeof dependencies.authorizeManagement !== 'function') {
        fail('APPROVAL_REQUIRED');
      }
      let action = 'managed.reset';
      if (inspect) {
        action = 'management.inspect';
      } else if (imported) {
        action = 'import.managed';
      } else if (operation === 'setManaged') {
        action = 'managed.set';
      }
      await waitForAuthorization(() => dependencies.authorizeManagement(principal, {
        action,
        names: [name],
      }));
      guard();
      if (typeof dependencies.resolveTargetResources !== 'function') {
        fail('APPROVAL_REQUIRED');
      }
      await waitForAuthorization(() => dependencies.resolveTargetResources(principal, target));
      guard();
      if (inspect) {
        const result = await storage.inspectScopes({
          contractVersion: '1',
          name,
          target,
          expectedType: /** @type {FlagType} */ (expectedType),
        }, callOptions);
        guard();
        if ('status' in result) {
          fail(result.code);
        }
        if (result.target.organizationId.toLowerCase() !== target.organizationId
                    || result.target.brandId?.toLowerCase() !== target.brandId) {
          fail('STORAGE_UNAVAILABLE');
        }
        return respond({ ...result, flagId: uuid(result.flagId), target }, 200);
      }
      if (operation === 'setManaged') {
        const definition = await storage.readDefinition({ contractVersion: '1', name }, callOptions);
        guard();
        if ('status' in definition) {
          fail(definition.code);
        }
        if (uuid(definition.flagId) !== flagId) {
          fail('GENERATION_CHANGED');
        }
        if (!operatorCommand || !('value' in operatorCommand)
                    || !scalarMatches(definition.type, operatorCommand.value)) {
          fail('VALUE_TYPE_MISMATCH');
        }
      }
      guard();
      uncertain = true;
      const raw = await storage.writeManaged({
        contractVersion: '1',
        actor,
        reason,
        requestId,
        name,
        flagId: /** @type {string} */ (flagId),
        target,
        command: /** @type {ManagedRequest['command']} */ (operatorCommand),
        condition: /** @type {Condition} */ (writeCondition),
        ...(imported ? { migration: imported } : {}),
      }, callOptions);
      const result = parse(families.writeManaged.response, raw);
      if (result.status === 'error') {
        uncertain = false;
        fail(result.code);
      }
      committed = true;
      uncertain = false;
      guard();
      if (imported) {
        const { receipt } = result;
        if (!receipt || receipt.importId !== imported.importId
                    || receipt.manifestDigest !== imported.manifestDigest
                    || receipt.sourceRecordDigest !== imported.sourceRecordDigest
                    || receipt.flagId !== flagId || receipt.resultEtag !== result.slot.etag
                    || receipt.parent?.flagId !== imported.parent.flagId
                    || receipt.parent.definitionEditVersion
                    !== imported.parent.definitionEditVersion) {
          fail('STORAGE_UNAVAILABLE');
        }
        return respond({
          changed: result.status === 'ok', slot: result.slot, receipt,
        }, result.status === 'resumed' ? 200 : 201, { 'X-FF-Receipt': receipt.receiptId });
      }
      if (result.status === 'resumed' || result.receipt) {
        fail('STORAGE_UNAVAILABLE');
      }
      return respond({ changed: result.status === 'ok', slot: result.slot }, operation === 'setManaged' && writeCondition?.kind === 'create_only' ? 201 : 200);
    } catch (error) {
      const knownCommit = committed || (error instanceof StorageError
                && 'outcome' in error && error.outcome === 'committed');
      const code = !knownCommit && (controller.signal.aborted || Date.now() >= deadline)
        ? 'DEADLINE_EXCEEDED' : codeFor(error);
      let message = code;
      if (uncertain) {
        message = 'Mutation outcome unknown; reconcile authorized state and ETag';
      }
      if (knownCommit) {
        message = 'Committed mutation response unavailable; reconcile authorized state';
      }
      try {
        return respond({ error: { code, message, requestId } }, STATUS[code]);
      } catch {
        // A broken serializer cannot make a committed write rolled back, nor
        // may its raw exception/private saved choice reach outer ordinary logs.
        return new Response('{"error":{"code":"STORAGE_UNAVAILABLE","message":"Response unavailable; reconcile authorized state","requestId":"unavailable"}}', { status: 503, headers: NO_STORE });
      }
    } finally {
      clearTimeout(timer);
      external?.removeEventListener('abort', abort);
    }
  }
  return Object.freeze({
    readChoice: (/** @type {TargetContext} */ context) => run(context, 'readChoice'),
    writeChoice: (/** @type {TargetContext} */ context) => run(context, 'writeChoice'),
    setManaged: (/** @type {TargetContext} */ context) => run(context, 'setManaged'),
    resetManaged: (/** @type {TargetContext} */ context) => run(context, 'resetManaged'),
    inspectScopes: (/** @type {TargetContext} */ context) => run(context, 'inspectScopes'),
  });
}
