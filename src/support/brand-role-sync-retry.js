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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { SemrushRbacError } from '@adobe-aem-sites/spacecat-shared-semrush-rbac-client';
import { BrandRoleSyncError, isBrandRoleSyncTarget } from './brand-role-sync.js';
import { TRANSIENT_NETWORK_ERROR_CODES } from './serenity/errors.js';

/** Must match BRAND_ROLE_SYNC_EVENT_TYPE in spacecat-fulfillment-worker. */
export const BRAND_ROLE_SYNC_EVENT_TYPE = 'brand-role-sync';

const TRANSIENT_STATUSES = new Set([408, 429]);
// The shared IMS client reports the HTTP status only in this message. Token-endpoint
// failures append ` - <error>`.
const IMS_STATUS_RE = /^IMS \w+ request failed with status: (\d{3})(?: - .*)?$/;
const MAX_CAUSE_DEPTH = 5;

/** The innermost error under the BrandRoleSyncError wrappers, if any. */
function rootCause(error) {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (!(current instanceof BrandRoleSyncError)) {
      return current;
    }
    current = current.cause;
  }
  return current instanceof BrandRoleSyncError ? undefined : current;
}

function isTransientStatus(status) {
  return TRANSIENT_STATUSES.has(status) || status >= 500;
}

function networkCodeOf(cause) {
  return [cause?.code, cause?.cause?.code].find((code) => TRANSIENT_NETWORK_ERROR_CODES.has(code));
}

/**
 * Semrush failures worth retrying. Of the client's status-less errors only a transport
 * failure is; an invalid or already expired OAuth token response is not. A 401 is
 * retried only on a workspace call, where the client invalidates its cached token; a
 * 401 from the token endpoint has no token to refresh.
 */
function isTransientSemrushFailure({ status, operation, message }) {
  if (status === undefined) {
    return String(message).endsWith(': transport failure');
  }
  if (status === 401) {
    return operation !== 'getAccessToken';
  }
  return isTransientStatus(status);
}

/**
 * Classifies the root cause from an allowlist of known upstream errors. Returns
 * `{ transient, status }`; anything unrecognized is not transient. IMS 401s are not
 * transient: the IMS client does not clear its cached service token.
 */
function classifyRootCause(cause) {
  if (cause instanceof SemrushRbacError) {
    return { transient: isTransientSemrushFailure(cause), status: cause.status };
  }
  const imsStatus = Number(IMS_STATUS_RE.exec(String(cause?.message))?.[1]);
  if (Number.isInteger(imsStatus)) {
    return { transient: isTransientStatus(imsStatus), status: imsStatus };
  }
  return { transient: networkCodeOf(cause) !== undefined, status: undefined };
}

/**
 * True when the failure may succeed on a retry: a Semrush transport failure, a Semrush
 * workspace-call 401, a Semrush or IMS 408/429/5xx, or a known network error.
 * Permanent rejections (other 4xx, an unreadable 2xx, token-endpoint failures) and
 * unrecognized errors, including local programming errors, keep the caller's 502
 * instead of being answered with success while access may still be live.
 */
function isTransientSyncFailure(error) {
  return classifyRootCause(rootCause(error)).transient;
}

/**
 * Queues a Semrush role-sync retry for a saved mapping on the fulfillment queue.
 * The message carries only identifiers: the worker reads the user's current grant,
 * so retries converge regardless of order. Resolves false when the queue is not
 * configured or the send fails.
 */
async function queueBrandRoleSyncRetry(ctx, row, error, cleanup) {
  const { env, sqs, log } = ctx;
  const queueUrl = env?.FULFILLMENT_EVENTS_QUEUE_URL;
  if (!hasText(queueUrl) || !sqs) {
    return false;
  }
  try {
    await sqs.sendMessage(queueUrl, {
      fulfillment_event_type: BRAND_ROLE_SYNC_EVENT_TYPE,
      // Logging context only: the worker authorizes nothing from owner_id.
      owner_id: row.ims_org_id,
      ims_org_id: row.ims_org_id,
      mapping_id: row.id,
      request_id: ctx.invocation?.id,
      // Cleanup retries may only lower or remove access, as in brand-role-sync.js.
      cleanup,
    });
  } catch (queueError) {
    // `ctx.sqs.sendMessage` has already logged the SQS failure; add only the name here.
    log.error(
      { tag: 'brand-role-sync', mappingId: row.id, err: queueError.name },
      'Failed to queue a Semrush role synchronization retry',
    );
    return false;
  }
  // Name, status and code only: upstream messages are not logged.
  const cause = rootCause(error);
  log.warn(
    {
      tag: 'brand-role-sync',
      mappingId: row.id,
      upstreamStatus: classifyRootCause(cause).status,
      cause: cause?.name,
      code: networkCodeOf(cause),
    },
    'Semrush role synchronization failed after the change was saved; queued a retry',
  );
  return true;
}

/**
 * Runs the Semrush synchronization of a mapping change that is already saved. A
 * transient failure (a 502 whose root cause is a transport error or an upstream
 * 401/408/429/5xx) is handed to the fulfillment worker instead of failing the
 * request, so the saved grant is never reported as failed while Semrush catches up.
 * Rethrows the original error when it is permanent or the retry cannot be queued,
 * preserving the caller's existing error response.
 *
 * @param {object} ctx - Request context (`env`, `sqs`, `log`, `invocation`).
 * @param {() => Promise<void>} synchronize - The post-save synchronization.
 * @param {object} row - The saved mapping row (`id`, `ims_org_id`, binding fields).
 * @param {object} [options]
 * @param {boolean} [options.cleanup] - The change was a saved reduction or revoke.
 */
export async function synchronizeOrQueueRetry(ctx, synchronize, row, { cleanup = false } = {}) {
  try {
    await synchronize();
  } catch (error) {
    if (!(error instanceof BrandRoleSyncError)
      || error.status !== 502
      || !isTransientSyncFailure(error)
      || !isBrandRoleSyncTarget(row)
      || !hasText(row.id)
      || !await queueBrandRoleSyncRetry(ctx, row, error, cleanup)) {
      throw error;
    }
  }
}
