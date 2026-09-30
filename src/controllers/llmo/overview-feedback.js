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

import { createHash } from 'node:crypto';
import {
  badRequest,
  createResponse,
  internalServerError,
  notFound,
  ok,
} from '@adobe/spacecat-shared-http-utils';
import { hasText, isValidUUID } from '@adobe/spacecat-shared-utils';
import {
  brandBelongsToSite,
  getBrandById,
} from '../../support/brands-storage.js';
import {
  PRODUCT_FEEDBACK_UUID_V4_RE,
  storeProductFeedback,
  validateProductFeedbackStorage,
} from '../../support/product-feedback.js';

const PRODUCT_FEEDBACK_PREFIX = 'product_feedback/overview';
const DISMISSAL_STATE_PREFIX = `${PRODUCT_FEEDBACK_PREFIX}/dismissal_state`;
const MARKER_READ_CONCURRENCY = 10;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const NOTE_MAX_LENGTH = 500;
const RECOMMENDATION_ID_MAX_LENGTH = 256;
const TITLE_MAX_LENGTH = 4000;
const DESCRIPTION_MAX_LENGTH = 8000;
const RECOMMENDED_ACTION_MAX_LENGTH = 4000;
const DESTINATION_MAX_LENGTH = 2048;
const IMPACT_METRICS_MAX_COUNT = 8;
const IMPACT_METRIC_VALUE_MAX_LENGTH = 256;
const IMPACT_METRIC_LABEL_MAX_LENGTH = 1000;
const SOURCES = ['prompt_strategy', 'brand_claim', 'opportunity'];
const REASONS = ['not_relevant', 'already_addressed', 'impact_unclear', 'inaccurate', 'other'];
const REQUEST_FIELDS = new Set([
  'eventId',
  'brandId',
  'action',
  'source',
  'reason',
  'note',
  'recommendation',
]);
const RECOMMENDATION_FIELDS = new Set([
  'id',
  'title',
  'description',
  'impactMetrics',
  'recommendedAction',
  'destination',
]);
const IMPACT_METRIC_FIELDS = new Set(['value', 'label']);
const DISMISSAL_FIELDS = new Set([
  'schemaVersion', 'organizationId', 'siteId', 'brandId', 'source',
  'recommendationId', 'dismissedAt', 'dismissedByAbvId',
]);

const isPlainObject = (value) => value !== null
  && typeof value === 'object'
  && !Array.isArray(value);

const hasOnlyFields = (value, fields) => Object.keys(value)
  .every((field) => fields.has(field));

const normalizeRequiredString = (value, maxLength) => {
  if (typeof value !== 'string') {
    return null;
  }
  const normalized = value.trim();
  return normalized && normalized.length <= maxLength ? normalized : null;
};

const normalizeOptionalString = (value, maxLength) => {
  if (value === undefined) {
    return { value: undefined };
  }
  if (typeof value !== 'string') {
    return { error: true };
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    return { tooLong: true };
  }
  return { value: normalized || undefined };
};

const isRelativeDestination = (value) => {
  const hasControlCharacter = Array.from(value)
    .some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')
    || hasControlCharacter) {
    return false;
  }
  try {
    return new URL(value, 'https://overview.invalid').origin === 'https://overview.invalid';
  } catch {
    return false;
  }
};

function normalizeRecommendation(value) {
  if (!isPlainObject(value) || !hasOnlyFields(value, RECOMMENDATION_FIELDS)) {
    return null;
  }

  const id = normalizeRequiredString(value.id, RECOMMENDATION_ID_MAX_LENGTH);
  const title = normalizeRequiredString(value.title, TITLE_MAX_LENGTH);
  const recommendedAction = normalizeRequiredString(
    value.recommendedAction,
    RECOMMENDED_ACTION_MAX_LENGTH,
  );
  const destination = normalizeRequiredString(value.destination, DESTINATION_MAX_LENGTH);
  const description = normalizeOptionalString(value.description, DESCRIPTION_MAX_LENGTH);
  if (!id || !title || !recommendedAction || !destination || description.error
    || description.tooLong || !isRelativeDestination(destination)
    || !Array.isArray(value.impactMetrics)
    || value.impactMetrics.length > IMPACT_METRICS_MAX_COUNT) {
    return null;
  }

  const impactMetrics = [];
  for (const metric of value.impactMetrics) {
    if (!isPlainObject(metric) || !hasOnlyFields(metric, IMPACT_METRIC_FIELDS)) {
      return null;
    }
    const metricValue = normalizeRequiredString(metric.value, IMPACT_METRIC_VALUE_MAX_LENGTH);
    const label = normalizeRequiredString(metric.label, IMPACT_METRIC_LABEL_MAX_LENGTH);
    if (!metricValue || !label) {
      return null;
    }
    impactMetrics.push({ value: metricValue, label });
  }

  return {
    id,
    title,
    ...(description.value ? { description: description.value } : {}),
    impactMetrics,
    recommendedAction,
    destination,
  };
}

