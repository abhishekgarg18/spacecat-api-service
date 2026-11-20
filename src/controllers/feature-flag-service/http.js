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
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requirePrincipal } from '../../feature-flag-service/auth/identity.js';
import { AuthorizationError } from '../../feature-flag-service/auth/errors.js';
import { StorageError } from '../../feature-flag-service/storage/errors.js';
import {
  families, parse, idSchema,
} from '../../feature-flag-service/storage/contracts.js';

/** @import {
 * Family, Request as RpcRequest, Response as RpcResponse
 * } from '../../feature-flag-service/storage/contracts.js' */
/** @import { TargetContext as Context, Principal } from './target-values.js' */
/** @typedef {typeof import('../../feature-flag-service/storage/postgrest-adapter.js')}
 * Adapter */
/** @typedef {ReturnType<Adapter['createPostgrestAdapter']>} Storage */
/** @typedef {{storage: Storage,
 * authenticate: (request: Context['request'], context: Context) => Promise<unknown>,
 * authorizeManagement: (principal: Principal,
 * input: {action: string, names: string[]}) => Promise<unknown>,
 * resolveTargetResources: (principal: Principal,
 * target: {organizationId: string, brandId?: string}) => Promise<unknown>,
 * getDeadline?: (context: Context) => number}} Dependencies */
/** @typedef {{timeoutMs?: number}} Options */
/** @template {Family} K @typedef {Exclude<RpcResponse<K>, {status: 'error'}>} Success */
/** @template {Family} K
 * @typedef {(input: RpcRequest<K>, options: {signal: AbortSignal, deadline: number})
 * => Promise<RpcResponse<K>>} Call */
/** @typedef {'readPrefixes'|'listDefinitions'|'listGroups'|'listMembers'|
 * 'listAssignments'|'listHistory'|'listPrefixImpact'} PageFamily */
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
  URI_TOO_LONG: 414,
  VALUE_TYPE_MISMATCH: 422,
  INVALID_CONFIGURATION: 422,
  PRECONDITION_REQUIRED: 428,
  CONCURRENCY_LIMIT: 429,
  STORAGE_UNAVAILABLE: 503,
  AUTHORIZATION_UNAVAILABLE: 503,
  DEADLINE_EXCEEDED: 503,
  APPROVAL_REQUIRED: 503,
};
const NO_STORE = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const etagSchema = z.string().max(512).regex(/^"ff1\.[A-Za-z0-9_-]+"$/);
export const text = (/** @type {number} */ max) => z.string()
  .refine((s) => [...s].length >= 1 && [...s].length <= max && !s.includes('\0'));
/** @param {string} code @returns {never} */
export function fail(code) {
  throw new StorageError(code);
}
/** @param {unknown} value */
export function uuid(value) {
  return parse(idSchema, value, 'INVALID_REQUEST').toLowerCase();
}
/** @param {unknown} value @param {number} [status] @param {Record<string,string>} [headers] */
export function respond(value, status = 200, headers = {}) {
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 1048576) {
    fail('PAYLOAD_TOO_LARGE');
  }
  return new Response(serialized, { status, headers: { ...NO_STORE, ...headers } });
}
/** @param {Context} context @param {'match'|'create'|'either'} mode */
export function condition(context, mode) {
  const match = context.request.headers.get('If-Match');
  const create = context.request.headers.get('If-None-Match');
  if (match === null && create === null) {
    fail('PRECONDITION_REQUIRED');
  }
  if (match !== null && create !== null) {
    fail('INVALID_REQUEST');
  }
  if (create !== null) {
    if (mode === 'match' || create !== '*') {
      fail('INVALID_REQUEST');
    }
    return { kind: /** @type {const} */ ('create_only') };
  }
  if (mode === 'create') {
    fail('INVALID_REQUEST');
  }
  return { kind: /** @type {const} */ ('match'), etag: parse(etagSchema, match, 'INVALID_REQUEST') };
}
/** @param {Context} context */
export function matchCondition(context) {
  const result = condition(context, 'match');
  if (result.kind !== 'match') {
    fail('INVALID_REQUEST');
  }
  return result;
}
/** @param {Context} context */
export function createCondition(context) {
  const result = condition(context, 'create');
  if (result.kind !== 'create_only') {
    fail('INVALID_REQUEST');
  }
  return result;
}
/** @param {Context} context @param {string[]} fields */
export function query(context, fields) {
  const url = new URL(context.request.url);
  if (Buffer.byteLength(`${url.pathname}${url.search}`) > 8192) {
    fail('URI_TOO_LONG');
  }
  /** @type {Record<string,string>} */
  const result = Object.create(null);
  for (const [key, value] of url.searchParams) {
    if (!fields.includes(key) || Object.hasOwn(result, key)) {
      fail('INVALID_REQUEST');
    }
    result[key] = value;
  }
  return result;
}
/** @template {z.ZodTypeAny} T @param {Context} context @param {T} schema */
export function body(context, schema) {
  const encoded = JSON.stringify(context.data);
  if (encoded !== undefined && Buffer.byteLength(encoded) > 262144) {
    fail('PAYLOAD_TOO_LARGE');
  }
  return parse(schema, context.data, 'INVALID_REQUEST');
}
/** @param {Context} context */
export function emptyBody(context) {
  if (context.request.body || (context.data !== undefined
    && (context.data === null || typeof context.data !== 'object'
      || Object.keys(context.data).length))) {
    fail('INVALID_REQUEST');
  }
}
/** @param {unknown} value @returns {unknown} */
function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, canonical(v)]));
  }
  return value;
}
/** @param {unknown} value */
const digest = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
/** Cursor binding is not an authorization grant or a frozen database snapshot.
 * @param {Principal} principal @param {string} operation
 * @param {Record<string,unknown>} filters @param {number} limit */
