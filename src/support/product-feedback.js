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
  // Whether the writer is an internal (Adobe) user, derived BEFORE the id is
  // hashed. This is an analytics label, never a trust signal. The IMS profile's
  // `email` field can carry the user-id alias (`<id>@AdobeID`), so resolve the
  // real address in the repo's usual order (trial_email, preferred_username,
  // then email); an alias-only profile simply never matches the domain. Only
  // the boolean is stored — never the email or domain — and it stays false when
  // no address resolves (S2S callers, opaque profiles); internal is never
  // guessed. The demo/beta orgs our own testing writes from are
  // indistinguishable by name or tier, so the writer's identity is the only
  // reliable signal.
  const profile = context?.attributes?.authInfo?.getProfile?.() ?? {};
  const resolvedEmail = [profile.trial_email, profile.preferred_username, profile.email]
    .find((value) => hasText(value));
  const internal = typeof resolvedEmail === 'string'
    && resolvedEmail.toLowerCase().endsWith('@adobe.com');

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

  if (afterPersist) {
    try {
      await afterPersist(recordToStore);
    } catch (error) {
      log.error(`Failed to materialize ${logName} product feedback event=${eventId}: ${error.message}`);
      return internalServerError(failureMessage);
    }
  }

  log.info(`Stored ${logName} product feedback event=${eventId} org=${organizationId} site=${site.getId()} brand=${brand.id}`);
  return accepted({ id: eventId });
}
