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

import {
  badRequest,
  createResponse,
  internalServerError,
  ok,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { ISO_WEEK_RE } from '../../support/elements/week-utils.js';
import { selectedBrandId, SiteBrandDataError } from '../../support/site-brand-data.js';
import { requirePostgrest } from '../../support/postgrest-availability.js';
import {
  PRODUCT_FEEDBACK_UUID_V4_RE,
  storeProductFeedback,
  validateProductFeedbackStorage,
} from '../../support/product-feedback.js';
import {
  readDismissedClaimKeysForReport,
  setClaimDismissalState,
} from '../../support/claim-dismissal.js';
import { authorizeExplicitBrand, loadBrandClaimsReport } from './brand-claims.js';

// Claim dismiss/restore events share the Overview recommendation stream (agreed event
// contract): source=brand_claim, origin told apart by entryPoint.
const OVERVIEW_FEEDBACK_PREFIX = 'product_feedback/overview';
const ACTIONS = ['dismiss', 'restore'];
const ENTRY_POINTS = ['claim_details', 'claim_inline'];
const REASONS = ['not_relevant', 'already_addressed', 'impact_unclear', 'inaccurate', 'other'];
const NOTE_MAX_LENGTH = 500;
const REPORT_ID_RE = /^r-[0-9a-f]{16}$/;
const CLAIM_KEY_RE = /^c-[0-9a-f]{16}$/;
const REQUEST_FIELDS = new Set([
  'eventId', 'action', 'brandId', 'week', 'reportId', 'claimKey', 'entryPoint', 'reason', 'note',
]);
const UNAVAILABLE = 'Brand claim dismissals are temporarily unavailable';

const conflict = (code, message, extra = {}) => createResponse({ code, message, ...extra }, 409);

function parseBrandId(data) {
  try {
    return { brandId: selectedBrandId(data) };
  } catch (error) {
    if (!(error instanceof SiteBrandDataError)) {
      throw error;
    }
    return { error: badRequest(error.message) };
  }
}

// The event already stored for a retried eventId, or null. A retry is finished from it rather
// than re-validated, so a report replaced since the first attempt cannot strand its event.
async function readStoredDecision(context, site, eventId, request) {
  const { env = {}, log, s3 } = context;
  let stored;
  try {
    const marker = await s3.s3Client.send(new s3.GetObjectCommand({
      Bucket: env.ABV_LEARNING_DATA_BUCKET,
      Key: `${OVERVIEW_FEEDBACK_PREFIX}/idempotency/${eventId}.json`,
    }));
    stored = JSON.parse(await marker.Body.transformToString());
  } catch (error) {
    // Without s3:ListBucket a missing key is a 403, so that is "no stored event" too.
    const status = error?.$metadata?.httpStatusCode;
    if (error?.name !== 'NoSuchKey' && status !== 404 && status !== 403) {
      log.warn(`brand_claim_dismissal.marker_unreadable event=${eventId} site=${site.getId()} report=${request.reportId} claim=${request.claimKey}: ${error.message}`);
    }
    return null;
  }
  const matches = stored !== null && typeof stored === 'object'
    && stored.source === 'brand_claim'
    && stored.action === request.action
    && stored.entryPoint === request.entryPoint
    && stored.report_id === request.reportId
    && stored.claim_key === request.claimKey
    && stored.siteId === site.getId()
    && stored.brandId === request.brandId
    && typeof stored.claimText === 'string' && stored.claimText.length > 0;
  return matches ? stored : null;
}

function toState(claimKey, row) {
  return {
    claimKey,
    isDismissed: row.isDismissed,
    reason: row.reason,
    decidedAt: row.decidedAt,
  };
}

/**
 * Lists the claims currently dismissed in one report, from the authoritative DB state.
 *
 * Query: `brandId` and `reportId` (required). The caller already holds the report, so no
 * report is loaded; a decision is only ever written after the report is validated.
 */
export async function handleBrandClaimsDismissals(context, site) {
  const { log, data = {} } = context;
  const { brandId, error } = parseBrandId(data);
  if (error) {
    return error;
  }
  if (!brandId) {
    return badRequest('brandId is required');
  }
  if (typeof data.reportId !== 'string' || !REPORT_ID_RE.test(data.reportId)) {
    return badRequest('reportId must be a report identifier (r-<16 hex>)');
  }
  const postgrestGuard = requirePostgrest(context, { errorMessage: UNAVAILABLE });
  if (postgrestGuard) {
    return postgrestGuard;
  }
  const { denied, brand } = await authorizeExplicitBrand(context, site, brandId, 'Brand claim dismissals');
  if (denied) {
    return denied;
  }
  try {
    const rows = await readDismissedClaimKeysForReport({
      organizationId: site.getOrganizationId(),
      brandId: brand.id,
      siteId: site.getId(),
      reportId: data.reportId,
      postgrestClient: context.dataAccess.services.postgrestClient,
    });
    return ok({
      siteId: site.getId(),
      brandId: brand.id,
      reportId: data.reportId,
      dismissals: rows.map((row) => ({
        claimKey: row.claim_key,
        reason: row.reason ?? null,
        claimText: row.claim_text ?? null,
        claimFingerprint: row.claim_fingerprint ?? null,
        decidedAt: row.decided_at,
      })),
    }, { 'cache-control': 'private, no-store' });
  } catch (readError) {
    log.error(`Failed to read claim dismissals for site ${site.getId()}, brand ${brand.id}: ${readError.message}`);
    return internalServerError(UNAVAILABLE);
  }
}

/**
 * Dismisses or restores one claim of a report.
 *
 * The report is loaded server-side so a decision can only target the report the week
 * currently serves and a claim that exists in it; the stored claim text and fingerprint
 * come from the report, not the request. The append-only event is written first (its
 * idempotency marker pins the server timestamp), then the ordered DB write uses that
 * timestamp as `decided_at`. A retry with the same `eventId` is finished from the stored
 * event without re-validating the report, so it converges even if the report was replaced.
 *
 * @returns {Promise<Response>} 202 with the authoritative saved state; `applied` is false
 *   when a newer decision already won.
 */
export async function handleBrandClaimsDismissalAction(context, site) {
  const { data = {}, log } = context;
  if (data === null || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).some((field) => !REQUEST_FIELDS.has(field))) {
    return badRequest('Request contains unsupported fields');
  }
  const {
    eventId, action, week, reportId, claimKey, reason, note,
  } = data;
  const entryPoint = data.entryPoint ?? 'claim_details';
  if (typeof eventId !== 'string' || !PRODUCT_FEEDBACK_UUID_V4_RE.test(eventId)) {
    return badRequest('eventId must be a valid UUID');
  }
  if (!ACTIONS.includes(action)) {
    return badRequest('action must be "dismiss" or "restore"');
  }
  const { brandId, error } = parseBrandId(data);
  if (error) {
    return error;
  }
  if (!brandId) {
    return badRequest('brandId is required');
  }
  if (week !== undefined && (typeof week !== 'string' || !ISO_WEEK_RE.test(week))) {
    return badRequest('Invalid week parameter: expected YYYY-Www format');
  }
  if (typeof reportId !== 'string' || !REPORT_ID_RE.test(reportId)) {
    return badRequest('reportId must be a report identifier (r-<16 hex>)');
  }
  if (typeof claimKey !== 'string' || !CLAIM_KEY_RE.test(claimKey)) {
    return badRequest('claimKey must be a claim identifier (c-<16 hex>)');
  }
  if (!ENTRY_POINTS.includes(entryPoint)) {
    return badRequest('entryPoint must be "claim_details" or "claim_inline"');
  }
  if (action === 'restore' && (reason !== undefined || note !== undefined)) {
    return badRequest('reason and note are only allowed when dismissing');
  }
  if (reason !== undefined && !REASONS.includes(reason)) {
    return badRequest('reason is not supported');
  }
  if (note !== undefined && typeof note !== 'string') {
    return badRequest('note must be a string');
  }
  const trimmedNote = note?.trim() || undefined;
  if (trimmedNote && trimmedNote.length > NOTE_MAX_LENGTH) {
    return createResponse({ message: `note exceeds the ${NOTE_MAX_LENGTH} character limit` }, 413);
  }

  const storageError = validateProductFeedbackStorage(context, 'Brand claim dismissal', UNAVAILABLE);
  if (storageError) {
    return storageError;
  }
  const postgrestGuard = requirePostgrest(context, { errorMessage: UNAVAILABLE });
  if (postgrestGuard) {
    return postgrestGuard;
  }

  const store = (brand, claimFields) => storeProductFeedback(context, site, {
    eventId,
    brand,
    prefix: OVERVIEW_FEEDBACK_PREFIX,
    recordFields: {
      surface: 'overview',
      feedbackScope: 'recommendation',
      action,
      source: 'brand_claim',
      entryPoint,
      report_id: reportId,
      claim_key: claimKey,
      ...claimFields,
      ...(reason ? { reason } : {}),
    },
    note: trimmedNote,
    markerMatches: (stored) => stored.feedbackScope === 'recommendation'
      && stored.action === action
      && stored.source === 'brand_claim'
      && stored.entryPoint === entryPoint
      && stored.report_id === reportId
      && stored.claim_key === claimKey,
    buildRecordKey: (record) => {
      const timestampKey = record.timestamp.replace(/[-:.TZ]/g, '');
      return `${OVERVIEW_FEEDBACK_PREFIX}/recommendation/${record.action}/brand_claim/${record.tier}/${record.timestamp.slice(0, 10)}/${timestampKey}_${eventId}.json`;
    },
    afterPersist: async (record) => {
      let saved;
      try {
        saved = await setClaimDismissalState({
          organizationId: site.getOrganizationId(),
          brandId: brand.id,
          siteId: site.getId(),
          reportId,
          claimKey,
          isDismissed: action === 'dismiss',
          decidedAt: record.timestamp,
          decidedBy: record.submitter?.userId ?? record.abv_id,
          reason: action === 'dismiss' ? (record.reason ?? null) : null,
          reasonNote: action === 'dismiss' ? (record.note ?? null) : null,
          claimText: record.claimText,
          claimFingerprint: record.claim_fingerprint ?? null,
          postgrestClient: context.dataAccess.services.postgrestClient,
        });
      } catch (writeError) {
        // The event is in the stream but not in the DB; a retry with the same eventId applies it.
        log.error(`brand_claim_dismissal.unapplied event=${eventId} site=${site.getId()} report=${reportId} claim=${claimKey}: ${writeError.message}`);
        throw writeError;
      }
      // Same timestamp alone is not enough: an opposite decision in the same millisecond loses.
      const applied = Date.parse(saved.decidedAt) === Date.parse(record.timestamp)
        && saved.isDismissed === (action === 'dismiss');
      if (!applied) {
        log.info(`brand_claim_dismissal.superseded event=${eventId} site=${site.getId()} report=${reportId} claim=${claimKey}`);
      }
      return { state: { ...toState(claimKey, saved), applied } };
    },
    logName: 'Brand claim dismissal',
    metricName: 'brand_claim_dismissal',
    unavailableMessage: UNAVAILABLE,
    failureMessage: 'Unable to save the claim decision',
  });

  const stored = await readStoredDecision(context, site, eventId, {
    action, entryPoint, reportId, claimKey, brandId,
  });
  if (stored) {
    const { denied, brand } = await authorizeExplicitBrand(context, site, brandId, 'Brand claim dismissal');
    if (denied) {
      return denied;
    }
    return store(brand, {
      claimText: stored.claimText,
      ...(typeof stored.claim_fingerprint === 'string' ? { claim_fingerprint: stored.claim_fingerprint } : {}),
      ...(typeof stored.clusterId === 'string' && stored.clusterId ? { clusterId: stored.clusterId } : {}),
    });
  }

  const { denied, brand, report } = await loadBrandClaimsReport(
    context,
    site,
    brandId,
    week ?? null,
  );
  if (denied) {
    return denied;
  }
  const currentReportId = report.report_id;
  if (typeof currentReportId !== 'string' || !REPORT_ID_RE.test(currentReportId)) {
    return conflict('report_not_dismissable', 'This report predates claim dismissal and is read-only');
  }
  if (currentReportId !== reportId) {
    log.info(`brand_claim_dismissal.report_replaced site=${site.getId()} brand=${brand.id} report=${reportId} current=${currentReportId}`);
    return conflict('report_replaced', 'The report was replaced; reload it before changing claims', { currentReportId });
  }
  const cluster = (Array.isArray(report.clusters) ? report.clusters : [])
    .find((candidate) => candidate?.claim_key === claimKey);
  if (!cluster) {
    log.info(`brand_claim_dismissal.claim_not_found site=${site.getId()} brand=${brand.id} report=${reportId} claim=${claimKey}`);
    return createResponse({ code: 'claim_not_found', message: 'Claim not found in this report' }, 404);
  }
  const claimText = typeof cluster.claim_text === 'string' ? cluster.claim_text.trim() : '';
  if (!claimText) {
    return conflict('claim_not_dismissable', 'This claim has no text and cannot be dismissed');
  }
  const claimFingerprint = typeof cluster.claim_fingerprint === 'string'
    ? cluster.claim_fingerprint
    : undefined;
  const clusterId = typeof cluster.cluster_id === 'string' && cluster.cluster_id ? cluster.cluster_id : undefined;

  return store(brand, {
    claimText,
    ...(claimFingerprint ? { claim_fingerprint: claimFingerprint } : {}),
    ...(clusterId ? { clusterId } : {}),
  });
}
