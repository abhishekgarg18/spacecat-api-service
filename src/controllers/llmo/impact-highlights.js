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

import { gunzipSync } from 'zlib';
import {
  badRequest, createResponse, internalServerError, notFound,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { cachedOk } from '../../support/cached-response.js';
import { dateToIsoWeek, getWeekDateRange, isValidIsoWeek } from '../../support/elements/week-utils.js';
import { emitMetric, resolveEnvironment } from '../../support/metrics-emf.js';
import { isValidLocale } from '../../utils/validations.js';
import { authorizeExplicitBrand } from './brand-claims.js';

// Mirrors DRS `impact_highlights_models.py` (SERVED_PREFIX, filenames, locale redirects).
const SERVED_PREFIX = 'impact-highlights/v1';
const MANIFEST_FILENAME = 'manifest.json';
const ENGLISH_FILENAME = 'highlights.json.gz';
const ENGLISH_LOCALE = 'en_us';
// The UI's react-intl redirect table, lowercased into isValidLocale's form. Applied at
// the serve boundary too, because nothing else makes `fr_ca` find the `fr_fr` sibling.
// Two other copies must change with it: ARTIFACT_LOCALE_REDIRECTS in the UI's
// impactHighlightsArtifact.ts and LOCALE_REDIRECTS in DRS impact_highlights_models.py.
const LOCALE_REDIRECTS = {
  fr_ca: 'fr_fr',
  es_mx: 'es_es',
  es_419: 'es_es',
  pt_pt: 'pt_br',
};
// Manifest schema versions this route can read. Any other version is skipped like a
// folder without a manifest, so a producer upgrade can never be misread. Version 2 only
// adds the artifact's optional `external_event` (Card B, LLMO-8438).
const SUPPORTED_SCHEMA_VERSIONS = new Set([1, 2]);
// The manifest statuses DRS writes (ManifestStatus).
const SERVABLE_STATUSES = new Set(['ok', 'partial', 'empty']);
// Bounds how many week folders are probed for a manifest. A folder without one is an
// interrupted run; beyond a few of those the result would be too stale to render anyway.
const MAX_WEEK_PROBES = 4;
// Fixed in the plan (§10) so the UI and the route cannot pick different numbers.
const MAX_FRESH_WEEKS_BEHIND = 2;
const MS_PER_WEEK = 7 * 24 * 60 * 60 * 1000;
// An artifact is under 2 KB gzipped; the cap stops a corrupt or hostile gzip from
// inflating unbounded, far below Lambda's 6 MB response limit. It bounds the compressed
// download too.
const MAX_ARTIFACT_BYTES = 512 * 1024;
// A manifest is a few hundred bytes of plain JSON.
const MAX_MANIFEST_BYTES = 256 * 1024;
// Caps each producer-supplied value echoed into a log line.
const MAX_LOGGED_VALUE_LENGTH = 100;
const METRIC_NAMESPACE = 'Mysticat/ImpactHighlights';
// Bounds each S3 call (and the read of its body). The shared client sets no timeout, and
// a request makes up to about 11 serial calls against the UI's 5 s budget; a call that
// hangs fails the request with 500, which the UI answers by computing the card live.
const S3_CALL_TIMEOUT_MS = 1500;

const sitePrefix = (imsOrgId, brandId, siteId) => `${SERVED_PREFIX}/${imsOrgId}/${brandId}/${siteId}/`;
const siblingFilename = (locale) => `highlights.${locale}.json.gz`;

const forLog = (value) => String(JSON.stringify(value)).slice(0, MAX_LOGGED_VALUE_LENGTH);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The `external_event` fields the UI reads (OverviewDataService's
// toImpactHighlightsExternalEvent). The producer's diagnostics (`weeks`, `prompt_sha256`,
// `prompt_upstream_sha`, `model`) stay in S3 and are not part of the API.
const EXTERNAL_EVENT_FIELDS = ['identity', 'identity_version', 'event_key', 'event', 'result'];
const EXTERNAL_EVENT_SOURCE_FIELDS = [
  'source', 'site_id', 'org_id', 'section', 'start', 'end', 'message', 'tooltip',
];

const pickDefined = (object, fields) => Object.fromEntries(
  fields.filter((field) => object[field] !== undefined).map((field) => [field, object[field]]),
);

/**
 * Card B (schema version 2) projected to the fields the UI reads, or null when the artifact
 * has none. `result` is passed whole: the UI revalidates it like a live result.
 */
function toExternalEvent(manifest, artifact) {
  const stored = artifact.external_event;
  if (manifest.schema_version < 2 || !isPlainObject(stored) || !hasText(stored.identity)
    || !isPlainObject(stored.event) || !isPlainObject(stored.result)) {
    return null;
  }
  return {
    ...pickDefined(stored, EXTERNAL_EVENT_FIELDS),
    event: pickDefined(stored.event, EXTERNAL_EVENT_SOURCE_FIELDS),
  };
}

const isNotFoundError = (err) => ['NoSuchKey', 'NotFound'].includes(err?.name)
  || err?.$metadata?.httpStatusCode === 404;
const isForbiddenError = (err) => err?.name === 'AccessDenied'
  || err?.$metadata?.httpStatusCode === 403;

const sendCommand = (reader, command) => reader.s3Client.send(
  command,
  { abortSignal: AbortSignal.timeout(S3_CALL_TIMEOUT_MS) },
);

/** Collects `pick(page)` across every page of a delimited ListObjectsV2. */
async function paginate(reader, input, pick) {
  const items = [];
  let ContinuationToken;
  do {
    // eslint-disable-next-line no-await-in-loop
    const page = await sendCommand(reader, new ListObjectsV2Command({
      Bucket: reader.bucket, Delimiter: '/', ...input, ContinuationToken,
    }));
    items.push(...pick(page));
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return items;
}

/**
 * Filenames directly under `folder`. Existence is decided by listing, not by a GET 404:
 * the cross-account grant conditions s3:ListBucket on `s3:prefix`, which a GetObject
 * request does not carry, so S3 answers a missing key with 403, not 404.
 */
async function listFilenames(reader, folder) {
  return new Set(await paginate(
    reader,
    { Prefix: folder },
    (page) => (page.Contents || []).map(({ Key }) => Key.slice(folder.length)),
  ));
}

/** Whether `key` is in a fresh listing of its folder. */
async function isListed(reader, key) {
  const folder = key.slice(0, key.lastIndexOf('/') + 1);
  return (await listFilenames(reader, folder)).has(key.slice(folder.length));
}

/** Week folders under the brand-scoped site prefix, newest first. */
async function listWeeks(reader, prefix) {
  const folders = await paginate(
    reader,
    { Prefix: prefix },
    (page) => (page.CommonPrefixes || []).map(({ Prefix }) => Prefix.slice(prefix.length).replace(/\/$/, '')),
  );
  return folders.filter(isValidIsoWeek).sort().reverse();
}

/**
 * GETs a listed `key` and returns its bytes, or null (with a warning) if it has
 * vanished since the listing or is larger than `maxBytes`. Other faults are rethrown.
 *
 * A re-run can delete the key between the listing and the GET, and for a missing key
 * the cross-account grant answers 403 AccessDenied rather than 404 (see listFilenames).
 * A 403 is therefore taken as "vanished" only if a fresh listing no longer shows the
 * key; otherwise the read really is denied, which must surface as an error, not a 404.
 */
async function getObjectBytes(reader, key, maxBytes) {
  const { bucket, log } = reader;
  let response;
  try {
    response = await sendCommand(reader, new GetObjectCommand({ Bucket: bucket, Key: key }));
  } catch (err) {
    if (isNotFoundError(err) || (isForbiddenError(err) && !(await isListed(reader, key)))) {
      log.warn(`Impact highlights: listed key ${key} vanished before its GET (${err.name})`);
      reader.onVanished();
      return null;
    }
    throw err;
  }
  const oversize = (size) => {
    log.warn(`Impact highlights: skipping ${key}, ${size} bytes exceeds the ${maxBytes}-byte cap`);
    return null;
  };
  if (response.ContentLength > maxBytes) {
    // Not read, so release the connection.
    response.Body?.destroy?.();
    return oversize(response.ContentLength);
  }
  const bytes = Buffer.from(await response.Body.transformToByteArray());
  // ContentLength can be absent, so the bytes read are checked too.
  return bytes.length > maxBytes ? oversize(bytes.length) : bytes;
}

/**
 * Parses a manifest, or returns null (with a warning) if it is unparseable, not an
 * object, or of an unsupported schema_version or status: its folder is then skipped
 * like one without a manifest.
 */
function parseManifest(bytes, folder, log) {
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf-8'));
  } catch (err) {
    log.warn(`Impact highlights: skipping ${folder}, unreadable manifest: ${err.message}`);
    return null;
  }
  if (!isPlainObject(manifest)) {
    log.warn(`Impact highlights: skipping ${folder}, manifest is not an object`);
    return null;
  }
  if (!SUPPORTED_SCHEMA_VERSIONS.has(manifest.schema_version)) {
    log.warn(`Impact highlights: skipping ${folder}, unsupported schema_version ${manifest.schema_version}`);
    return null;
  }
  if (!SERVABLE_STATUSES.has(manifest.status)) {
    log.warn(`Impact highlights: skipping ${folder}, unknown status ${forLog(manifest.status)}`);
    return null;
  }
  return manifest;
}

/**
 * Gunzips and parses an artifact, or returns null (with a warning) if it is corrupt,
 * inflates past MAX_ARTIFACT_BYTES, or is not a JSON object with a `cards` array (and
 * an `evaluated_dates` array, if present). A missing `cards` is a producer fault, not
 * an empty run, so it is never served as one.
 */
function decodeArtifact(bytes, key, log) {
  try {
    const artifact = JSON.parse(gunzipSync(bytes, { maxOutputLength: MAX_ARTIFACT_BYTES }).toString('utf-8'));
    if (!isPlainObject(artifact)) {
      log.warn(`Impact highlights: ${key} is not a JSON object`);
    } else if (!Array.isArray(artifact.cards)
      || (artifact.evaluated_dates !== undefined && !Array.isArray(artifact.evaluated_dates))) {
      log.warn(`Impact highlights: ${key} has no cards array or a malformed evaluated_dates`);
    } else {
      return artifact;
    }
  } catch (err) {
    log.warn(`Impact highlights: unreadable artifact ${key}: ${err.message}`);
  }
  return null;
}

function weeksBehind(runWeek, now) {
  const current = getWeekDateRange(dateToIsoWeek(now.toISOString().slice(0, 10)));
  const run = getWeekDateRange(runWeek);
  const diff = Date.parse(current.startDate) - Date.parse(run.startDate);
  return Math.max(0, Math.round(diff / MS_PER_WEEK));
}

/**
 * Validates the caller's query. Every input lands in an S3 key, so each is checked
 * before anything else runs.
 * @returns {{ error: Response } | { brandId: string, requestedLocale: string, week?: string }}
 */
function parseParams(data) {
  const { brandId, locale, week } = data || {};
  if (!hasText(brandId) || !isValidUUID(brandId)) {
    return { error: badRequest('brandId is required and must be a UUID') };
  }
  const invalidLocale = { error: badRequest('Invalid locale parameter: expected e.g. ja_jp') };
  let requestedLocale = ENGLISH_LOCALE;
  if (locale !== undefined && typeof locale !== 'string') {
    return invalidLocale;
  }
  if (hasText(locale)) {
    // Redirected first: `es_419` fails the shape check but is a supported UI locale.
    requestedLocale = Object.hasOwn(LOCALE_REDIRECTS, locale) ? LOCALE_REDIRECTS[locale] : locale;
    if (!isValidLocale(requestedLocale)) {
      return invalidLocale;
    }
  }
  if (week !== undefined && !isValidIsoWeek(week)) {
    return { error: badRequest('Invalid week parameter: expected YYYY-Www format') };
  }
  return { brandId: brandId.toLowerCase(), requestedLocale, week };
}

/**
 * Resolves the run to serve: its week, manifest and artifact. "Newest" is the greatest
 * week with a readable `manifest.json` — the producer writes it LAST and a re-run
 * deletes it first — never the greatest folder, which an interrupted run can leave
 * without one. `artifact` is null if the run has no readable English artifact.
 * @returns {Promise<object|null>} null when no candidate week has a readable manifest
 *   whose artifact belongs to the same run.
 */
async function resolveRun(reader, prefix, week, requestedLocale) {
  const { log } = reader;
  const candidates = week ? [week] : (await listWeeks(reader, prefix)).slice(0, MAX_WEEK_PROBES);
  for (const runWeek of candidates) {
    const folder = `${prefix}${runWeek}/`;
    // eslint-disable-next-line no-await-in-loop
    const files = await listFilenames(reader, folder);
    // The GET returns null if a re-run deleted the manifest after the listing, or if
    // it is oversized; either way the folder is skipped.
    const manifestBytes = files.has(MANIFEST_FILENAME)
      // eslint-disable-next-line no-await-in-loop
      ? await getObjectBytes(reader, `${folder}${MANIFEST_FILENAME}`, MAX_MANIFEST_BYTES)
      : null;
    const manifest = manifestBytes && parseManifest(manifestBytes, folder, log);
    if (!manifest) {
      // eslint-disable-next-line no-continue
      continue;
    }
    const readArtifact = async (filename) => {
      if (!files.has(filename)) {
        return null;
      }
      const key = `${folder}${filename}`;
      const bytes = await getObjectBytes(reader, key, MAX_ARTIFACT_BYTES);
      return bytes && decodeArtifact(bytes, key, log);
    };
    let artifact = null;
    let servedLocale = ENGLISH_LOCALE;
    // A sibling is served only if this run wrote it: a file the manifest does not
    // list is a leftover from an earlier run of the same week.
    const written = Array.isArray(manifest.locales_written) ? manifest.locales_written : [];
    if (requestedLocale !== ENGLISH_LOCALE && written.includes(requestedLocale)) {
      // eslint-disable-next-line no-await-in-loop
      artifact = await readArtifact(siblingFilename(requestedLocale));
      servedLocale = artifact ? requestedLocale : ENGLISH_LOCALE;
    }
    if (!artifact) {
      // eslint-disable-next-line no-await-in-loop
      artifact = await readArtifact(ENGLISH_FILENAME);
    }
    // A re-run deletes the manifest, overwrites the artifacts, then writes a new
    // manifest (artifacts are never deleted). A request that read the old manifest can
    // GET a new artifact; every file of one run shares generated_at, so a mismatch
    // means the week is mid-rewrite and is skipped like one without a manifest.
    if (artifact && artifact.generated_at !== manifest.generated_at) {
      log.warn(`Impact highlights: skipping ${folder}, artifact generated_at ${forLog(artifact.generated_at)} is not the manifest's ${forLog(manifest.generated_at)}`);
      // eslint-disable-next-line no-continue
      continue;
    }
    return {
      runWeek, folder, manifest, artifact, servedLocale,
    };
  }
  return null;
}

/** The response body. Only fields the UI reads or that describe the run are passed. */
function toBody(run, {
  brandId, requestedLocale, servedLocale, behind, cards, externalEvent,
}) {
  const { runWeek, manifest, artifact } = run;
  return {
    schema_version: manifest.schema_version,
    status: manifest.status,
    run_week: runWeek,
    generated_at: manifest.generated_at,
    weeks_behind: behind,
    brand_id: brandId,
    requested_locale: requestedLocale,
    served_locale: servedLocale,
    evaluated_dates: artifact.evaluated_dates || [],
    cards,
    ...(externalEvent && { external_event: externalEvent }),
  };
}

/**
 * Serves the weekly DRS impact-highlights artifact for one (site, brand, locale).
 *
 * Key: `impact-highlights/v1/{imsOrgId}/{brandId}/{siteId}/{YYYY-Www}/…` in the DRS
 * results bucket (`DRS_RESULTS_BUCKET`). The IMS org is resolved from the site and
 * never accepted from the request; the brand must be linked to the site and, under
 * FACS, viewable by the caller. A missing localized sibling is served as English with
 * `served_locale !== requested_locale`, which the UI treats as a miss. The artifact's
 * optional `external_event` (Card B, schema version 2) is projected to the fields the UI reads.
 *
 * @param {object} context - Request context (log, env, s3, dataAccess, data, params).
 * @param {object} site - The site the route addresses; the caller's access to it was
 *   checked by getSiteAndValidateLlmo.
 * @param {Date} [now] - The clock `weeks_behind` is measured against.
 * @returns {Promise<Response>}
 */
export async function handleImpactHighlights(context, site, now = new Date()) {
  const {
    log, env = {}, s3, dataAccess,
  } = context;
  const siteId = site.getId();

  const params = parseParams(context.data);
  if (params.error) {
    return params.error;
  }
  const { brandId, requestedLocale, week } = params;

  const { denied } = await authorizeExplicitBrand(context, site, brandId, 'Impact highlights');
  if (denied) {
    return denied;
  }

  const metricOptions = { environment: resolveEnvironment(env), namespace: METRIC_NAMESPACE };
  // Exactly one per request that reaches storage (after validation and authorization).
  const record = (outcome) => emitMetric(
    { name: 'ImpactHighlightsRequest', dimensions: { Outcome: outcome } },
    metricOptions,
  );

  // Checked only after authorization, so an unauthorized caller learns nothing of it.
  const bucket = env.DRS_RESULTS_BUCKET;
  if (!hasText(bucket) || !s3?.s3Client) {
    log.warn('Impact highlights: DRS_RESULTS_BUCKET or the S3 client is not configured');
    record('unconfigured');
    return createResponse({ message: 'Impact highlights storage is not configured' }, 503);
  }

  try {
    const organization = await dataAccess.Organization.findById(site.getOrganizationId());
    const imsOrgId = organization?.getImsOrgId?.();
    if (!hasText(imsOrgId)) {
      log.error(`Impact highlights: site ${siteId} has no IMS org`);
      record('error');
      return internalServerError('Unable to resolve the site organization');
    }

    const reader = {
      s3Client: s3.s3Client,
      bucket,
      log,
      // Per vanished key, on its own metric so the request Outcome stays one per request.
      onVanished: () => emitMetric(
        { name: 'ImpactHighlightsObjectRead', dimensions: { Outcome: 'vanished' } },
        metricOptions,
      ),
    };
    const prefix = sitePrefix(imsOrgId, brandId, siteId);
    const run = await resolveRun(reader, prefix, week, requestedLocale);
    if (!run) {
      record('not_found');
      return notFound('No impact highlights for this site and brand');
    }
    const {
      runWeek, folder, manifest, artifact,
    } = run;
    if (!artifact) {
      // The manifest is written after every card file and the producer never deletes
      // an artifact, so this is a broken run, not a race with a re-run.
      log.error(`Impact highlights: ${folder} has a manifest but no readable English artifact`);
      record('error');
      return internalServerError('Impact highlights artifact is incomplete');
    }

    // Brand, site, week and locale are key segments, so a disagreement means the producer
    // mis-filed the artifact. Never serve it: it would show one brand's claims to another.
    if (manifest.brand_id !== brandId || manifest.run_week !== runWeek
      || artifact.brand_id !== brandId || artifact.site_id !== siteId
      || artifact.locale !== run.servedLocale) {
      log.error(`Impact highlights: mis-filed artifact at ${folder} (manifest brand ${forLog(manifest.brand_id)}, manifest week ${forLog(manifest.run_week)}, artifact brand ${forLog(artifact.brand_id)}, site ${forLog(artifact.site_id)}, locale ${forLog(artifact.locale)})`);
      record('error');
      return internalServerError('Impact highlights artifact does not match the request');
    }

    const { cards } = artifact;
    let externalEvent = toExternalEvent(manifest, artifact);
    let { servedLocale } = run;
    // With no cards, English served for another locale would cost the UI a Card A hit for
    // Card B's prose alone, so the requested locale is served without Card B (the UI then
    // generates Card B live). DRS writes every sibling of a zero-card run, so this only
    // happens when a listed sibling is unreadable.
    if (cards.length === 0 && servedLocale !== requestedLocale) {
      servedLocale = requestedLocale;
      externalEvent = null;
    }
    const behind = weeksBehind(runWeek, now);
    const stale = behind > MAX_FRESH_WEEKS_BEHIND;

    // Outcome keeps its original precedence (locale_fallback over stale) for continuity;
    // staleness of every served response is counted separately.
    let outcome = 'served';
    if (servedLocale !== requestedLocale) {
      outcome = 'locale_fallback';
    } else if (stale) {
      outcome = 'stale';
    }
    emitMetric(
      { name: 'ImpactHighlightsServed', dimensions: { Freshness: stale ? 'stale' : 'fresh' } },
      metricOptions,
    );
    record(outcome);
    log.info(`Impact highlights for site ${siteId}, brand ${brandId}: week ${runWeek}, ${cards.length} card(s), locale ${servedLocale}/${requestedLocale}, ${behind} week(s) behind, card B ${externalEvent ? 'yes' : 'no'}`);

    return cachedOk(toBody(run, {
      brandId, requestedLocale, servedLocale, behind, cards, externalEvent,
    }));
  } catch (err) {
    log.error(`Impact highlights failed for site ${siteId}, brand ${brandId}: ${err.name}: ${err.message}`);
    record('error');
    return internalServerError('Failed to load impact highlights');
  }
}
