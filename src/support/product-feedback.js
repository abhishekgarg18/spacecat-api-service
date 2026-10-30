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

import { createHmac } from 'node:crypto';
import {
  accepted,
  internalServerError,
  notFound,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { redactFeedbackContent, scrubDeep } from './feedback-redaction.js';
import { resolveCallerImsUserId } from './utils.js';

export const PRODUCT_FEEDBACK_UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

export const isPreconditionFailed = (error) => error?.name === 'PreconditionFailed'
  || error?.$metadata?.httpStatusCode === 412;

export function validateProductFeedbackStorage(context, logName, unavailableMessage) {
  const { env = {}, log, s3 } = context;
  if (!hasText(env.ABV_LEARNING_DATA_BUCKET) || !hasText(env.ABV_ID_HASH_SALT)
    || !s3?.s3Client || !s3?.PutObjectCommand || !s3?.GetObjectCommand) {
    log.error(`${logName} feedback storage is not configured`);
    return internalServerError(unavailableMessage);
  }
  return null;
}

/**
 * Persists one append-only product-feedback record in the shared ABV learning bucket.
 * Surface handlers own request validation and key construction; this helper owns the
 * common server-derived context, redaction, encryption, and idempotency protocol.
 *
 * @param {object} context Request context.
 * @param {object} site Access-checked Site model.
 * @param {object} options Surface-specific persistence options.
 *   `internalUserIdSuffixes` (optional string[]) marks a writer as internal when their IMS user id
 *   ends with one of these suffixes, in addition to the Adobe email-domain check.
 * @returns {Promise<Response>} 202 when stored (or already stored).
 */
export async function storeProductFeedback(context, site, options) {
  const {
    dataAccess, env = {}, log, s3,
  } = context;
  const {
    eventId,
    brand,
    prefix,
    recordFields,
    note,
    redactRecordFields = false,
    siteScopedIdentity = true,
    markerMatches,
    internalUserIdSuffixes = [],
    buildRecordKey,
    afterPersist,
    logName,
    metricName,
    unavailableMessage,
    failureMessage,
  } = options;

  const storageError = validateProductFeedbackStorage(context, logName, unavailableMessage);
  if (storageError) {
    return storageError;
  }
  const bucket = env.ABV_LEARNING_DATA_BUCKET;
  const hashSalt = env.ABV_ID_HASH_SALT;

  const organizationId = site.getOrganizationId();
  const organization = await dataAccess.Organization.findById(organizationId);
  if (!organization) {
    return notFound(`Organization not found: ${organizationId}`);
  }

  let tier = 'free';
  let tierDetail;
  try {
    const entitlement = await dataAccess.Entitlement
      .findByOrganizationIdAndProductCode(
        organizationId,
        EntitlementModel.PRODUCT_CODES.LLMO,
      );
    const rawTier = entitlement?.getTier?.();
    if (rawTier === EntitlementModel.TIERS.PAID) {
      tier = 'paid';
    }
    // The uncollapsed entitlement tier for readers that need finer buckets than
    // paid/free; omitted when no entitlement exists rather than guessed. The
    // raw TIERS vocabulary passes through open-ended (today: free_trial, plg,
    // pre_onboard, paid) — readers must not hard-code the current values.
    if (hasText(rawTier)) {
      tierDetail = rawTier.toLowerCase();
    }
  } catch (error) {
    log.error(`Failed to determine ${logName} feedback tier for org ${organizationId}: ${error.message}`);
    return internalServerError(failureMessage);
  }

  const rawUserId = resolveCallerImsUserId(context);
  if (!rawUserId) {
    log.error(`${logName} feedback caller identity is unavailable for org ${organizationId}`);
    return internalServerError(unavailableMessage);
  }
  // The writer's identity. Management sign-off (Tobi, via Sinem, 2026-10-21):
  // feedback records must identify the writer so we can follow up directly —
  // this deliberately reverses the earlier pseudonymity-only design. The stored
  // email comes from `trial_email` / `preferred_username` only (as
  // user-details.js does). The IMS `email` field can carry the user-id alias
  // (`<id>@AdobeID`, Enterprise `<hex>@<org>.e`); ignoring that field is what
  // keeps an alias out of `submitter.email`. The shape check below is only a
  // sanity check on the two fields we do read, and it would also accept an alias
  // shaped like an address if one ever appeared there.
  const profile = context?.attributes?.authInfo?.getProfile?.() ?? {};
  const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');
  const resolvedEmail = [profile.trial_email, profile.preferred_username]
    .map(trimmed)
    .find((value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value));
  // Internal = Adobe-domain writer (analytics label, never a trust signal). It
  // keeps the repo's usual resolution order including `email` (as brand-claims.js
  // does): an alias can never end in @adobe.com, and nothing from `email` is
  // stored. The demo/beta orgs our own testing writes from are indistinguishable
  // by name or tier, so the writer's identity is the only reliable signal.
  const internalAddress = [profile.trial_email, profile.preferred_username, profile.email]
    .map(trimmed)
    .find((value) => value);
  // A surface can also name user-id suffixes that mark staff (offsite suggestions: the Adobe
  // enterprise directory), for writers whose profile carries no readable address.
  const loweredUserId = String(rawUserId).toLowerCase();
  const internal = (typeof internalAddress === 'string'
    && internalAddress.toLowerCase().endsWith('@adobe.com'))
    || internalUserIdSuffixes.some((suffix) => loweredUserId.endsWith(suffix.toLowerCase()));
  // rawUserId is guaranteed present (the check above returned 500 otherwise),
  // so userId always lands; email only when it resolves.
  const submitter = {
    userId: String(rawUserId),
    ...(resolvedEmail ? { email: resolvedEmail } : {}),
  };

  const {
    detailMarkdown: cleanNote,
    scrubHits,
  } = redactFeedbackContent({
    detailMarkdown: note,
  });
  const cleanRecordFields = redactRecordFields
    ? scrubDeep(recordFields, scrubHits)
    : recordFields;
  if (Object.keys(scrubHits).length > 0) {
    log.info(`${metricName}.scrub_hit_total ${JSON.stringify(scrubHits)} event=${eventId}`);
  }

  const timestamp = new Date().toISOString();
  const record = {
    schemaVersion: 1,
    recordType: 'product_feedback',
    ...cleanRecordFields,
    id: eventId,
    timestamp,
    ...(cleanNote ? { note: cleanNote } : {}),
    abv_id: `abv_${createHmac('sha256', hashSalt).update(rawUserId).digest('hex').slice(0, 12)}`,
    // Identifiable writer (management decision, 2026-10-21): the IMS user id
    // and, when resolvable, the email. abv_id stays for continuity with old
    // records and existing readers.
    submitter,
    organizationId,
    customerName: organization.getName(),
    imsOrgId: organization.getImsOrgId() ?? null,
    siteId: site.getId(),
    brandId: brand.id,
    brand: brand.name,
    tier,
    ...(tierDetail ? { tierDetail } : {}),
    internal,
  };
  // The full record (including submitter) lives in both the marker and the
  // record object, so any retention/erasure work must cover both. A marker
  // replay from before the submitter change stores its own older shape.
  const markerKey = `${prefix}/idempotency/${eventId}.json`;
  let recordToStore = record;
  const encryption = env.AWS_ENDPOINT_URL_S3
    ? {}
    : { ServerSideEncryption: 'AES256' };

  try {
    await s3.s3Client.send(new s3.PutObjectCommand({
      Bucket: bucket,
      Key: markerKey,
      Body: JSON.stringify(record),
      ContentType: 'application/json',
      ...encryption,
      IfNoneMatch: '*',
    }));
  } catch (error) {
    if (!isPreconditionFailed(error)) {
      log.error(`Failed to reserve ${logName} product feedback event=${eventId}: ${error.message}`);
      return internalServerError(failureMessage);
    }
    try {
      const marker = await s3.s3Client.send(new s3.GetObjectCommand({
        Bucket: bucket,
        Key: markerKey,
      }));
      recordToStore = JSON.parse(await marker.Body.transformToString());
      if (recordToStore?.schemaVersion !== 1
        || recordToStore?.recordType !== 'product_feedback'
        || recordToStore?.surface !== record.surface
        || recordToStore?.id !== eventId
        || !ISO_TIMESTAMP_RE.test(recordToStore?.timestamp)
        || !['free', 'paid'].includes(recordToStore?.tier)
        || recordToStore.organizationId !== organizationId
        || (siteScopedIdentity && recordToStore.siteId !== site.getId())
        || recordToStore.brandId !== brand.id
        || recordToStore.abv_id !== record.abv_id
        || !markerMatches(recordToStore, record)) {
        throw new Error('invalid idempotency marker');
      }
    } catch (markerError) {
      log.error(`Failed to recover ${logName} product feedback event=${eventId}: ${markerError.message}`);
      return internalServerError(failureMessage);
    }
  }

  const key = buildRecordKey(recordToStore);
  try {
    await s3.s3Client.send(new s3.PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: JSON.stringify(recordToStore),
      ContentType: 'application/json',
      ...encryption,
      IfNoneMatch: '*',
    }));
  } catch (error) {
    if (!isPreconditionFailed(error)) {
      log.error(`Failed to store ${logName} product feedback event=${eventId}: ${error.message}`);
      return internalServerError(failureMessage);
    }
  }

  // An object returned by afterPersist is merged into the 202 body (e.g. the saved state).
  let persisted;
  if (afterPersist) {
    try {
      persisted = await afterPersist(recordToStore);
    } catch (error) {
      log.error(`Failed to materialize ${logName} product feedback event=${eventId}: ${error.message}`);
      return internalServerError(failureMessage);
    }
  }

  log.info(`Stored ${logName} product feedback event=${eventId} org=${organizationId} site=${site.getId()} brand=${brand.id}`);
  const extra = persisted !== null && typeof persisted === 'object' && !Array.isArray(persisted)
    ? persisted
    : {};
  return accepted({ ...extra, id: eventId });
}