const pageBinding = (principal, operation, filters, limit) => digest({
  operation, principal, filters, limit,
});
/** @param {Principal} principal @param {string} operation
 * @param {Record<string,unknown>} filters @param {number} limit @param {string|null} cursor */
export function publicCursor(principal, operation, filters, limit, cursor) {
  if (cursor === null) {
    return null;
  }
  const result = `mc1.${Buffer.from(JSON.stringify({
    binding: pageBinding(principal, operation, filters, limit), cursor,
  })).toString('base64url')}`;
  if (result.length > 2048) {
    fail('PAYLOAD_TOO_LARGE');
  }
  return result;
}
/** @typedef {{context: Context, principal: Principal, guard: () => void,
 * wait: <T>(work: () => Promise<T>) => Promise<T>,
 * authorize: (action: string, names?: string[]) => Promise<void>,
 * audit: () => {contractVersion: '1',
 * actor: {kind: 'human'|'technical_account', subjectId: string},
 * reason: string, requestId: string},
 * call: <K extends Family>(key: K, input: RpcRequest<K>) => Promise<Success<K>>,
 * page: <K extends PageFamily>(key: K, filters: Record<string, unknown>,
 * values: Record<string,string>) => Promise<Success<K>>
 * }} Session */

/** Small request-local management boundary; no mounting, evaluator, cache or issuer.
 * @param {Dependencies} dependencies @param {Options} [options] */
