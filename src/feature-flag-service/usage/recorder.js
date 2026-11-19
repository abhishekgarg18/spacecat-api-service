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
import { idSchema } from '../storage/contracts.js';
/** @typedef {import('../storage/postgrest-adapter.js').CallOptions} CallOptions */
/** @typedef {typeof import('../storage/postgrest-adapter.js')} Adapter */
/** @typedef {typeof import('./metrics.js')} Metrics */
/** Explicit generation observations. No cross-request buffer/suppression/retry:
 * SQL owns server-millisecond timestamps, monotonic max and 60s coalescing.
 * @param {{storage: Pick<ReturnType<Adapter['createPostgrestAdapter']>, 'recordUsage'>,
 * metrics: Pick<ReturnType<Metrics['createUsageMetrics']>, 'observe'>}} dependencies
 */
export function createUsageRecorder({ storage, metrics }) {
  return Object.freeze({
    /** IDs must come from prepared current ok/verified unchanged results only.
     * @param {string[]} flagIds @param {CallOptions} options
     */
    async record(flagIds, options) {
      if (!flagIds.length) {
        return;
      }
      let recorded = false;
      const ids = [...new Set(flagIds.map((id) => id.toLowerCase()))].sort();
      const controller = new AbortController();
      const signal = options.signal ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
      const deadline = Math.min(Date.now() + 5000, options.deadline ?? Infinity);
      const remaining = deadline - Date.now();
      let rejectAbort = () => {};
      const aborted = new Promise((resolve, reject) => {
        rejectAbort = () => reject(new Error('usage-deadline'));
      });
      signal.addEventListener('abort', rejectAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), Math.max(0, remaining));
      try {
        if (!Number.isFinite(deadline) || remaining <= 0 || signal.aborted
          || ids.some((id) => !idSchema.safeParse(id).success)) {
          return;
        }
        // Request bytes, not a public flag-count limit. Serial calls stay below2.
        /** @type {string[][]} */
        const chunks = [];
        let chunk = [];
        let bytes = Buffer.byteLength('{"p_request":{"contractVersion":"1","flagIds":[]}}');
        for (const id of ids) {
          const size = Buffer.byteLength(JSON.stringify(id)) + (chunk.length ? 1 : 0);
          if (bytes + size > 262144) {
            chunks.push(chunk);
            chunk = [];
            bytes = Buffer.byteLength('{"p_request":{"contractVersion":"1","flagIds":[]}}');
          }
          chunk.push(id);
          bytes += size;
        }
        if (chunk.length) {
          chunks.push(chunk);
        }
        for (const selected of chunks) {
          if (signal.aborted || Date.now() >= deadline) {
            return;
          }
          // Adapter owns fixed diagnostic emission when configured. Compose ONE
          // diagnostic sink with this outcome observer to avoid double counting.
          // eslint-disable-next-line no-await-in-loop
          const result = await Promise.race([
            storage.recordUsage({ contractVersion: '1', flagIds: selected }, { signal, deadline }),
            aborted,
          ]);
          if (!result?.recorded || signal.aborted || Date.now() >= deadline) {
            return;
          }
        }
        recorded = true;
      } catch { /* separate best-effort transaction: never fail a decision */ } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', rejectAbort);
        try {
          metrics.observe({
            outcome: recorded ? 'recorded' : 'failed',
            attempted: ids.length,
            duplicates: flagIds.length - ids.length,
          });
        } catch { /* a faulty observer cannot fail a valid decision */ }
      }
    },
  });
}
