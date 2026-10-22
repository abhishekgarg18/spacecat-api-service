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
  badRequest, createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { scrubDeep } from '../../support/feedback-redaction.js';
import {
  PRODUCT_FEEDBACK_UUID_V4_RE,
  isPreconditionFailed,
  storeProductFeedback,
  validateProductFeedbackStorage,
} from '../../support/product-feedback.js';

// General "Send feedback" submissions from the top-bar feedback button. Stored
// like the other ABV product feedback (Brand Claims, Overview): one private,
// append-only JSON record per submission in the ABV learning-data S3 bucket,
// via the shared storeProductFeedback helper (server-derived tenant and tier,
// writer identity, redaction, idempotent on eventId). Each record is classified
// by the page and in-page tab it was sent from. An optional screenshot is
// stored as its own private object, in a folder per page, and the record
// references its key. The screenshot is written only after every check has
// passed and the event is reserved (the helper's afterPersist), so a rejected
// request never leaves an unreferenced image behind. Nothing here is published.
export const PRODUCT_FEEDBACK_PREFIX = 'product_feedback/general';
// Records live under `pages/<page>/` so a page key can never collide with the
// helper's `idempotency/` folder or with `screenshots/`.
export const PRODUCT_FEEDBACK_RECORDS_PREFIX = `${PRODUCT_FEEDBACK_PREFIX}/pages`;
export const PRODUCT_FEEDBACK_SCREENSHOTS_PREFIX = `${PRODUCT_FEEDBACK_PREFIX}/screenshots`;
const LOG_NAME = 'General';
const UNAVAILABLE_MESSAGE = 'Feedback is temporarily unavailable';
const FAILURE_MESSAGE = 'Unable to submit feedback';
export const PRODUCT_FEEDBACK_MESSAGE_MAX_LENGTH = 4000;
export const PRODUCT_FEEDBACK_PAGE_PATH_MAX_LENGTH = 300;
// Decoded screenshot cap. The UI downsizes and JPEG-encodes the selected area,
// so real submissions are far smaller; this bounds the JSON body well under the
// Lambda payload limit even with base64 overhead.
export const PRODUCT_FEEDBACK_SCREENSHOT_MAX_BYTES = 2 * 1024 * 1024;

// Only a same-app route path is accepted (no scheme, host, query or fragment).
// `=` and `+` are allowed because permalink segments carry standard base64.
const PAGE_PATH_RE = /^\/[\w\-./~%=+]*$/;
// Page classification sent by the UI: a stable route key, the page heading the
// user saw, and the key of the selected tab in each tab group (page order).
const PAGE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PAGE_TAB_RE = /^[A-Za-z0-9][\w-]{0,63}$/;
export const PRODUCT_FEEDBACK_PAGE_TITLE_MAX_LENGTH = 120;
export const PRODUCT_FEEDBACK_PAGE_TABS_MAX = 5;
// Feedback with no known page is filed under this page key.
const UNCLASSIFIED_PAGE = 'other';
// Whether the user had this brand selected, or the UI fell back to another of
// their brands (org-level pages): a fallback brand isn't the user's choice.
export const BRAND_SELECTIONS = ['selected', 'fallback'];
const SCREENSHOT_DATA_URL_RE = /^data:(image\/png|image\/jpeg);base64,([A-Za-z0-9+/]+={0,2})$/;
const SCREENSHOT_TYPES = {
  'image/png': { ext: 'png', magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  'image/jpeg': { ext: 'jpg', magic: [0xff, 0xd8, 0xff] },
};

/**
 * Decodes and validates a `data:image/(png|jpeg);base64,...` screenshot.
 *
 * @param {string} dataUrl
 * @returns {{ contentType: string, ext: string, bytes: Buffer }|{ error: string, status: number }}
 */
export function decodeScreenshot(dataUrl) {
  if (typeof dataUrl !== 'string') {
    return { error: 'screenshot must be a PNG or JPEG data URL', status: 400 };
  }
  // Reject before decoding: base64 is ~4/3 of the decoded size.
  if (dataUrl.length > Math.ceil(PRODUCT_FEEDBACK_SCREENSHOT_MAX_BYTES * (4 / 3)) + 64) {
    return { error: 'screenshot exceeds the supported size', status: 413 };
  }
  const match = SCREENSHOT_DATA_URL_RE.exec(dataUrl);
  if (!match) {
    return { error: 'screenshot must be a PNG or JPEG data URL', status: 400 };
  }
  const [, contentType, base64] = match;
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > PRODUCT_FEEDBACK_SCREENSHOT_MAX_BYTES) {
    return { error: 'screenshot exceeds the supported size', status: 413 };
  }
  const { ext, magic } = SCREENSHOT_TYPES[contentType];
  if (bytes.length < magic.length || magic.some((b, i) => bytes[i] !== b)) {
    return { error: 'screenshot content does not match its declared image type', status: 400 };
  }
  return { contentType, ext, bytes };
}