async function resolveOverviewBrand(context, site, brandId, label, unavailableMessage) {
  const postgrestClient = context.dataAccess?.services?.postgrestClient;
  if (!postgrestClient?.from) {
    context.log.error(`${label} requires PostgREST brand lookup`);
    return { error: internalServerError(unavailableMessage) };
  }
  const brand = await getBrandById(site.getOrganizationId(), brandId, postgrestClient);
  if (!brand) {
    return { error: notFound(`Brand not found: ${brandId}`) };
  }
  if (!brandBelongsToSite(brand, site.getId())) {
    return { error: badRequest('Brand does not belong to this site') };
  }
  return { brand };
}

function dismissalPrefix(organizationId, siteId, brandId) {
  return `${DISMISSAL_STATE_PREFIX}/${organizationId}/${siteId}/${brandId}/`;
}

function dismissalKey(record) {
  const hash = createHash('sha256').update(record.recommendationId).digest('hex');
  return `${dismissalPrefix(record.organizationId, record.siteId, record.brandId)}${record.source}/${hash}.json`;
}

async function persistDismissal(context, record) {
  const marker = {
    schemaVersion: 1,
    organizationId: record.organizationId,
    siteId: record.siteId,
    brandId: record.brandId,
    source: record.source,
    recommendationId: record.recommendation.id,
    dismissedAt: record.timestamp,
    dismissedByAbvId: record.abv_id,
  };
  const { env, s3 } = context;
  try {
    await s3.s3Client.send(new s3.PutObjectCommand({
      Bucket: env.ABV_LEARNING_DATA_BUCKET,
      Key: dismissalKey(marker),
      Body: JSON.stringify(marker),
      ContentType: 'application/json',
      ...(env.AWS_ENDPOINT_URL_S3 ? {} : { ServerSideEncryption: 'AES256' }),
      IfNoneMatch: '*',
    }));
  } catch (error) {
    if (error?.name !== 'PreconditionFailed' && error?.$metadata?.httpStatusCode !== 412) {
      throw error;
    }
  }
}

function validDismissalMarker(record, key, scope) {
  return isPlainObject(record)
      && hasOnlyFields(record, DISMISSAL_FIELDS)
      && record.schemaVersion === 1
      && record.organizationId === scope.organizationId
      && record.siteId === scope.siteId
      && record.brandId === scope.brandId
      && SOURCES.includes(record.source)
      && typeof record.recommendationId === 'string'
      && normalizeRequiredString(record.recommendationId, RECOMMENDATION_ID_MAX_LENGTH)
        === record.recommendationId
      && ISO_TIMESTAMP_RE.test(record.dismissedAt)
      && Number.isFinite(Date.parse(record.dismissedAt))
      && new Date(record.dismissedAt).toISOString() === record.dismissedAt
      && /^abv_[a-f0-9]{12}$/.test(record.dismissedByAbvId)
      && dismissalKey(record) === key;
}

export async function handleOverviewRecommendationDismissals(context, site) {
  const { env = {}, s3, log } = context;
  const unavailableMessage = 'Overview dismissals are temporarily unavailable';
  const query = new URL(context.request.url).searchParams;
  const brandIds = query.getAll('brandId');
  if (brandIds.length !== 1 || !isValidUUID(brandIds[0])) {
    return badRequest('brandId must be a valid UUID');
  }
  if (!hasText(env.ABV_LEARNING_DATA_BUCKET) || !s3?.s3Client
      || !s3?.GetObjectCommand || !s3?.ListObjectsV2Command) {
    log.error('Overview dismissal storage is not configured');
    return internalServerError(unavailableMessage);
  }
  const { brand, error } = await resolveOverviewBrand(context, site, brandIds[0], 'Overview dismissals', unavailableMessage);
  if (error) {
    return error;
  }
  const scope = {
    organizationId: site.getOrganizationId(),
    siteId: site.getId(),
    brandId: brand.id,
  };
  const prefix = dismissalPrefix(scope.organizationId, scope.siteId, scope.brandId);
  const dismissals = Object.fromEntries(SOURCES.map((source) => [source, new Set()]));
  const invalidMarker = (key) => log.warn(`overview_dismissals.invalid_marker ${JSON.stringify({ ...scope, key })}`);
  const readMarker = async ({ Key: key }) => {
    const relativeKey = typeof key === 'string' && key.startsWith(prefix)
      ? key.slice(prefix.length) : '';
    const keyParts = relativeKey.split('/');
    if (keyParts.length !== 2
      || !SOURCES.includes(keyParts[0])
      || !/^[a-f0-9]{64}\.json$/.test(keyParts[1])) {
      invalidMarker(key);
      return;
    }
    const object = await s3.s3Client.send(new s3.GetObjectCommand({
      Bucket: env.ABV_LEARNING_DATA_BUCKET,
      Key: key,
    }));
    const body = await object.Body.transformToString();
    let marker;
    try {
      marker = JSON.parse(body);
    } catch {
      invalidMarker(key);
      return;
    }
    if (!validDismissalMarker(marker, key, scope)) {
      invalidMarker(key);
      return;
    }
    dismissals[marker.source].add(marker.recommendationId);
  };
  try {
    let continuationToken;
    const seenTokens = new Set();
    do {
      // eslint-disable-next-line no-await-in-loop
      const page = await s3.s3Client.send(new s3.ListObjectsV2Command({
        Bucket: env.ABV_LEARNING_DATA_BUCKET,
        Prefix: prefix,
        MaxKeys: 1000,
        ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
      }));
      const objects = page.Contents || [];
      for (let offset = 0; offset < objects.length; offset += MARKER_READ_CONCURRENCY) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(objects.slice(offset, offset + MARKER_READ_CONCURRENCY).map(readMarker));
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      if (page.IsTruncated && (!continuationToken || seenTokens.has(continuationToken))) {
        throw new Error('Invalid dismissal listing continuation token');
      }
      seenTokens.add(continuationToken);
    } while (continuationToken);
  } catch (storageError) {
    log.error(`Failed to read Overview dismissals ${JSON.stringify(scope)}: ${storageError.message}`);
    return internalServerError(unavailableMessage);
  }
  return ok({
    dismissals: Object.fromEntries(SOURCES.map((source) => (
      [source, [...dismissals[source]].sort()]
    ))),
  }, { 'cache-control': 'private, no-store' });
}

