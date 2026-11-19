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
import { families, parse, snapshotResponseSchema } from '../storage/contracts.js';
import { StorageError, storageError } from '../storage/errors.js';
import { evaluateSnapshotFlag } from './evaluator.js';
/** @typedef {import('../storage/contracts.js').Request<'snapshot'>} SnapshotRequest */
/** @typedef {Pick<SnapshotRequest, 'context'|'flags'>} EvaluationInput */
/** @typedef {import('../storage/contracts.js').Selection} Selection */
/** @typedef {import('./evaluator.js').OkResult | import('./evaluator.js').ErrorResult} Result */
/** @typedef {import('../storage/postgrest-adapter.js').CallOptions} CallOptions */
/** @typedef {{snapshot: (body: SnapshotRequest, options?: CallOptions)
 * => Promise<import('../storage/contracts.js').SnapshotResponse>}} Storage */
/** @typedef {{timeoutMs?: number, concurrency?: number, requestBytes?: number,
 * comparisons?: number}} ReaderOptions */
/** @param {EvaluationInput} input */
function validateInput(input) {
  const { p_request: request } = parse(families.snapshot.request, {
    p_request: { contractVersion: '1', ...input },
  }, 'INVALID_REQUEST');
  const names = new Set(request.flags.map((f) => f.name));
  if (names.size !== request.flags.length) {
    throw new StorageError('DUPLICATE_FLAG_NAME');
  }
  for (const id of [request.context.organizationId, request.context.brandId,
    request.context.siteId]) {
    if (id !== undefined && id !== id.toLowerCase()) {
      throw new StorageError('INVALID_CONTEXT');
    }
  }
  return request;
}
/** Complete per-chunk coverage and deduplication are checked within ONE MVCC unit.
 * Different chunks may legitimately represent different committed snapshots.
 * @param {EvaluationInput} input @param {unknown} value @param {() => void} [compare]
 * @returns {{results: Record<string, Result>}}
 */
export function evaluateSnapshot(input, value, compare) {
  const request = validateInput(input);
  const snapshot = parse(snapshotResponseSchema, value);
  if (snapshot.flags.length !== request.flags.length) {
    throw new StorageError();
  }
  const byName = new Map(snapshot.flags.map((f) => [f.name, f]));
  if (byName.size !== request.flags.length) {
    throw new StorageError();
  }
  /** @type {Map<string, import('../storage/contracts.js').GroupObservation>} */
  const groups = new Map();
  for (const f of snapshot.flags) {
    if ('definition' in f) {
      for (const group of f.groups) {
        const key = group.groupId.toLowerCase();
        const prior = groups.get(key);
        if (prior && (prior.kind !== group.kind || prior.present !== group.present
                    || prior.membershipVersion !== group.membershipVersion
                       || prior.changedAt !== group.changedAt)) {
          throw new StorageError();
        }
        groups.set(key, group);
      }
    }
  }
  const results = Object.fromEntries(request.flags.map((selection) => {
    const flag = byName.get(selection.name);
    if (!flag) {
      throw new StorageError();
    }
    return [selection.name, evaluateSnapshotFlag(selection, request.context, flag, compare)];
  }));
  return { results };
}
/** Chunk only selection units: never discover definitions then fetch dependencies.
 * @param {SnapshotRequest} request @param {number} limit @returns {Selection[][]}
 */
function chunks(request, limit) {
  const overhead = Buffer.byteLength(JSON.stringify({ p_request: { ...request, flags: [] } }));
  /** @type {Selection[][]} */
  const result = [];
  /** @type {Selection[]} */
  let current = [];
  let bytes = overhead;
  for (const flag of request.flags) {
    const size = Buffer.byteLength(JSON.stringify(flag));
    if (size + overhead > limit) {
      throw new StorageError('PAYLOAD_TOO_LARGE');
    }
    if (bytes + size + (current.length ? 1 : 0) > limit) {
      result.push(current);
      current = [];
      bytes = overhead;
    }
    bytes += size + (current.length ? 1 : 0);
    current.push(flag);
  }
  if (current.length) {
    result.push(current);
  }
  return result;
}
/** Abortable private contention backoff; always release timer and listener.
 * @param {number} ms @param {AbortSignal} signal @returns {Promise<void>}
 */
function backoffWait(ms, signal) {
  return new Promise((resolve, reject) => {
    /** @type {ReturnType<typeof setTimeout>} */
    let timer;
    const abort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(new StorageError('DEADLINE_EXCEEDED'));
    };
    timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) {
      abort();
    }
  });
}
/** Caller supplies a freshly authorized normalized context, not a request/session.
 * Engineering limits are PRIVATE/provisional; the outer deadline always wins.
 * Actual SQL, stream, pool and concurrency measurements are a release gate.
 * @param {{storage: Storage}} dependencies @param {ReaderOptions} [options]
 */