/**
 * Derives the page key from an app route path when the client didn't send one:
 * `/org/<id>/insights/brand-presence/...` -> `brand-presence`,
 * `/org/<id>/prompt-strategy` -> `prompt-strategy`.
 *
 * @param {string|undefined} pagePath
 * @returns {string} The key, or '' when it can't be derived.
 */
export function pageKeyFromPath(pagePath) {
  const segments = String(pagePath ?? '').split('/').filter(Boolean);
  let i = segments[0] === 'org' ? 2 : 0;
  if (segments[i] === 'insights') {
    i += 1;
  }
  const key = (segments[i] ?? '').toLowerCase();
  return PAGE_KEY_RE.test(key) ? key : '';
}

/**
 * Decodes every run of `%XX` escapes. A run that isn't valid UTF-8 still has its
 * ASCII escapes (e.g. `%40` for `@`) decoded; only the invalid bytes stay as-is.
 *
 * @param {string} value
 * @returns {string}
 */
function decodeEscapes(value) {
  return value.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run.replace(/%([0-7][0-9A-Fa-f])/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    }
  });
}

/**
 * Secret-scrubs the client-supplied page context. `pagePath` is scrubbed in its
 * decoded form (a %-encoded email or token would otherwise slip through) and is
 * only replaced when something was redacted. `page` is not scrubbed here: it is a
 * validated route key; the caller files a secret-shaped key under the
 * unclassified page (folder names sit outside record-level redaction).
 *
 * @param {{ pagePath?: string, pageTitle?: string, pageTabs?: string[] }} fields
 * @returns {{ pagePath?: string, pageTitle?: string, pageTabs?: string[], scrubHits: object }}
 */
export function scrubPageContext({ pagePath, pageTitle, pageTabs }) {
  const scrubHits = {};
  let cleanPath = pagePath;
  if (pagePath) {
    // Decode until stable, so a value encoded any number of times (e.g. `%2540`)
    // can't hide an email from the scrubber. Each run of escapes is decoded on
    // its own, so one malformed escape (`%zz`) doesn't stop the others decoding.
    // Every changing round shortens the string, so the loop always ends.
    let decoded = pagePath;
    for (let next = decodeEscapes(decoded); next !== decoded; next = decodeEscapes(decoded)) {
      decoded = next;
    }
    const before = Object.keys(scrubHits).length;
    const scrubbed = scrubDeep(decoded, scrubHits);
    // Re-encode a redacted path per segment, so the field keeps one (encoded) form.
    cleanPath = Object.keys(scrubHits).length > before
      ? scrubbed.split('/').map(encodeURIComponent).join('/')
      : pagePath;
  }
  const cleanTitle = pageTitle ? scrubDeep(pageTitle.trim(), scrubHits) : pageTitle;
  const cleanTabs = pageTabs?.map((tab) => scrubDeep(tab, scrubHits));
  return {
    pagePath: cleanPath, pageTitle: cleanTitle, pageTabs: cleanTabs, scrubHits,
  };
}

