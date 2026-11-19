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
/** @typedef {{outcome:'recorded'|'failed', attempted:number, duplicates:number}} Observation */
/** Internal observations, NOT an HTTP DTO or a fleet completeness certificate.
 * Consumers: 9647 runtime observability, 9629 management, 9636 dashboard.
 * SQL acknowledgements cannot establish row-update/coalescing counts.
 * @param {{emit?: (event: Readonly<Record<string, unknown>>) => void}} [options]
 */
export function createUsageMetrics({ emit } = {}) {
  let attempts = 0;
  let successes = 0;
  /** @type {number|null} */
  let lastAttemptAt = null;
  /** @type {number|null} */
  let lastSuccessAt = null;
  /** @type {number|null} */
  let lastFailureAt = null;
  return Object.freeze({
    /** Nonthrowing fixed-label, payload-free sink. @param {Observation} observation */
    observe({ outcome, attempted, duplicates }) {
      const at = Date.now();
      attempts = Math.min(Number.MAX_SAFE_INTEGER, attempts + 1);
      lastAttemptAt = at;
      if (outcome === 'recorded') {
        successes = Math.min(Number.MAX_SAFE_INTEGER, successes + 1);
        lastSuccessAt = at;
      } else {
        lastFailureAt = at;
      }
      try {
        emit?.(Object.freeze({
          code: outcome === 'failed' ? 'fflags.usage_write_failed' : 'fflags.usage_recorded',
          operation: 'evaluate',
          outcome,
          at,
          attempted: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, attempted)),
          deduplicated: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, duplicates)),
          provenance: 'process-local-rpc-acknowledgement',
          confidence: lastFailureAt === null ? 'UNKNOWN' : 'DEGRADED',
        }));
      } catch { /* telemetry must not affect a valid decision */ }
    },
    snapshot() {
      return Object.freeze({
        attempts,
        successes,
        lastAttemptAt,
        lastSuccessAt,
        lastFailureAt,
        lagMs: lastSuccessAt === null ? null : Math.max(0, Date.now() - lastSuccessAt),
        confidence: lastFailureAt === null ? 'UNKNOWN' : 'DEGRADED',
        provenance: 'process-local-rpc-acknowledgement',
      });
    },
  });
}
