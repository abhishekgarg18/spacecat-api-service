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
import { Readable } from 'node:stream';
import { createWriterPostgrestClient } from '../../support/data-access.js';
import { families, parse, slotSchema } from './contracts.js';
import { mutationOutcomeError, StorageError, storageError } from './errors.js';
/** @typedef {import('./contracts.js').Family} Family */
/** @typedef {{signal?: AbortSignal, deadline?: number}} CallOptions */
/** @typedef {{env: {POSTGREST_URL: string, POSTGREST_API_KEY?: string,
 * AWS_ENV?: string}}} Runtime */
/** @typedef {{timeoutMs?: number, requestBytes?: number, responseBytes?: number,
 * diagnostic?: (code: string) => void}} AdapterOptions */
/** Bound the stream BEFORE the PostgREST client parses JSON. The existing
 * pooled fetch remains the transport; this private wrapper adds no HTTP/SQL pool.
 * @param {Response} response @param {number} limit
 */
async function boundedResponse(response, limit) {
  const length = response.headers.get('content-length');
  const { body } = response;
  if (!body) {
    return response;
  }
  // Do not wrap an unread Node body: destroying that iterator wrapper does not
  // close the original pooled response on a declared-length rejection.
  const stream = body instanceof Readable ? body
    : Readable.fromWeb(/** @type {import('node:stream/web').ReadableStream<Uint8Array>} */ (body));
  try {
    if (length && Number(length) > limit) {
      throw new StorageError('PAYLOAD_TOO_LARGE');
    }
    let bytes = 0;
    /** @type {Buffer[]} */
    const chunks = [];
    for await (const chunk of stream) {
      const buffer = Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > limit) {
        throw new StorageError('PAYLOAD_TOO_LARGE');
      }
      chunks.push(buffer);
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: Object.fromEntries(response.headers.entries()),
    });
  } finally {
    stream.destroy();
  }
}
/** Fixed-code callbacks cannot make a committed write appear failed.
 * @param {AdapterOptions['diagnostic']} diagnostic @param {string} code
 */
function diagnose(diagnostic, code) {
  try {
    diagnostic?.(code);
  } catch { /* telemetry is best effort */ }
}
/** Private trusted-runtime factory, not an ordinary evaluator/HTTP input.
 * URL qualification is delegated to the established writer factory. Even when
 * configured with the balanced hostname, ALL 24 families use data-svc.internal.
 * No exposed generic rpc/from/SQL/client escape hatch and no legacy storage.
 * @param {Runtime} runtime @param {AdapterOptions} [options]
 */
