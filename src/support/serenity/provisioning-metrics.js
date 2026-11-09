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

/**
 * CloudWatch EMF counters for the async Semrush provisioning worker and pre-dispatch runner
 * (LLMO-8443, AC10; namespace `Mysticat/SerenityProvisioning`). Thin wrapper over
 * `../metrics-emf.js`; best-effort
 * and never throws. Dimensions are deliberately low-cardinality fixed vocabularies: never a
 * brand, organization, workspace or attempt id (those belong in log fields only).
 *
 * Metric catalog (all Count):
 * - `ProvisioningTerminalFailure` (Reason=workspace-terminal|admission-refused|pointer-refused|
 *   qualification-unavailable|pre-dispatch-reauth|unexpected-error) — an attempt failed or the
 *   outer catch attempted its guarded failure write; the counter does not prove that write won
 *   its CAS, except pre-dispatch-reauth, emitted only after a successful guarded write.
 * - `ProvisioningRequeueExhausted` — the attempt hit MAX_PROVISION_REQUEUE_DEPTH without settling.
 * - `ProvisioningCleanupFailed` (Phase) — emptying a sub-workspace failed and was swallowed.
 * - `ProvisioningGuardUnreadable` — a chained job failed terminally (`brand_state_unreadable`).
 * - `ProvisioningReplacement` — the operation's single replacement child was allocated.
 * - `ProvisioningCandidateHeld` — pre-vendor admission refused a later-hop candidate; no cleanup.
 * - `ProvisioningSuperseded` (Reason) — the worker stood down; Reason is the value returned in
 *   the job result.
 * - `ProvisioningRequestRefused` (Reason=paused|replay-not-ready|missing-audience-header|
 *   live-attempt|repair-conflict-pre-check|repair-conflict-post-mint) — a request-side refusal.
 *
 * Terminal-failure Reasons also include `requeue-exhausted`, `repair-pointer-changed` and the
 * stand-downs that fail an attempt still ours: `candidate-persist-lost-existing-pointer`,
 * `candidate-persist-lost-pre-poll`, `workspace-id-conflict`, `dead-pointer-not-cleared`,
 * `candidate-persist-lost-replacement`.
 */

import { emitMetric, resolveEnvironment } from '../metrics-emf.js';

const NAMESPACE = 'Mysticat/SerenityProvisioning';

/** @param {{ name: string, dimensions?: object }} metric */
function emit(metric) {
  emitMetric(metric, { environment: resolveEnvironment(process.env), namespace: NAMESPACE });
}

/** @param {string} reason */
export function recordProvisioningTerminalFailure(reason) {
  emit({ name: 'ProvisioningTerminalFailure', dimensions: { Reason: reason } });
}

export function recordProvisioningRequeueExhausted() {
  emit({ name: 'ProvisioningRequeueExhausted' });
}

/** @param {string} [phase] */
export function recordProvisioningCleanupFailed(phase) {
  emit({ name: 'ProvisioningCleanupFailed', dimensions: { Phase: phase ?? 'unspecified' } });
}

export function recordProvisioningGuardUnreadable() {
  emit({ name: 'ProvisioningGuardUnreadable' });
}

export function recordProvisioningReplacement() {
  emit({ name: 'ProvisioningReplacement' });
}

export function recordProvisioningCandidateHeld() {
  emit({ name: 'ProvisioningCandidateHeld' });
}

/** @param {string} reason */
export function recordProvisioningSuperseded(reason) {
  emit({ name: 'ProvisioningSuperseded', dimensions: { Reason: reason } });
}

/**
 * A provisioning REQUEST was refused before it started an attempt (request-side, so the 503s and
 * 409s are alarmable). Reason is one of: `paused`, `replay-not-ready`, `missing-audience-header`,
 * `live-attempt`, `repair-conflict-pre-check`, `repair-conflict-post-mint`.
 * @param {string} reason
 */
export function recordProvisioningRequestRefused(reason) {
  emit({ name: 'ProvisioningRequestRefused', dimensions: { Reason: reason } });
}