export function createManagementHttp(dependencies, { timeoutMs = 5000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 5000) {
    fail('INVALID_REQUEST');
  }
  /** @param {string} operation @param {(session: Session) => Promise<Response>} work */
  function handler(operation, work) {
    /** @param {Context} context */
    return async (context) => {
      const requestId = text(128).safeParse(context.invocation?.id).success
        ? /** @type {string} */ (context.invocation?.id) : randomUUID();
      const controller = new AbortController();
      const external = context.request.signal;
      const abort = () => controller.abort();
      external?.addEventListener('abort', abort, { once: true });
      if (external?.aborted) {
        abort();
      }
      let deadline = Date.now() + timeoutMs;
      /** @type {Principal | undefined} */
      let principal;
      const guard = () => {
        if (!Number.isFinite(deadline)) {
          fail('APPROVAL_REQUIRED');
        }
        if (controller.signal.aborted || Date.now() >= deadline) {
          fail('DEADLINE_EXCEEDED');
        }
        if (principal) {
          requirePrincipal(principal);
        }
      };
      /** Bound pre-write waits only. A sent mutation must retain its ACK/error.
       * @template T @param {() => Promise<T>} task @returns {Promise<T>} */
      const wait = (task) => {
        guard();
        return new Promise((resolve, reject) => {
          const stopped = () => {
            controller.signal.removeEventListener('abort', stopped);
            reject(new StorageError('DEADLINE_EXCEEDED'));
          };
          controller.signal.addEventListener('abort', stopped, { once: true });
          if (controller.signal.aborted) {
            stopped();
            return;
          }
          Promise.resolve().then(() => {
            guard();
            return task();
          }).then((result) => {
            controller.signal.removeEventListener('abort', stopped);
            resolve(result);
          }, (error) => {
            controller.signal.removeEventListener('abort', stopped);
            reject(error);
          });
        });
      };
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      try {
        deadline = Math.min(deadline, dependencies.getDeadline?.(context) ?? Infinity);
        timer = setTimeout(abort, Number.isFinite(deadline)
          ? Math.max(0, deadline - Date.now()) : 0);
        if (typeof dependencies.authenticate !== 'function') {
          fail('APPROVAL_REQUIRED');
        }
        const authenticated = await wait(() => dependencies.authenticate(context.request, context));
        requirePrincipal(authenticated);
        principal = /** @type {Principal} */ (authenticated);
        const verified = principal;
        /** @template {Family} K @param {K} key @param {RpcRequest<K>} input */
        async function call(key, input) {
          guard();
          const family = families[key];
          parse(family.request, { p_request: input }, 'INVALID_REQUEST');
          if (Buffer.byteLength(JSON.stringify({ p_request: input })) > 262144) {
            fail('PAYLOAD_TOO_LARGE');
          }
          const method = /** @type {Call<K>} */ (dependencies.storage?.[key]);
          if (typeof method !== 'function') {
            fail('STORAGE_UNAVAILABLE');
          }
          const send = () => method(input, { deadline, signal: controller.signal });
          const mutation = family.rpc.startsWith('wrpc_');
          const result = parse(family.response, mutation ? await send() : await wait(send));
          if ('status' in result && result.status === 'error') {
            fail(result.code);
          }
          if (!mutation) {
            guard();
          }
          return /** @type {Success<K>} */ (result);
        }
        /** @param {string} action @param {string[]} [names] */
        async function authorize(action, names = ['*']) {
          if (typeof dependencies.authorizeManagement !== 'function') {
            fail('APPROVAL_REQUIRED');
          }
          await wait(() => dependencies.authorizeManagement(verified, { action, names }));
          guard();
        }
        /** @template {PageFamily} K @param {K} key
         * @param {Record<string,unknown>} filters @param {Record<string,string>} values */
        async function readPage(key, filters, values) {
          const limit = values.limit === undefined ? 50 : Number(values.limit);
          if ((values.limit !== undefined && !/^[1-9][0-9]*$/.test(values.limit))
            || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
            fail('INVALID_REQUEST');
          }
          const binding = pageBinding(verified, operation, filters, limit);
          let cursor;
          if (values.cursor !== undefined) {
            try {
              if (!values.cursor.startsWith('mc1.') || values.cursor.length > 2048) {
                fail('INVALID_REQUEST');
              }
              const raw = Buffer.from(values.cursor.slice(4), 'base64url');
              if (raw.toString('base64url') !== values.cursor.slice(4)) {
                fail('INVALID_REQUEST');
              }
              const decoded = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
              if (Object.keys(decoded).sort().join() !== 'binding,cursor'
                || decoded.binding !== binding) {
                fail('INVALID_REQUEST');
              }
              cursor = parse(text(2048), decoded.cursor, 'INVALID_REQUEST');
            } catch {
              fail('INVALID_REQUEST');
            }
          }
          const input = {
            contractVersion: '1',
            page: { limit, ...(cursor ? { cursor } : {}) },
            ...(key === 'readPrefixes' ? {} : { filters }),
          };
          const result = await call(key, /** @type {RpcRequest<K>} */ (input));
          const nextCursor = publicCursor(verified, operation, filters, limit, result.nextCursor);
          return { ...result, nextCursor };
        }
        return await work({
          context,
          principal: verified,
          guard,
          wait,
          authorize,
          call,
          page: readPage,
          audit: () => ({
            contractVersion: '1',
            actor: { kind: verified.kind, subjectId: verified.subjectId },
            reason: parse(text(1024), context.request.headers.get('X-Change-Reason'), 'INVALID_REQUEST'),
            requestId,
          }),
        });
      } catch (error) {
        const code = (error instanceof StorageError || error instanceof AuthorizationError)
          && Object.hasOwn(STATUS, error.code) ? error.code : 'STORAGE_UNAVAILABLE';
        return respond({ error: { code, message: 'Feature flag request failed', requestId } }, STATUS[code]);
      } finally {
        clearTimeout(timer);
        external?.removeEventListener('abort', abort);
      }
    };
  }
  return { handler };
}
