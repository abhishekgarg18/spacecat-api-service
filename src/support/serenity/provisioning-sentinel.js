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

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { ErrorWithStatusCode } from '../utils.js';
import { recordProvisioningRequestRefused } from './provisioning-metrics.js';

export const PROVISIONING_PAUSED_ENV = 'SERENITY_ASYNC_PROVISIONING_PAUSED';
export const PROVISIONING_PAUSED_CODE = 'semrushProvisioningPaused';
export const PROVISIONING_PAUSED_RETRY_AFTER_SECONDS = 300;

/**
 * Operator pause switch: when on, every async provisioning entry point answers 503 before any
 * write. It never falls back to the sync/skip path.
 *
 * @param {{ env?: Record<string, any> }} ctx
 * @returns {boolean}
 */
export function isProvisioningPaused(ctx) {
  const raw = String(ctx?.env?.[PROVISIONING_PAUSED_ENV] ?? '').trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

/**
 * @param {{ warn?: Function }} [log]
 * @param {string} [entryPoint] - which controller path was paused, for the operator's log search.
 * @returns {Response}
 */
export function provisioningPausedResponse(log, entryPoint) {
  log?.warn?.('provisioning paused: refusing an async provisioning request', { entryPoint });
  recordProvisioningRequestRefused('paused');
  return createResponse(
    {
      error: PROVISIONING_PAUSED_CODE,
      message: 'Sub-workspace provisioning is temporarily paused. Retry later.',
    },
    503,
    { 'Retry-After': String(PROVISIONING_PAUSED_RETRY_AFTER_SECONDS) },
  );
}

/**
 * Throwing form of the pause switch for synchronous paths that create a workspace inline. The
 * 503 carries the same stable code as {@link provisioningPausedResponse}.
 *
 * @param {Record<string, any>|undefined} env
 * @param {{ warn?: Function }} [log]
 * @param {string} [entryPoint]
 * @returns {void}
 */
export function assertProvisioningNotPaused(env, log, entryPoint) {
  if (!isProvisioningPaused({ env })) {
    return;
  }
  log?.warn?.('provisioning paused: refusing a synchronous workspace create', { entryPoint });
  recordProvisioningRequestRefused('paused');
  const error = new ErrorWithStatusCode(
    'Sub-workspace provisioning is temporarily paused. Retry later.',
    503,
  );
  /** @type {any} */ (error).code = PROVISIONING_PAUSED_CODE;
  throw error;
}

/**
 * Returned (never thrown, never an HTTP response) by an orchestration that reached a point where
 * the brand has no bound sub-workspace and the caller opted into `onUnresolvedWorkspace:
 * 'enqueue'`. The CONTROLLER starts the provisioning attempt, enqueues the worker and mints the
 * 202 — orchestration modules own no HTTP shape.
 *
 * @typedef {{
 *   needsProvisioning: true,
 *   title: string,
 *   chainedJobType: string|null,
 *   chainedPayload: Record<string, any>|null,
 *   repairWorkspaceId?: string,
 * }} ProvisioningSentinel
 *
 * `repairWorkspaceId` is set only when the brand's canonical pointer is a FAILED pointer that the
 * attempt asks the worker to repair (see `startAndEnqueueProvisioning`); the worker, not the
 * request, decides whether it may be abandoned.
 */

/**
 * @param {any} value
 * @returns {value is ProvisioningSentinel}
 */
export function isProvisioningSentinel(value) {
  return value?.needsProvisioning === true;
}

/**
 * Resolves what an orchestration does when it needs a workspace that is not yet bound:
 * returns the sentinel for 'enqueue', and fails closed for anything else (including the
 * default) so a caller that never opted in can never trigger a provisioning attempt implicitly.
 *
 * @param {'enqueue'|'fail'|undefined} onUnresolvedWorkspace
 * @param {{ title: string, chainedJobType: string|null,
 *   chainedPayload: Record<string, any>|null }} sentinel
 * @returns {ProvisioningSentinel}
 * @throws {ErrorWithStatusCode} 409 unless `onUnresolvedWorkspace === 'enqueue'`.
 */
export function resolveUnresolvedWorkspace(onUnresolvedWorkspace, sentinel) {
  if (onUnresolvedWorkspace !== 'enqueue') {
    throw new ErrorWithStatusCode(
      'The brand has no Semrush sub-workspace and this caller cannot start provisioning',
      409,
    );
  }
  return { needsProvisioning: true, ...sentinel };
}