/**
 * Records a general product-feedback submission ("Send feedback") as one private
 * product-feedback record in the ABV learning-data bucket, with an optional
 * screenshot object. Tenant, tier and identity (submitter: IMS user id,
 * plus email when resolvable) are derived
 * server-side, and the message is redacted, by the shared helper.
 *
 * @param {object} context - Request context (dataAccess, env, log, s3, auth).
 * @param {object} site - The path brand's access-checked primary site.
 * @param {{ id: string, name: string }} brand - The path brand.
 * @returns {Promise<Response>} 202 when stored (or already stored).
 */
export async function handleProductFeedback(context, site, brand) {
  const {
    data = {}, env = {}, log, s3,
  } = context;
  const {
    eventId, brandSelection, message, pagePath, screenshot, page, pageTitle, pageTabs,
  } = data;

  if (typeof eventId !== 'string' || !PRODUCT_FEEDBACK_UUID_V4_RE.test(eventId)) {
    return badRequest('eventId must be a valid UUID');
  }
  if (brandSelection !== undefined && !BRAND_SELECTIONS.includes(brandSelection)) {
    return badRequest(`brandSelection must be one of: ${BRAND_SELECTIONS.join(', ')}`);
  }
  if (typeof message !== 'string' || !message.trim()) {
    return badRequest('message must be a non-empty string');
  }
  const trimmedMessage = message.trim();
  if (trimmedMessage.length > PRODUCT_FEEDBACK_MESSAGE_MAX_LENGTH) {
    return createResponse({
      message: `message exceeds the ${PRODUCT_FEEDBACK_MESSAGE_MAX_LENGTH} character limit`,
    }, 413);
  }
  if (pagePath !== undefined && (typeof pagePath !== 'string'
    || pagePath.length > PRODUCT_FEEDBACK_PAGE_PATH_MAX_LENGTH
    || !PAGE_PATH_RE.test(pagePath))) {
    return badRequest(`pagePath must be an app route path of at most ${PRODUCT_FEEDBACK_PAGE_PATH_MAX_LENGTH} characters`);
  }
  if (page !== undefined && (typeof page !== 'string' || !PAGE_KEY_RE.test(page))) {
    return badRequest('page must be a lowercase route key');
  }
  if (pageTitle !== undefined && (typeof pageTitle !== 'string' || !pageTitle.trim()
    || pageTitle.trim().length > PRODUCT_FEEDBACK_PAGE_TITLE_MAX_LENGTH)) {
    return badRequest(`pageTitle must be a non-empty string of at most ${PRODUCT_FEEDBACK_PAGE_TITLE_MAX_LENGTH} characters`);
  }
  if (pageTabs !== undefined && (!Array.isArray(pageTabs)
    || pageTabs.length > PRODUCT_FEEDBACK_PAGE_TABS_MAX
    || pageTabs.some((tab) => typeof tab !== 'string' || !PAGE_TAB_RE.test(tab)))) {
    return badRequest(`pageTabs must be at most ${PRODUCT_FEEDBACK_PAGE_TABS_MAX} tab keys`);
  }
  const pageKey = page ?? pageKeyFromPath(pagePath);
  // Scrub the page context first: the page key names the S3 folder, which
  // record-level redaction never reaches.
  const pageContext = scrubPageContext({ pagePath, pageTitle, pageTabs });
  let decodedScreenshot = null;
  if (screenshot !== undefined) {
    decodedScreenshot = decodeScreenshot(screenshot);
    if (decodedScreenshot.error) {
      return createResponse({ message: decodedScreenshot.error }, decodedScreenshot.status);
    }
  }

  const storageError = validateProductFeedbackStorage(context, LOG_NAME, UNAVAILABLE_MESSAGE);
  if (storageError) {
    return storageError;
  }

  const organizationId = site.getOrganizationId();
  const siteId = site.getId();

  // If the scrubber changed the client-supplied page key, file it under the
  // unclassified page instead (a key is folder-scoped, outside record redaction).
  const scrubbedPageKey = pageKey ? scrubDeep(pageKey, pageContext.scrubHits) : pageKey;
  const pageFolder = (pageKey && scrubbedPageKey !== pageKey)
    ? UNCLASSIFIED_PAGE
    : (pageKey || UNCLASSIFIED_PAGE);
  const screenshotRef = decodedScreenshot ? {
    key: `${PRODUCT_FEEDBACK_SCREENSHOTS_PREFIX}/${pageFolder}/${eventId}.${decodedScreenshot.ext}`,
    contentType: decodedScreenshot.contentType,
    bytes: decodedScreenshot.bytes.length,
    sha256: createHash('sha256').update(decodedScreenshot.bytes).digest('hex'),
  } : null;

  if (Object.keys(pageContext.scrubHits).length > 0) {
    log.info(`product_feedback.scrub_hit_total ${JSON.stringify(pageContext.scrubHits)} event=${eventId} field=page`);
  }

  // Runs only after the helper has passed every check (org, tier, identity,
  // idempotency marker) and stored the record. A failed upload returns 500 and
  // a retry with the same eventId writes it; the same key makes that a no-op
  // once stored.
  const putScreenshot = async (record) => {
    if (!record.screenshot) {
      return;
    }
    try {
      await s3.s3Client.send(new s3.PutObjectCommand({
        Bucket: env.ABV_LEARNING_DATA_BUCKET,
        Key: record.screenshot.key,
        Body: decodedScreenshot.bytes,
        ContentType: record.screenshot.contentType,
        ...(env.AWS_ENDPOINT_URL_S3 ? {} : { ServerSideEncryption: 'AES256' }),
        IfNoneMatch: '*',
      }));
    } catch (error) {
      if (!isPreconditionFailed(error)) {
        log.error(`Failed to store product feedback screenshot event=${eventId} org=${organizationId} site=${siteId}: ${error.message}`);
        throw error;
      }
    }
  };

  return storeProductFeedback(context, site, {
    eventId,
    brand,
    // Brand-scoped route (like Overview): a primary-site reassignment between a
    // submission and its retry shouldn't turn the retry's 202 into a 500.
    siteScopedIdentity: false,
    prefix: PRODUCT_FEEDBACK_PREFIX,
    recordFields: {
      surface: 'general',
      entryPoint: 'top_bar',
      ...(brandSelection ? { brandSelection } : {}),
      page: pageFolder,
      ...(pageContext.pagePath ? { pagePath: pageContext.pagePath } : {}),
      ...(pageContext.pageTitle ? { pageTitle: pageContext.pageTitle } : {}),
      ...(pageContext.pageTabs?.length ? { pageTabs: pageContext.pageTabs } : {}),
      ...(screenshotRef ? { screenshot: screenshotRef } : {}),
    },
    note: trimmedMessage,
    // A reused eventId must carry the same message and screenshot as the
    // stored record; anything else is a different submission, not a retry.
    markerMatches: (stored, expected) => stored.note === expected.note
      && (stored.screenshot?.key ?? null) === (screenshotRef?.key ?? null)
      && stored.screenshot?.sha256 === screenshotRef?.sha256,
    buildRecordKey: (record) => {
      const timestampKey = record.timestamp.replace(/[-:.TZ]/g, '');
      return `${PRODUCT_FEEDBACK_RECORDS_PREFIX}/${record.page}/${record.tier}/${record.timestamp.slice(0, 10)}/${timestampKey}_${record.id}.json`;
    },
    afterPersist: putScreenshot,
    logName: LOG_NAME,
    metricName: 'product_feedback',
    unavailableMessage: UNAVAILABLE_MESSAGE,
    failureMessage: FAILURE_MESSAGE,
  });
}