export function createPostgrestAdapter(runtime, options = {}) {
  const {
    timeoutMs = 5000, requestBytes = 262144, responseBytes = 1048576, diagnostic,
  } = options;
  for (const [value, maximum] of [[timeoutMs, 5000], [requestBytes,
    262144], [responseBytes, 1048576]]) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
      throw new StorageError('INVALID_REQUEST');
    }
  }
  /** @typedef {import('@adobe-aem-sites/spacecat-shared-data-access').DataAccess} DataAccess */
  /** @type {DataAccess['services']['postgrestClient']} */
  let client;
  try {
    client = createWriterPostgrestClient({ env: { ...runtime.env, POSTGREST_SCHEMA: 'public' } });
  } catch {
    diagnose(diagnostic, 'fflags.storage_client_failed');
    throw new StorageError();
  }
  /** @type {typeof globalThis.fetch | undefined} */
  const pooledFetch = client.fetch;
  if (!pooledFetch) {
    throw new StorageError();
  }
  /** @param {RequestInfo | URL} input @param {RequestInit} [init] */
  client.fetch = async (input, init) => boundedResponse(await pooledFetch(input, {
    ...init, redirect: 'error',
  }), responseBytes);
  /** @template {Family} K @param {K} key */
  function bind(key) {
    /** @param {import('./contracts.js').Request<K>} body
         * @param {CallOptions} [callOptions]
 * @returns {Promise<import('./contracts.js').Response<K>>}
         */
    return async (body, callOptions = {}) => {
      const family = families[key];
      const envelope = { p_request: body };
      let serialized;
      try {
        serialized = JSON.stringify(envelope);
      } catch {
        throw new StorageError('INVALID_REQUEST');
      }
      if (Buffer.byteLength(serialized, 'utf8') > requestBytes) {
        throw new StorageError('PAYLOAD_TOO_LARGE');
      }
      parse(family.request, envelope, 'INVALID_REQUEST');
      if (callOptions.deadline !== undefined && !Number.isFinite(callOptions.deadline)) {
        throw new StorageError('INVALID_REQUEST');
      }
      const remaining = Math.min(timeoutMs, (callOptions.deadline ?? Infinity) - Date.now());
      if (remaining <= 0 || callOptions.signal?.aborted) {
        throw new StorageError('DEADLINE_EXCEEDED');
      }
      const controller = new AbortController();
      const signal = callOptions.signal ? AbortSignal.any([controller.signal,
        callOptions.signal]) : controller.signal;
      const timer = setTimeout(() => controller.abort(), remaining);
      /** @type {'committed'|'unknown'} */
      let outcome = 'unknown';
      /** @type {import('./contracts.js').Slot | undefined} */
      let savedChoice;
      /** @type {boolean | undefined} */
      let savedChoiceChanged;
      try {
        const { data } = await client.schema('public').rpc(family.rpc, envelope)
          .retry(false).abortSignal(signal)
          .throwOnError();
        if (key === 'writeChoice' && data && typeof data === 'object'
          && ['ok', 'noop'].includes(data.status)) {
          const saved = slotSchema.safeParse(data.slot);
          if (saved.success && (saved.data.state === 'unset' || saved.data.type === 'boolean')) {
            savedChoice = saved.data;
            outcome = 'committed';
            savedChoiceChanged = data.status === 'ok';
          }
        }
        // A valid choice slot acknowledges the write even if snapshot validation
        // fails. Other mutations require the complete compatible acknowledgement.
        const result = parse(family.response, data);
        if (family.rpc.startsWith('wrpc_') && data
          && ['ok', 'noop', 'resumed'].includes(data.status)) {
          outcome = 'committed';
        }
        if (signal.aborted) {
          throw new StorageError('DEADLINE_EXCEEDED');
        }
        return result;
      } catch (error) {
        const safe = signal.aborted ? new StorageError('DEADLINE_EXCEEDED') : storageError(error);
        if (family.rpc.startsWith('wrpc_')) {
          throw mutationOutcomeError(safe.code, outcome, savedChoice, savedChoiceChanged);
        }
        throw safe;
      } finally {
        clearTimeout(timer);
      }
    };
  }
  const usage = bind('recordUsage');
  return Object.freeze({
    snapshot: bind('snapshot'),
    createDefinition: bind('createDefinition'),
    editDefinition: bind('editDefinition'),
    deleteDefinition: bind('deleteDefinition'),
    writeManaged: bind('writeManaged'),
    writeChoice: bind('writeChoice'),
    createGroup: bind('createGroup'),
    editGroup: bind('editGroup'),
    deleteGroup: bind('deleteGroup'),
    writeMember: bind('writeMember'),
    setActivePrefixes: bind('setActivePrefixes'),
    setPrefixPolicy: bind('setPrefixPolicy'),
    listDefinitions: bind('listDefinitions'),
    listAssignments: bind('listAssignments'),
    listGroups: bind('listGroups'),
    listMembers: bind('listMembers'),
    listHistory: bind('listHistory'),
    listPrefixImpact: bind('listPrefixImpact'),
    inspectScopes: bind('inspectScopes'),
    readPrefixes: bind('readPrefixes'),
    readChoice: bind('readChoice'),
    readDefinition: bind('readDefinition'),
    readGroup: bind('readGroup'),
    /** Explicit, separate observation: never invoked by evaluation or choice projection.
         * @param {import('./contracts.js').Request<'recordUsage'>} body
 * @param {CallOptions} [callOptions]
         */
    async recordUsage(body, callOptions) {
      try {
        await usage(body, callOptions);
        return { recorded: true };
      } catch {
        diagnose(diagnostic, 'fflags.usage_write_failed');
        return { recorded: false };
      }
    },
  });
}