export function createEvaluator({ storage }, options = {}) {
  const {
    timeoutMs = 5000, concurrency = 2, requestBytes = 262144, comparisons = 25000,
  } = options;
  for (const [value, maximum] of [[timeoutMs, 5000], [concurrency,
    2], [requestBytes, 262144], [comparisons, 25000]]) {
    if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
      throw new StorageError('INVALID_REQUEST');
    }
  }
  return Object.freeze({
    /** No implicit usage observation, provider selection, resource inference or auth bypass.
         * @param {EvaluationInput} input @param {CallOptions} [callOptions]
         * @returns {Promise<{results: Record<string, Result>}>}
         */
    async evaluate(input, callOptions = {}) {
      const request = validateInput(input);
      if (Buffer.byteLength(JSON.stringify({ p_request: request })) > 262144) {
        throw new StorageError('PAYLOAD_TOO_LARGE');
      }
      if (callOptions.deadline !== undefined && !Number.isFinite(callOptions.deadline)) {
        throw new StorageError('INVALID_REQUEST');
      }
      const deadline = Math.min(Date.now() + timeoutMs, callOptions.deadline ?? Infinity);
      const remaining = deadline - Date.now();
      if (remaining <= 0 || callOptions.signal?.aborted) {
        throw new StorageError('DEADLINE_EXCEEDED');
      }
      const controller = new AbortController();
      const signal = callOptions.signal ? AbortSignal.any([controller.signal,
        callOptions.signal]) : controller.signal;
      const pending = chunks(request, requestBytes);
      const timer = setTimeout(() => controller.abort(), remaining);
      /** @type {Record<string, Result>} */
      const results = Object.create(null);
      /** @type {StorageError | undefined} */
      let failure;
      let work = 0;
      let resultBytes = Buffer.byteLength('{"results":{}}');
      const checkDeadline = () => {
        if (signal.aborted || Date.now() >= deadline) {
          throw new StorageError('DEADLINE_EXCEEDED');
        }
      };
      const compare = () => {
        checkDeadline();
        work += 1;
        if (work > comparisons) {
          throw new StorageError('WORK_BUDGET_EXCEEDED');
        }
      };
      /** A retry keeps the original context/selection and remaining deadline.
       * @param {Selection[]} selected @param {number} [attempt]
       * @returns {Promise<import('../storage/contracts.js').SnapshotResponse>}
       */
      const read = async (selected, attempt = 0) => {
        checkDeadline();
        try {
          return await storage.snapshot({ ...request, flags: selected }, { signal, deadline });
        } catch (error) {
          const safe = storageError(error);
          if (!safe.retryable || attempt >= 2) {
            throw safe;
          }
          const backoff = [25, 75][attempt];
          if (Date.now() + backoff >= deadline) {
            throw new StorageError('DEADLINE_EXCEEDED');
          }
          await backoffWait(backoff, signal);
          return read(selected, attempt + 1);
        }
      };
      /** One asynchronous chain per worker provides bounded backpressure.
       * @returns {Promise<void>}
       */
      const worker = async () => {
        if (failure) {
          return undefined;
        }
        const selected = pending.shift();
        if (!selected) {
          return undefined;
        }
        let reading = true;
        try {
          const snapshot = await read(selected);
          reading = false;
          checkDeadline();
          const evaluated = evaluateSnapshot({
            context: request.context,
            flags: selected,
          }, snapshot, compare);
          for (const [name, result] of Object.entries(evaluated.results)) {
            resultBytes += Buffer.byteLength(JSON.stringify(name))
              + Buffer.byteLength(JSON.stringify(result)) + 2;
            if (resultBytes > 1048576) {
              throw new StorageError('PAYLOAD_TOO_LARGE');
            }
            results[name] = result;
          }
        } catch (error) {
          const safe = storageError(error);
          // Split only a failed storage read, never restart a JS request budget.
          if (!signal.aborted && reading && selected.length > 1
            && ['WORK_BUDGET_EXCEEDED', 'PAYLOAD_TOO_LARGE'].includes(safe.code)) {
            const middle = Math.ceil(selected.length / 2);
            pending.push(selected.slice(0, middle), selected.slice(middle));
          } else {
            failure ??= safe;
            controller.abort();
          }
        }
        return worker();
      };
      try {
        await Promise.all(Array.from({ length: concurrency }, () => worker()));
        if (failure) {
          throw failure;
        }
        checkDeadline();
        if (Object.keys(results).length !== request.flags.length) {
          throw new StorageError();
        }
        return { results };
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