/**
 * Persists an immutable dismissal event for one Overview focus recommendation.
 *
 * @param {object} context Request context.
 * @param {object} site Access-checked Site model.
 * @returns {Promise<Response>} 202 when stored (or already stored).
 */
export async function handleOverviewRecommendationFeedback(context, site) {
  const { data = {} } = context;
  if (!isPlainObject(data) || !hasOnlyFields(data, REQUEST_FIELDS)) {
    return badRequest('Request contains unsupported fields');
  }

  const {
    eventId,
    brandId,
    action,
    source,
    reason,
    note,
  } = data;
  if (typeof eventId !== 'string' || !PRODUCT_FEEDBACK_UUID_V4_RE.test(eventId)) {
    return badRequest('eventId must be a valid UUID');
  }
  if (!isValidUUID(brandId)) {
    return badRequest('brandId must be a valid UUID');
  }
  if (action !== 'dismiss') {
    return badRequest('action must be "dismiss"');
  }
  if (!SOURCES.includes(source)) {
    return badRequest('source must be "prompt_strategy", "brand_claim", or "opportunity"');
  }
  if (reason !== undefined && !REASONS.includes(reason)) {
    return badRequest('reason is not supported');
  }

  const normalizedNote = normalizeOptionalString(note, NOTE_MAX_LENGTH);
  if (normalizedNote.error) {
    return badRequest('note must be a string');
  }
  if (normalizedNote.tooLong) {
    return createResponse({
      message: `note exceeds the ${NOTE_MAX_LENGTH} character limit`,
    }, 413);
  }

  const recommendation = normalizeRecommendation(data.recommendation);
  if (!recommendation) {
    return badRequest('recommendation must be a valid normalized Overview card snapshot');
  }

  const storageError = validateProductFeedbackStorage(
    context,
    'Overview',
    'Overview feedback is temporarily unavailable',
  );
  if (storageError) {
    return storageError;
  }

  const { brand, error } = await resolveOverviewBrand(context, site, brandId, 'Overview feedback', 'Overview feedback is temporarily unavailable');
  if (error) {
    return error;
  }

  return storeProductFeedback(context, site, {
    eventId,
    brand,
    prefix: PRODUCT_FEEDBACK_PREFIX,
    recordFields: {
      surface: 'overview',
      feedbackScope: 'recommendation',
      action,
      source,
      ...(reason ? { reason } : {}),
      recommendation,
    },
    note: normalizedNote.value,
    redactRecordFields: true,
    markerMatches: (stored, expected) => stored.feedbackScope === 'recommendation'
      && stored.action === action
      && stored.source === source
      && stored.recommendation?.id === expected.recommendation.id,
    buildRecordKey: (record) => {
      const timestampKey = record.timestamp.replace(/[-:.TZ]/g, '');
      return `${PRODUCT_FEEDBACK_PREFIX}/recommendation/${record.action}/${record.source}/${record.tier}/${record.timestamp.slice(0, 10)}/${timestampKey}_${eventId}.json`;
    },
    afterPersist: (record) => persistDismissal(context, record),
    logName: 'Overview',
    metricName: 'overview_feedback',
    unavailableMessage: 'Overview feedback is temporarily unavailable',
    failureMessage: 'Unable to submit Overview feedback',
  });
}
