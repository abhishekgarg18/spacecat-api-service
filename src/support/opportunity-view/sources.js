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

/**
 * Native source adapters for the lean Opportunity views. The impure boundary: every read here
 * re-asserts its own native site access, FACS collection scope and S2S capability before touching
 * a model, sheet or bucket. Access to the outer detail item is not access to a source route, so
 * each loader authorizes from scratch. (The many daily sheet reads of one citations source share a
 * single decision per sheet route shape, see `createSheetReader`.)
 *
 * Two entry points, both returning the smallest internal shape the pure builders need:
 *   - `loadViewSources(context, input)` loads only the extras a raw opportunity type consumes
 *     (prerender overlays and experiments, commerce config, summarization citations/experiments) as
 *     `{ values, states }`, where `states` is one of `ok` / `unavailable` / `not-authorized`.
 *   - `loadAgenticHits(context, input, urls)` looks up the last four whole weeks of Agentic hits
 *     for already-collected row URLs as `{ value: Map|null, state }`.
 * A third, `startEdgeDeployedScan`, lets a caller start the prerender edge-deployed scan, which
 * needs only the site, while it is still reading the suggestion feed.
 *
 * A healthy empty read is distinct from a failure: an empty Map / known value with state `ok`
 * means "no hits / nothing deployed", whereas a `null` value with `unavailable`/`not-authorized`
 * means the source could not be read and the builder must not treat it as a known zero. Invalid
 * query values that only a native read can reject (storeView, category, region) throw an error
 * carrying `status: 400`; the caller surfaces that as a 400, never a degraded 503.
 */

import { GetObjectCommand } from '@aws-sdk/client-s3';
import { facsWrapper, normalizeImsOrgId } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { resolveRouteCapability } from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/route-utils.js';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import { hasText, llmoConfig } from '@adobe-aem-sites/spacecat-shared-utils';
import { parse } from 'tldts';
import AccessControlUtil from '../access-control-util.js';
import routeFacsCapabilities from '../../routes/facs-capabilities.js';
import routeRequiredCapabilities from '../../routes/required-capabilities.js';
import { secondaryResolvers } from '../facs-secondary-resolvers.js';
import { compositeResolvers, filterOpportunitiesByFacsComposite } from '../facs-composite-resolvers.js';
import { queryLlmoFiles } from '../../controllers/llmo/llmo-query-handler.js';
import { isHlxSheetDataBlocked } from '../hlx-pg-migration.js';
import { rotatingPostgrest, shouldRotate } from '../../controllers/llmo/traffic-rotation.js';
import { mapBounded, startEarly, unwrapEarly } from './bounded-concurrency.js';
import {
  bareHost,
  extractHostFromUrl,
  normalizeOpportunityUrlPath,
  normalizeSourceUrl,
  pathLookupKey,
  toHostUrlPath,
  logSafe,
  CITATIONS_INPUT,
  CITATIONS_OPTIONS_INPUT,
} from './utils.js';

/*
 * The entitlement check's own denial types (`access-control-util.js`). Both classes set `name` in
 * their constructor so a handler can tell a denial from an infrastructure failure without reading
 * message text; `failureState` explains why the name and not `instanceof`.
 */
export const DENIAL_ERROR_NAMES = Object.freeze([
  'UnauthorizedProductError',
  'EntitlementDenialError',
]);

/** The three lean source outcomes. Timeouts and malformed payloads collapse into `unavailable`. */
export const SOURCE_STATES = Object.freeze({
  OK: 'ok',
  UNAVAILABLE: 'unavailable',
  NOT_AUTHORIZED: 'not-authorized',
});

/** Which native extras each raw opportunity type consumes; every other type loads nothing. */
const EXTRAS_BY_TYPE = Object.freeze({
  prerender: Object.freeze([
    'edgeDeployedUrls', 'deployedPrerenderUrls', 'prerenderStatus', 'geoExperiments',
  ]),
  'commerce-product-page-enrichment': Object.freeze(['commerceConfig']),
  'commerce-product-catalog-enrichment': Object.freeze(['commerceConfig']),
  summarization: Object.freeze(['citationsSheet', 'geoExperiments']),
});

/*
 * The native route each read re-asserts. They are constants rather than inline literals because
 * a rename on the real route would otherwise leave a stale string here that silently resolves to
 * no capability, which for an S2S caller means no capability check at all. `SOURCE_ROUTES` below
 * exports them so the binding test checks the same strings the reads use.
 */
const ROUTE_SUGGESTIONS = (opportunityId) => `opportunities/${opportunityId}/suggestions`;
const ROUTE_EDGE_DEPLOYED_URLS = 'edge-deployed-urls';
const ROUTE_LLMO_DATA = (filePath) => `llmo/data/${filePath}`;
const ROUTE_FILES = 'files';
const ROUTE_LLMO_CONFIG = 'llmo/config';
const ROUTE_GEO_EXPERIMENTS = 'geo-experiments';
const ROUTE_AGENTIC_HITS = 'agentic-traffic/hits-by-urls';

/** Every `[method, path]` this module re-asserts, for the route-binding test. */
export const SOURCE_ROUTES = Object.freeze([
  Object.freeze(['GET', ROUTE_SUGGESTIONS(':opportunityId')]),
  Object.freeze(['GET', ROUTE_EDGE_DEPLOYED_URLS]),
  // All three sheet path lengths the citations reads use: the index, a per-sheet file, and a
  // per-week file. They are separate entries in both capability maps, so one is not proof of
  // the others.
  Object.freeze(['GET', ROUTE_LLMO_DATA('query-index.json')]),
  Object.freeze(['GET', ROUTE_LLMO_DATA('citations/query-index.json')]),
  Object.freeze(['GET', ROUTE_LLMO_DATA('citations/w40-2026/query-index.json')]),
  Object.freeze(['GET', ROUTE_FILES]),
  Object.freeze(['GET', ROUTE_LLMO_CONFIG]),
  Object.freeze(['GET', ROUTE_GEO_EXPERIMENTS]),
  Object.freeze(['POST', ROUTE_AGENTIC_HITS]),
]);

const SUMMARIZATION_GA_FLAG = 'FT_LLMO-7079';
// `error.reason` of an expected degradation: logged at info, because it is not an incident.
const PG_MIGRATED_REASON = 'pg-migrated';
const SHEET_LIMIT = 10000000; // Native queryLlmoFiles default; never silently truncate a sheet.
const URL_MEMO_CAP = 100000; // Entries per URL memo; past it a URL is computed and not stored.
// Daily sheet reads in flight at once. Each holds the compressed body, the decompressed bytes and
// the parsed graph (about 25 MB measured, budgeted at 60 MB) in a 4 GB function.
const CITATION_READ_CONCURRENCY = 6;
const AGENTIC_HITS_RPC = 'rpc_agentic_hits_for_urls';
const AGENTIC_HITS_BATCH_SIZE = 2000; // `useOpportunityAgenticHitsPerUrl.ts`: URLs per request.
// Hits RPCs in flight at once: a prerender view of about 5,000 URLs is three batches, all together.
const AGENTIC_HITS_CONCURRENCY = 3;
const AGENTIC_DATASET = 'agentic';
const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOW_DAYS = 28;
const DECIMAL_COUNT = /^(0|[1-9]\d*)$/;
const JWT_ERROR_CODE = /^PGRST30\d$/;
const KEY_SEPARATOR = '\u001f';
const PLATFORM_FILES = Object.freeze({
  openai: 'all',
  chatgpt: 'chatgpt',
  'google-ai-overview': 'google-ai-overviews',
  'google-ai-mode': 'ai-mode',
  gemini: 'gemini',
  perplexity: 'perplexity',
  copilot: 'copilot',
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isIdentifier(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Deep copy to a prototype-free plain structure; config returned to callers is never live. */
function inertCopy(value) {
  if (Array.isArray(value)) {
    return value.map(inertCopy);
  }
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, inertCopy(item)]));
  }
  return value;
}

/** An own data property read without running accessor code (proxy/getter safe); else undefined. */
function ownValue(object, key) {
  if (!isPlainObject(object)) {
    return undefined;
  }
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function sourceError(state, message) {
  const error = new Error(message);
  error.sourceState = state;
  return error;
}

/** The citations sheets of this site are served from Postgres, so there is nothing to read. */
function pgMigratedError() {
  const error = sourceError(SOURCE_STATES.UNAVAILABLE, 'Citations sheets are served from Postgres for this site');
  error.reason = PG_MIGRATED_REASON;
  return error;
}

/**
 * The adapter-owned prerender join: match a normalized-key external overlay against each visible
 * suggestion's url, and re-key the matches by the EXACT raw suggestion url (what the pure builder
 * carries on its rows). Un-matched external entries are dropped; the first visible url wins.
 */
function joinVisibleUrls(external, suggestions) {
  const result = new Map();
  (Array.isArray(suggestions) ? suggestions : []).forEach((suggestion) => {
    const rawUrl = isPlainObject(suggestion) ? suggestion.data?.url : undefined;
    if (!hasText(rawUrl) || result.has(rawUrl)) {
      return;
    }
    const value = external.get(normalizeSourceUrl(rawUrl));
    if (value !== undefined) {
      result.set(rawUrl, value);
    }
  });
  return result;
}

function invalidQuery(parameter) {
  const error = new Error(`Invalid source query parameter: ${parameter}`);
  error.status = 400;
  error.parameter = parameter;
  return error;
}

/**
 * Classify a thrown source failure. Only a denial of THIS CALLER counts as `not-authorized`,
 * because that is what fails the whole view closed with a 403.
 *
 * The three places that can deny a caller say so explicitly, by tagging `sourceState`:
 * `sourceScope` (the source route's FACS and S2S capability), `assertSiteAccess` (site
 * membership and the product entitlement), and the entitlement check's own typed errors.
 * Everything else here runs on the SERVICE's own credentials, so a 401, a 403, an S3
 * `AccessDenied` or a Postgres `42501` from one of those reads is a revoked key or an IAM
 * regression: an outage, not an answer about the caller. Classifying those as a denial made an
 * operational failure 403 every view that read the source, which is both the wrong status and
 * invisible to error alerting. (The per-caller agentic-hits path has its own classifier,
 * `responseErrorState`, where a caller-scoped 42501 or JWT error IS a denial.)
 */
function failureState(error) {
  if (error.sourceState) {
    return error.sourceState;
  }
  // Classified by TYPE, not by message. This used to match two denial MESSAGES, on the belief
  // that `validateEntitlement` typed only one of its denials. That is no longer true: it throws
  // `EntitlementDenialError` for the missing-entitlement, unset-tier and missing-enrollment cases
  // and `UnauthorizedProductError` for the customer-visible-tier check, so all four are typed. The
  // unset-tier message matched neither string this used to look for, so an org with no tier read a
  // degraded 200 instead of the 403 the contract promises. Message matching will always be one
  // upstream string away from repeating that.
  //
  // On `name` rather than `instanceof`: both classes set `name` in their constructor for exactly
  // this purpose, and the name survives a duplicated module graph (the esbuild deploy bundle, or
  // esmock in tests) where `instanceof` silently stops matching.
  if (DENIAL_ERROR_NAMES.includes(error.name)) {
    return SOURCE_STATES.NOT_AUTHORIZED;
  }
  return SOURCE_STATES.UNAVAILABLE;
}

/* -------------------------------------------------------------------------------------------- */
/* Native authorization: re-asserted per source read.                                           */
/* -------------------------------------------------------------------------------------------- */

/**
 * The per-call scope of a source read: this call's own `params`, `pathInfo.suffix` and `data`, on a
 * private copy of the request's attributes. It carries no authorization verdict (that is
 * `authorizeSourceScope`), so a reader that shares one verdict across many reads still gives each
 * read its own scope. Throws a source error when the request carries no authentication.
 */
function buildSourceScope(context, siteId, path, params = {}, method = 'GET') {
  if (!context.attributes?.authInfo) {
    throw sourceError(SOURCE_STATES.NOT_AUTHORIZED, 'Source authentication is unavailable');
  }
  const attributes = { ...context.attributes };
  delete attributes.facs;
  delete attributes.facsComposite;
  return {
    ...context,
    attributes,
    params: { siteId, ...params },
    data: {},
    pathInfo: {
      ...context.pathInfo,
      method,
      suffix: `/sites/${siteId}/${path}`,
      searchParams: new URLSearchParams(),
    },
  };
}

/**
 * Re-evaluate the REAL source route for `scope`: its S2S capability, then its FACS capability.
 * Resolves when the caller may read it and throws a source error carrying `sourceState` otherwise.
 * The FACS wrapper may record what it resolved on `scope.attributes` (the collection-filter state
 * a defer path leaves for the handler), so callers that read that state use the scope they passed.
 */
async function authorizeSourceScope(scope) {
  // The outer request's capability does not imply the source route's S2S capability.
  if (scope.attributes.authInfo.isS2SConsumer?.()) {
    const required = resolveRouteCapability(scope, routeRequiredCapabilities);
    const accepted = (Array.isArray(required) ? required : [required]).filter(hasText);
    const acl = AccessControlUtil.fromContext(scope);
    const grants = await Promise.all(accepted.map((capability) => (
      acl.hasS2SCapability(capability)
    )));
    if (!grants.some(({ allowed }) => allowed === true)) {
      throw sourceError(SOURCE_STATES.NOT_AUTHORIZED, 'Source capability denied');
    }
  }
  let authorized = false;
  const authorize = facsWrapper(async () => {
    authorized = true;
    return scope;
  }, { routeFacsCapabilities, secondaryResolvers, compositeResolvers });
  const result = await authorize(null, scope);
  if (!authorized) {
    throw sourceError(
      result?.status === 401 || result?.status === 403
        ? SOURCE_STATES.NOT_AUTHORIZED : SOURCE_STATES.UNAVAILABLE,
      'Source authorization failed',
    );
  }
}

/** Re-evaluate the REAL source route: an item capability is not a collection capability. */
async function sourceScope(context, siteId, path, params = {}, method = 'GET') {
  const scope = buildSourceScope(context, siteId, path, params, method);
  await authorizeSourceScope(scope);
  return scope;
}

async function assertSiteAccess(context, siteEntity, product) {
  const allowed = await AccessControlUtil.fromContext(context).hasAccess(siteEntity, '', product);
  if (!allowed) {
    throw sourceError(SOURCE_STATES.NOT_AUTHORIZED, 'Source site access denied');
  }
}

/* -------------------------------------------------------------------------------------------- */
/* Prerender overlay sources.                                                                    */
/* -------------------------------------------------------------------------------------------- */

/*
 * The authorization each stored source re-asserts before its read, on its own. Every loader below
 * calls its access function first, and `authorizeViewSources` calls the same functions without
 * reading, so a request that reads no source still denies exactly the callers a loader would.
 */

/** Site access, then the edge-deployed-urls route. Resolves with the authorized scope. */
async function edgeDeployedAccess(context, { siteEntity, site }) {
  await assertSiteAccess(context, siteEntity);
  return sourceScope(context, site.id, ROUTE_EDGE_DEPLOYED_URLS);
}

/**
 * getEdgeDeployedUrls's two-query, raw-URL-deduplicated read, in a fresh collection scope: every
 * edge-deployed URL of the site's `isElmo` non-prerender suggestions, keyed by its normalized URL
 * with the opportunity types that deployed it. It needs the site and nothing from the suggestion
 * feed, which is what lets a caller start it before the feed has been read.
 */
async function scanEdgeDeployedUrls(context, { siteEntity, site }) {
  const scope = await edgeDeployedAccess(context, { siteEntity, site });
  const { Opportunity, Suggestion } = context.dataAccess;
  const entities = await Opportunity.allBySiteId(site.id);
  if (!Array.isArray(entities)) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed opportunities');
  }
  const opportunities = filterOpportunitiesByFacsComposite(scope, entities);
  const types = new Map();
  opportunities.forEach((entity) => {
    if (entity.getSiteId() === site.id && entity.getType() !== 'prerender'
      && (entity.getTags() ?? []).includes('isElmo')) {
      types.set(entity.getId(), entity.getType());
    }
  });
  if (types.size === 0) {
    return new Map();
  }
  const suggestions = await Suggestion.all({}, {
    where: (attrs, op) => op.in(attrs.opportunityId, [...types.keys()]),
  });
  if (!Array.isArray(suggestions)) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed suggestions');
  }
  const raw = new Map();
  suggestions.forEach((suggestion) => {
    const data = suggestion.getData() ?? {};
    const type = types.get(suggestion.getOpportunityId());
    if (!type || !data.edgeDeployed || !hasText(data.url)) {
      return;
    }
    if (!raw.has(data.url)) {
      raw.set(data.url, { sources: [] });
    }
    if (!raw.get(data.url).sources.includes(type)) {
      raw.get(data.url).sources.push(type);
    }
  });
  // Normalize the external overlay keys; the adapter owns the join to the visible rows.
  return new Map([...raw].map(([url, entry]) => [normalizeSourceUrl(url), entry]));
}

/**
 * Starts the edge-deployed scan for a caller that has not read the suggestion feed yet, and
 * returns a promise that never rejects (see `startEarly`). Pass it to `loadViewSources` as
 * `input.preStarted.edgeDeployedScan`; the loader waits for it where it would have run the scan, so
 * a failure or a denial is classified exactly as it is when the loader scans inline. The scan
 * authorizes itself (site access and the source route), so starting it early grants nothing.
 *
 * @param {object} context Request context.
 * The settled outcome also carries `durationMs`, the scan's own wall time from this call until it
 * settled, because the loader that later waits for it can only time its own wait.
 *
 * @param {{ siteEntity: object, site: { id: string } }} input The site the view is for.
 * @returns {Promise<{ ok: boolean, value?: Map, error?: *, durationMs: number }>} The settled scan.
 */
export function startEdgeDeployedScan(context, { siteEntity, site }) {
  const startedAt = Date.now();
  return startEarly(() => scanEdgeDeployedUrls(context, { siteEntity, site }))
    .then((outcome) => ({ ...outcome, durationMs: Date.now() - startedAt }));
}

/**
 * The scan joined to the visible rows. A scan started before the feed was read arrives as
 * `input.preStarted.edgeDeployedScan`; without one the scan runs here. For a pre-started scan the
 * loader's own wall time is only the wait for it, so the scan's time is carried to the timing line
 * as `stats.scanMs`.
 */
async function edgeDeployedUrls(context, input, stats) {
  const { siteEntity, site, suggestions: visible = [] } = input;
  const scan = input.preStarted?.edgeDeployedScan;
  let external;
  if (scan) {
    const outcome = await scan;
    // Recorded before a failure is rethrown, so a degraded scan is timed as well.
    // eslint-disable-next-line no-param-reassign
    stats.scanMs = outcome.durationMs;
    external = await unwrapEarly(outcome);
  } else {
    external = await scanEdgeDeployedUrls(context, { siteEntity, site });
  }
  return joinVisibleUrls(external, visible);
}

function safeRelativePath(value) {
  if (!hasText(value)) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Missing source folder');
  }
  const relative = value.replace(/^\/+|\/+$/g, '');
  if (!relative || relative.split('/').some((part) => !/^[\w.-]+$/.test(part)
    || part === '.' || part === '..')) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Unsafe source path');
  }
  return relative;
}

async function sheetContext(context, { siteEntity, site }) {
  await assertSiteAccess(context, siteEntity, 'LLMO');
  // A site with no config at all has no sheet, which is "nothing to read" and not an outage.
  // Reaching through an absent config would throw and degrade the source to `unavailable`,
  // failing the whole view closed over a site that simply has not been onboarded to LLMO.
  const config = siteEntity.getConfig?.()?.getLlmoConfig?.();
  if (!config?.dataFolder) {
    return null;
  }
  return { dataFolder: safeRelativePath(config.dataFolder), siteId: site.id };
}

/**
 * Parse a sheet path into the data route's params and its segment count. The three route shapes
 * are `/llmo/data/:dataSource`, `/llmo/data/:sheetType/:dataSource` and
 * `/llmo/data/:sheetType/:week/:dataSource`, so the segment count (1, 2 or 3) names the shape.
 * Throws a source error for an unsafe path or one with more than three segments.
 */
function parseSheetPath(filePath) {
  const segments = safeRelativePath(filePath).split('/');
  const segmentCount = segments.length;
  const params = { dataSource: segments.pop() };
  if (segments.length > 0) {
    params.sheetType = segments.shift();
  }
  if (segments.length > 0) {
    params.week = segments.shift();
  }
  if (segments.length > 0) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Unsupported sheet path');
  }
  return { params, segmentCount };
}

/**
 * Parse a sheet path into the data route's params and re-assert that route's FACS and S2S
 * capability. Returns the authorized scope; throws a source error carrying `sourceState`.
 */
async function authorizeSheetRead(context, source, filePath) {
  const { params } = parseSheetPath(filePath);
  return sourceScope(context, source.siteId, ROUTE_LLMO_DATA(filePath), params);
}

/** Reads one sheet through a scope `authorizeSheetRead` has already authorized. */
function queryAuthorizedSheet(scope, source, query = {}) {
  // eslint-disable-next-line no-param-reassign
  scope.data = { limit: SHEET_LIMIT, offset: 0, ...query };
  return queryLlmoFiles(scope, { dataFolder: source.dataFolder });
}

async function readSheet(context, source, filePath, query = {}) {
  const scope = await authorizeSheetRead(context, source, filePath);
  return queryAuthorizedSheet(scope, source, query);
}

/**
 * A reader for many sheets of one request. Whether the caller may read a sheet route depends on the
 * caller, the site, the HTTP method and which route pattern the path matches, and every file of one
 * path shape matches the same pattern and the same capability, so the allow/deny DECISION is made
 * once per shape and shared as an in-flight promise: reads that start while it is pending wait for
 * it, and a denial rejects all of them with the one error. Only the decision is shared. Each read
 * still builds its own scope, with its own `params`, `pathInfo.suffix` and `data`, because that is
 * what selects the file the handler fetches. The map lives as long as the reader, so no decision
 * outlives the request that made it.
 */
function createSheetReader(context, source) {
  const decisions = new Map();
  return {
    async read(filePath, query = {}) {
      const { params, segmentCount } = parseSheetPath(filePath);
      const scope = buildSourceScope(
        context,
        source.siteId,
        ROUTE_LLMO_DATA(filePath),
        params,
      );
      const key = [source.siteId, scope.pathInfo.method, segmentCount].join(KEY_SEPARATOR);
      if (!decisions.has(key)) {
        decisions.set(key, authorizeSourceScope(scope));
      }
      await decisions.get(key);
      scope.data = { limit: SHEET_LIMIT, offset: 0, ...query };
      return queryLlmoFiles(scope, { dataFolder: source.dataFolder });
    },
  };
}

function sheetRows(payload) {
  if (!isPlainObject(payload) || !Array.isArray(payload.data)
    || !payload.data.every(isPlainObject)) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed sheet');
  }
  // A paginated/short response cannot be advertised as a complete source.
  if (Number.isFinite(payload.total) && payload.total > payload.data.length) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Incomplete sheet');
  }
  return payload.data;
}

const DEPLOYED_PRERENDER_SHEET = 'deployed-prerender-opportunity-urls.json';

/**
 * Site access with the LLMO entitlement, then the data route of the deployed-prerender sheet.
 * Resolves with the sheet source and its authorized scope, or null for a site with no LLMO config
 * (no sheet, so nothing to authorize or read).
 */
async function deployedPrerenderAccess(context, input) {
  const source = await sheetContext(context, input);
  if (source === null) {
    return null;
  }
  return { source, scope: await authorizeSheetRead(context, source, DEPLOYED_PRERENDER_SHEET) };
}

async function deployedPrerenderUrls(context, input) {
  const access = await deployedPrerenderAccess(context, input);
  if (access === null) {
    return new Map();
  }
  const result = await queryAuthorizedSheet(access.scope, access.source);
  const external = new Map();
  if (!result.noData) {
    sheetRows(result.data).forEach((row) => {
      const url = row.url || row.URL || row.Url;
      const date = row['Date Deployed'] || row.dateDeployed || row.date_deployed;
      if (typeof url === 'string' && url.trim().length > 0 && date) {
        external.set(normalizeSourceUrl(url), date);
      }
    });
  }
  // The adapter owns the join: re-key the deployed dates by the exact raw visible-suggestion url.
  return joinVisibleUrls(external, input.suggestions);
}

/** Site access, then the files route the scrape status is read through. */
async function prerenderStatusAccess(context, { siteEntity, site }) {
  await assertSiteAccess(context, siteEntity);
  await sourceScope(context, site.id, ROUTE_FILES);
}

async function prerenderStatus(context, { siteEntity, site }) {
  await prerenderStatusAccess(context, { siteEntity, site });
  const bucket = context.env?.S3_SCRAPER_BUCKET;
  if (!bucket || !context.s3?.s3Client?.send) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Scrape storage unavailable');
  }
  let result;
  try {
    result = await context.s3.s3Client.send(new GetObjectCommand({
      Bucket: bucket, Key: `prerender/scrapes/${site.id}/status.json`,
    }));
  } catch (error) {
    if (error.name === 'NoSuchKey' || error.name === 'NotFound') {
      return null;
    }
    throw error;
  }
  if (!result.Body?.transformToString) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Missing scrape body');
  }
  const value = JSON.parse(await result.Body.transformToString());
  if (!isPlainObject(value) || (value.pages !== undefined && (!Array.isArray(value.pages)
    || !value.pages.every(isPlainObject)))) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed scrape status');
  }
  return value;
}

/* -------------------------------------------------------------------------------------------- */
/* Commerce configuration source.                                                                */
/* -------------------------------------------------------------------------------------------- */

async function commerceConfig(context, { siteEntity, query = {} }) {
  await assertSiteAccess(context, siteEntity);
  // A site with no config at all is a healthy "no store views", not a view-breaking failure:
  // same guard as `sheetContext`, which had this fixed and left its sibling behind.
  const raw = siteEntity.getConfig?.()?.getCommerceLlmoConfig?.();
  const value = raw === undefined || raw === null ? {} : inertCopy(raw);
  if (!isPlainObject(value)) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed commerce config');
  }
  if (query.storeView !== undefined && !Object.hasOwn(value, query.storeView)) {
    throw invalidQuery('storeView');
  }
  return value;
}

/* -------------------------------------------------------------------------------------------- */
/* Summarization citations source.                                                               */
/* -------------------------------------------------------------------------------------------- */

function citationContext(query = {}) {
  const selected = {
    citationWindow: query.citationWindow ?? 'last-4-weeks',
    platform: !query.platform || query.platform === 'all' ? 'openai' : query.platform,
    category: query.category ?? 'all',
    region: query.region ?? 'all',
    channel: query.channel ?? 'all',
  };
  if (selected.citationWindow !== 'last-4-weeks') {
    throw invalidQuery('citationWindow');
  }
  Object.entries(selected).forEach(([id, value]) => {
    if (typeof value !== 'string' || value.length === 0) {
      throw invalidQuery(id);
    }
  });
  return selected;
}

async function validateCitationFilters(context, source, selected) {
  if (selected.category === 'all' && selected.region === 'all') {
    return;
  }
  await sourceScope(context, source.siteId, ROUTE_LLMO_CONFIG);
  if (!context.s3?.s3Client || !context.s3.s3Bucket) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Citation config storage unavailable');
  }
  const result = await llmoConfig.readConfig(source.siteId, context.s3.s3Client, {
    s3Bucket: context.s3.s3Bucket,
  });
  const categories = Object.values(result.config.categories);
  const category = selected.category.toLowerCase();
  if (category !== 'all' && !categories.some((entry) => entry.name.toLowerCase() === category)) {
    throw invalidQuery('category');
  }
  const region = selected.region.toLowerCase();
  const regions = categories.flatMap((entry) => (
    Array.isArray(entry.region) ? entry.region : [entry.region]
  ));
  if (region !== 'all' && !regions.some((entry) => entry.toLowerCase() === region)) {
    throw invalidQuery('region');
  }
}

function isoWeek(date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
  const year = day.getUTCFullYear();
  const week = Math.ceil((((day - new Date(Date.UTC(year, 0, 1))) / DAY_MS) + 1) / 7);
  return { year, week };
}

function citationWeeks(now) {
  const monday = new Date(now);
  if (!Number.isFinite(monday.getTime())) {
    throw new TypeError('now must be a valid date');
  }
  monday.setUTCHours(0, 0, 0, 0);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  return Array.from({ length: 4 }, (_, i) => {
    const date = new Date(monday);
    date.setUTCDate(date.getUTCDate() - (4 - i) * 7);
    return isoWeek(date);
  });
}

function indexEntry(path, source) {
  const relative = safeRelativePath(path);
  const scoped = relative.startsWith(`${source.dataFolder}/`)
    ? relative.slice(source.dataFolder.length + 1) : relative;
  if (!scoped.startsWith('brand-presence/')) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Citation path outside authorized folder');
  }
  const normalized = scoped.replace(/\/w\d+\//, '/');
  const platform = Object.keys(PLATFORM_FILES).find((key) => normalized.includes(
    `brand-presence/brandpresence-${PLATFORM_FILES[key]}-`,
  ));
  if (!platform) {
    return null;
  }
  const daily = /\/w(\d+)\/[^/]+-w\d+-(\d{4})-(\d{2})(\d{2})(\d{2})\.json$/.exec(scoped);
  const weekly = /-w(\d+)-(\d{4})\.json$/.exec(scoped);
  const legacy = /\/w(\d+)\/[^/]+-(\d{4})-\d{2}-\d{2}\.json$/.exec(scoped);
  const match = daily || weekly || legacy;
  if (!match || Number(match[1]) < 1 || Number(match[1]) > 53) {
    return null;
  }
  if (daily && (Number(daily[3]) < 1 || Number(daily[3]) > 31
    || Number(daily[4]) < 1 || Number(daily[4]) > 12
    || Math.abs(Number(daily[2]) - (2000 + Number(daily[5]))) > 1)) {
    return null;
  }
  return {
    path: scoped, platform, week: Number(match[1]), year: Number(match[2]), daily: !!daily,
  };
}

function citationPaths(rows, source, selected, weeks) {
  const groups = new Map();
  rows.forEach((row) => {
    if (!hasText(row.path)) {
      throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed index path');
    }
    // The index carries other data planes too. Ignore them without fetching them.
    if (!row.path.replace(/\/w\d+\//, '/').includes('brand-presence/brandpresence-')) {
      return;
    }
    const entry = indexEntry(row.path, source);
    if (!entry || entry.platform !== selected.platform
      || !weeks.some(({ year, week }) => year === entry.year && week === entry.week)) {
      return;
    }
    const key = `${entry.year}-${entry.week}-${entry.platform}`;
    if (!groups.has(key)) {
      groups.set(key, { daily: [], weekly: null });
    }
    const group = groups.get(key);
    if (entry.daily) {
      group.daily.push(entry.path);
    } else if (group.weekly === null) {
      group.weekly = entry.path;
    }
  });
  return [...groups.values()].flatMap(({ daily, weekly }) => (daily.length > 0 ? daily : [weekly]));
}

function ownedSourceUrl(url, site) {
  // No try/catch: `bareHost` swallows its own parse failure and returns '', and `tldts` answers
  // `{ domain: null }` rather than throwing on malformed input. The catch this replaced became
  // unreachable when the hand-rolled `new URL` calls went, and an unreachable catch is worse than
  // none: it hides a dependency that starts throwing instead of letting it surface.
  const hostname = bareHost(url);
  if (!hostname || !site.host) {
    return false;
  }
  if (hostname === site.host || hostname.endsWith(`.${site.host}`)) {
    return true;
  }
  const { domain } = parse(`https://${hostname}/`);
  return !!domain && domain === site.domain;
}

/** Answer from `cache`, or compute and store while it holds fewer than `URL_MEMO_CAP` entries. */
function memoized(cache, key, compute) {
  if (cache.has(key)) {
    return cache.get(key);
  }
  const value = compute(key);
  if (cache.size < URL_MEMO_CAP) {
    cache.set(key, value);
  }
  return value;
}

/**
 * The two URL helpers the citations read applies to every source occurrence, each memoized for
 * the request that creates it: normalization per distinct raw string and ownership per distinct
 * normalized URL, with the site's host and registrable domain computed once. Both helpers are
 * pure in their arguments, so a repeat can only be skipped, never answered differently. The
 * maps are local to the call (no cross-request state) and stop growing at `URL_MEMO_CAP`.
 */
function createUrlHelpers(baseURL) {
  const host = bareHost(baseURL);
  const site = { host, domain: host ? parse(`https://${host}/`).domain : null };
  const normalized = new Map();
  const owned = new Map();
  return {
    normalize: (raw) => memoized(normalized, raw, normalizeSourceUrl),
    owns: (url) => memoized(owned, url, (key) => ownedSourceUrl(key, site)),
  };
}

/** Add `counts` into `total`, key by key; a key's position is where it was first added. */
function addCounts(total, counts) {
  counts.forEach((count, key) => total.set(key, (total.get(key) ?? 0) + count));
}

/**
 * One file's rows reduced to what the citations source needs from them, so the rows themselves
 * can be dropped: the per-URL aggregates of the owned URLs, in first-seen row order, and the
 * facet counters over EVERY row, owned or not. A row whose `Sources` is not a string still
 * counts toward the facets.
 */
function aggregateCitationRows(rows, urlHelpers) {
  const urls = new Map();
  const categories = new Map();
  const regions = new Map();
  rows.forEach((row) => {
    const facetCategory = row.Topic || row.Category;
    if (hasText(facetCategory)) {
      categories.set(facetCategory, (categories.get(facetCategory) ?? 0) + 1);
    }
    if (hasText(row.Region)) {
      regions.set(row.Region, (regions.get(row.Region) ?? 0) + 1);
    }
    const sources = row.sources || row.Sources || '';
    if (typeof sources !== 'string') {
      return;
    }
    const rowUrls = new Set(sources.split(/[;\r\n]+/).map((url) => url.trim())
      .filter(Boolean).map((url) => urlHelpers.normalize(url)));
    rowUrls.forEach((url) => {
      if (!urlHelpers.owns(url)) {
        return;
      }
      if (!urls.has(url)) {
        urls.set(url, { count: 0, regions: new Set(), categories: new Set() });
      }
      const aggregate = urls.get(url);
      aggregate.count += 1;
      if (row.Region) {
        aggregate.regions.add(row.Region);
      }
      const category = row.Topic || row.Category || '';
      if (category) {
        aggregate.categories.add(category);
      }
    });
  });
  return {
    urls, categories, regions, rowCount: rows.length,
  };
}

/**
 * Merge the per-file partials, in the order the files were read, into one URL aggregate per week
 * plus the facet totals. Counts add and sets union, and a Map keeps first-seen order, so merging
 * file by file in read order gives exactly the aggregate (and the iteration order) that one pass
 * over the week's concatenated rows would. A file with no data (`partial: null`) still opens its
 * week.
 */
function mergeCitationFiles(files) {
  const byWeek = new Map();
  const totals = { categories: new Map(), regions: new Map(), rowCount: 0 };
  files.forEach(({ key, partial }) => {
    if (!byWeek.has(key)) {
      byWeek.set(key, new Map());
    }
    if (partial === null) {
      return;
    }
    const aggregates = byWeek.get(key);
    partial.urls.forEach((fileAggregate, url) => {
      if (!aggregates.has(url)) {
        aggregates.set(url, { count: 0, regions: new Set(), categories: new Set() });
      }
      const aggregate = aggregates.get(url);
      aggregate.count += fileAggregate.count;
      fileAggregate.regions.forEach((region) => aggregate.regions.add(region));
      fileAggregate.categories.forEach((category) => aggregate.categories.add(category));
    });
    addCounts(totals.categories, partial.categories);
    addCounts(totals.regions, partial.regions);
    totals.rowCount += partial.rowCount;
  });
  return { byWeek, totals };
}

/** Aggregate URL/week FIRST, then category/region-filter, as extractURLDataOptimized does. */
function citationsMap(byWeek, selected) {
  const value = new Map();
  const matches = (values, filter) => filter === 'all' || [...values].join(',').split(',')
    .some((item) => item.toLowerCase() === filter.toLowerCase());
  byWeek.forEach((aggregates) => {
    aggregates.forEach((aggregate, url) => {
      if (!matches(aggregate.regions, selected.region)
        || !matches(aggregate.categories, selected.category)
        || (selected.channel !== 'all' && selected.channel.toLowerCase() !== 'owned')) {
        return;
      }
      value.set(url, (value.get(url) ?? 0) + aggregate.count);
    });
  });
  return value;
}

function facetValues(counts, withCount) {
  return [...counts.keys()].sort((a, b) => a.localeCompare(b))
    .map((value) => (withCount ? { value, count: counts.get(value) } : { value }));
}

/**
 * The summarization filter facets, derived only from the actual scoped data (never a static
 * country/category catalog): the platforms present in the index window, and the categories and
 * regions present in the sheets actually read (with exact row counts, summed from the per-file
 * counters). Channel is the sole supported 'owned' scope.
 */
function citationFacets(indexRows, source, weeks, totals) {
  const platforms = new Map();
  indexRows.forEach((row) => {
    if (!hasText(row.path)
      || !row.path.replace(/\/w\d+\//, '/').includes('brand-presence/brandpresence-')) {
      return;
    }
    const entry = indexEntry(row.path, source);
    if (entry && weeks.some(({ year, week }) => year === entry.year && week === entry.week)) {
      platforms.set(entry.platform, (platforms.get(entry.platform) ?? 0) + 1);
    }
  });
  return {
    platform: facetValues(platforms, false),
    category: facetValues(totals.categories, true),
    region: facetValues(totals.regions, true),
    channel: totals.rowCount > 0 ? [{ value: 'owned' }] : [],
  };
}

function emptyFacets() {
  return {
    platform: [], category: [], region: [], channel: [],
  };
}

/** Run one daily read and add its wall time to `stats`, whether it settles or throws. */
async function timedRead(stats, read) {
  const startedAt = Date.now();
  try {
    return await read();
  } finally {
    const elapsed = Date.now() - startedAt;
    /* eslint-disable no-param-reassign */
    stats.fileReads += 1;
    stats.readMsMax = Math.max(stats.readMsMax, elapsed);
    stats.readMsSum += elapsed;
    /* eslint-enable no-param-reassign */
  }
}

async function citationsSheet(context, input, stats) {
  const selected = citationContext(input.query);
  const source = await sheetContext(context, input);
  if (source === null) {
    return { value: new Map(), options: emptyFacets() };
  }
  await validateCitationFilters(context, source, selected);
  if (isHlxSheetDataBlocked(source.siteId, 'brand-presence')) {
    // The LLMO data route refuses these sheets for this site, so nothing is read. The same
    // authorization the unblocked path runs on its first read still applies, so a caller the
    // data route denies stays denied (403) and is not degraded to a 200.
    await authorizeSheetRead(context, source, 'query-index.json');
    throw pgMigratedError();
  }
  const weeks = citationWeeks(input.now ?? new Date());
  const index = await readSheet(context, source, 'query-index.json');
  if (index.noData) {
    return { value: new Map(), options: emptyFacets() };
  }
  const indexRows = sheetRows(index.data);
  const paths = citationPaths(indexRows, source, selected, weeks);
  const urlHelpers = createUrlHelpers(input.site.baseURL ?? input.site.baseUrl);
  // Bounded concurrency over the daily files. Results come back in index order, so the merge below
  // sees what a serial loop produced, and the lowest-index failure fails the whole source, as the
  // first failure of a serial loop did. Each file is reduced to its partial inside its task.
  const reader = createSheetReader(context, source);
  const files = await mapBounded(paths, CITATION_READ_CONCURRENCY, async (path) => {
    const result = await timedRead(stats, () => (
      reader.read(path, { sheets: 'all,brand_vs_competitors' })
    ));
    const entry = indexEntry(path, source);
    let partial = null;
    if (!result.noData) {
      const payload = result.data;
      if (!isPlainObject(payload) || (!isPlainObject(payload.all) && payload[':type'] !== 'sheet')) {
        throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Missing citations sheet');
      }
      partial = aggregateCitationRows(sheetRows(payload.all ?? payload), urlHelpers);
    }
    return { key: `${entry.year}-${entry.week}`, partial };
  });
  const { byWeek, totals } = mergeCitationFiles(files);
  return {
    value: citationsMap(byWeek, selected),
    options: citationFacets(indexRows, source, weeks, totals),
  };
}

/* -------------------------------------------------------------------------------------------- */
/* Geo experiments source (summarization and prerender).                                        */
/* -------------------------------------------------------------------------------------------- */

function experimentInput(isGAExperience) {
  return {
    isGAExperience,
    inProgressSuggestionIds: [],
    completedSuggestionIds: [],
    failedOrCancelledSuggestionIds: [],
  };
}

/**
 * Pinned native UI flag context; missing evaluation context is not an authorization denial.
 *
 * The organization id comes from the site ENTITY first, not from the plain `site` object the
 * handler composes. That is not a preference: the handler built `{ id, baseUrl }` with no
 * organization id, so `isIdentifier(undefined)` was false and this threw for every caller, which
 * made every summarization view report `experiments-unavailable` and leave bucket memberships
 * unevaluable. Reading it off the entity that is passed in anyway removes the whole class of bug,
 * where a source needs a field and the handler has to remember to copy it across.
 */
async function summarizationGA(context, site, siteEntity) {
  const tenants = context.attributes?.authInfo?.getTenantIds?.();
  const environment = context.env?.AWS_ENV;
  const baseUrl = site.baseURL ?? site.baseUrl;
  const organizationId = siteEntity?.getOrganizationId?.() ?? site.organizationId;
  // 'test' is the synthetic IT flag context, not a deployable environment.
  if (!Array.isArray(tenants) || tenants.length !== 1 || !hasText(tenants[0])
    || !isIdentifier(organizationId) || !['dev', 'stage', 'prod', 'test'].includes(environment)) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Experiment flag context unavailable');
  }
  const enabled = await LaunchDarklyClient.createFrom(context).variation(SUMMARIZATION_GA_FLAG, {
    kind: 'multi',
    environment: { key: environment, name: environment },
    organization: {
      key: organizationId,
      name: organizationId,
      identityProviderId: normalizeImsOrgId(tenants[0]),
    },
    site: {
      key: site.id,
      ...(hasText(baseUrl) ? { name: baseUrl, baseUrl } : {}),
    },
  }, null);
  if (typeof enabled !== 'boolean') {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Experiment feature flag unavailable');
  }
  return enabled;
}

/** Site access, then the geo-experiments route. */
async function experimentAccess(context, { siteEntity, site }) {
  await assertSiteAccess(context, siteEntity);
  await sourceScope(context, site.id, ROUTE_GEO_EXPERIMENTS);
}

/** Reads and authorizes the site's experiment records for the opportunity's visible suggestions. */
async function experimentRecords(context, {
  siteEntity, site, opportunity, suggestions = [],
}) {
  await experimentAccess(context, { siteEntity, site });
  const result = await context.dataAccess.GeoExperiment.allBySiteId(site.id);
  if (!isPlainObject(result) || !Array.isArray(result.data)) {
    throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed experiment collection');
  }
  const visible = new Set(suggestions.filter(isPlainObject)
    .map(({ id }) => id).filter(isIdentifier));
  const inProgress = new Set();
  const completed = new Set();
  const failedOrCancelled = new Set();
  result.data.forEach((entity) => {
    // Ignore other opportunities BEFORE inspecting status, phase or IDs.
    if (entity.getOpportunityId() !== opportunity.id || entity.getSiteId() !== site.id) {
      return;
    }
    const ids = entity.getSuggestionIds();
    if (!Array.isArray(ids) || !ids.every(isIdentifier)) {
      throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed experiment suggestion IDs');
    }
    const suggestionIds = [...new Set(ids.filter((id) => visible.has(id)))].sort();
    if (suggestionIds.length === 0) {
      return;
    }
    const status = entity.getStatus();
    const phase = entity.getPhase();
    if (!hasText(status) || (phase !== null && phase !== undefined && typeof phase !== 'string')) {
      throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Malformed experiment state');
    }
    const target = status === 'COMPLETED' ? completed : failedOrCancelled;
    if (['COMPLETED', 'FAILED', 'CANCELLED'].includes(status)) {
      suggestionIds.forEach((id) => target.add(id));
    } else {
      suggestionIds.forEach((id) => inProgress.add(id));
    }
  });
  // Fresh redeploys win over stale terminal experiments for the same visible suggestion.
  inProgress.forEach((id) => {
    completed.delete(id);
    failedOrCancelled.delete(id);
  });
  return {
    inProgressSuggestionIds: [...inProgress].sort(),
    completedSuggestionIds: [...completed].sort(),
    failedOrCancelledSuggestionIds: [...failedOrCancelled].sort(),
  };
}

/*
 * The fields of a "source degraded" log line, shared so that every degraded source logs the same
 * keys a responder or an alert can count on.
 */
function degradedLogFields(id, state, error, input) {
  return {
    source: id,
    state,
    reason: error.reason ?? null,
    type: input.opportunity?.type ?? null,
    siteId: input.site?.id ?? null,
    opportunityId: input.opportunity?.id ?? null,
    ...logSafe(error),
  };
}

/**
 * The site's experiments for this opportunity, as the ids of the suggestions each state covers.
 *
 * Prerender has no GA concept: the app lists the experiments of a prerender opportunity
 * unconditionally and reconciles its rows against them, so this source never evaluates the flag
 * for it, and builds no flag context (a service-to-service caller, which carries no tenant,
 * cannot).
 *
 * Summarization evaluates its GA flag, which decides whether the records re-classify suggestions
 * (`isGAExperience`). It reads the records either way: without GA they still decide which
 * suggestions are locked in a running experiment, as the app does when it lists the experiments.
 * Without GA a failed read is not an outage of the view: the lock falls back to the stored
 * `EXPERIMENT_IN_PROGRESS` markers, which is all the app reads when it lists no experiments, and
 * `recordsUnavailable` carries the warning. A denial still fails the view closed.
 */
async function geoExperiments(context, input, stats = {}) {
  const { siteEntity, site, opportunity } = input;
  if (opportunity.type !== 'summarization') {
    return { isGAExperience: true, ...await experimentRecords(context, input) };
  }
  if (await summarizationGA(context, site, siteEntity)) {
    return { isGAExperience: true, ...await experimentRecords(context, input) };
  }
  try {
    return { isGAExperience: false, ...await experimentRecords(context, input) };
  } catch (error) {
    if (failureState(error) !== SOURCE_STATES.UNAVAILABLE) {
      throw error;
    }
    const line = 'source degraded source=geoExperiments state=unavailable fallback=stored-markers';
    context.log?.warn?.(
      `[opportunity-view] ${line}`,
      degradedLogFields('geoExperiments', SOURCE_STATES.UNAVAILABLE, error, input),
    );
    // eslint-disable-next-line no-param-reassign
    stats.fallback = 'stored-markers';
    return { ...experimentInput(false), recordsUnavailable: true };
  }
}

const LOADERS = Object.freeze({
  edgeDeployedUrls,
  deployedPrerenderUrls,
  prerenderStatus,
  commerceConfig,
  citationsSheet,
  geoExperiments,
});

/** The access function of each source `authorizeViewSources` can check (the prerender ones). */
const SOURCE_ACCESS = Object.freeze({
  edgeDeployedUrls: edgeDeployedAccess,
  deployedPrerenderUrls: deployedPrerenderAccess,
  prerenderStatus: prerenderStatusAccess,
  geoExperiments: experimentAccess,
});

/** Whether `authorizeViewSources` has an access check for every stored source of `type`. */
export function hasSourceAccessChecks(type) {
  return (EXTRAS_BY_TYPE[type] ?? []).every((id) => Boolean(SOURCE_ACCESS[id]));
}

/**
 * The denial half of `loadViewSources`, with no read: each stored source of the type runs only the
 * authorization it re-asserts before its read (site access, the product entitlement, the source
 * route's FACS and S2S capability) and reports its state. For a request that reads none of the
 * sources (Prerender `mode=ai-summary-matches`, LLMO-8464) but must still deny every caller the
 * complete view denies. The loaders call the same access functions, so the two cannot drift.
 *
 * An access check that fails without a denial (an entitlement lookup that times out, say) is an
 * outage, as it is for the complete view, which then degrades; it is logged and reported, and the
 * caller decides. Throws for a type with a source this function has no access check for.
 *
 * @param {object} context Request context.
 * @param {object} input `{ siteEntity, site, opportunity }`, as for `loadViewSources`.
 * @returns {Promise<Record<string, string>>} The state of each source of the type.
 */
export async function authorizeViewSources(context, input = {}) {
  const type = input.opportunity?.type;
  const ids = EXTRAS_BY_TYPE[type] ?? [];
  if (!hasSourceAccessChecks(type)) {
    const unchecked = ids.filter((id) => !SOURCE_ACCESS[id]);
    throw new Error(`No access check for source: ${unchecked.join(', ')}`);
  }
  const states = {};
  await Promise.all(ids.map(async (id) => {
    try {
      await SOURCE_ACCESS[id](context, input);
      states[id] = SOURCE_STATES.OK;
    } catch (error) {
      states[id] = failureState(error);
      context.log?.warn?.(
        `[opportunity-view] source access check failed source=${id} state=${states[id]}`,
        degradedLogFields(id, states[id], error, input),
      );
    }
  }));
  return states;
}

/**
 * Re-asserts the native authorization of the suggestion feed itself.
 *
 * The view route is mapped to `opportunity:read`, but most families project suggestion rows, and
 * the sibling route that returns those same rows,
 * `GET /sites/:siteId/opportunities/:opportunityId/suggestions`, requires `suggestion:read`. An
 * S2S consumer holding only `opportunity:read` would otherwise read through this route what the
 * native route denies it. Every stored source already re-asserts its own route this way; the main
 * feed was the one read that did not.
 *
 * Evaluating the real suggestions route also keeps the two in lockstep: it resolves the same FACS
 * capability (`llmo/can_view`) and the same S2S capability the native route resolves, so a rename
 * or a capability change there cannot leave this route behind.
 *
 * @param {object} context Request context.
 * @param {{ siteId: string, opportunityId: string }} ids The route identifiers.
 * @returns {Promise<void>} Resolves when allowed; throws a source error carrying `sourceState`.
 */
export async function assertSuggestionFeedScope(context, { siteId, opportunityId }) {
  await sourceScope(context, siteId, ROUTE_SUGGESTIONS(opportunityId), { opportunityId });
}

/**
 * One info line per loaded source: its final state and wall time, so a slow view can be split by
 * source from the logs. The citations line also carries the daily sheet reads (count, slowest,
 * summed) as key=value pairs, which is what a read-concurrency decision needs. When the
 * edge-deployed scan was started before the loader, `durationMs` is only the loader's wait for it,
 * so that line carries the scan's own wall time as `scanMs`.
 */
function logSourceTiming(context, id, state, startedAt, stats) {
  const reads = id === CITATIONS_INPUT
    ? ` fileReads=${stats.fileReads} readMsMax=${stats.readMsMax} readMsSum=${stats.readMsSum}` : '';
  const scan = Number.isFinite(stats.scanMs) ? ` scanMs=${stats.scanMs}` : '';
  const fallback = stats.fallback ? ` fallback=${stats.fallback}` : '';
  context.log?.info?.(`[opportunity-view] source=${id} state=${state} durationMs=${Date.now() - startedAt}${reads}${scan}${fallback}`);
}

/**
 * Loads only the native extras a raw opportunity type consumes. Every source enforces its own
 * site access, FACS collection scope and S2S capability before reading; a healthy empty read is
 * returned as an empty value with `state: ok`, distinct from a `null` value with a failure state.
 * Invalid query values that only a native read can reject propagate as a 400 rather than degrade.
 *
 * @param {object} context Request context (`attributes`, `dataAccess`, `s3`, `env`, `pathInfo`).
 * @param {object} input `{ siteEntity, site, opportunity, suggestions, query, now?, preStarted? }`.
 *   `preStarted.edgeDeployedScan` is a scan from `startEdgeDeployedScan`, for a prerender view.
 * @returns {Promise<{ values: Record<string, *>, states: Record<string, string> }>}
 */
export async function loadViewSources(context, input = {}) {
  const ids = EXTRAS_BY_TYPE[input.opportunity?.type] ?? [];
  const values = {};
  const states = {};
  await Promise.all(ids.map(async (id) => {
    const startedAt = Date.now();
    // The citations source fills the read fields (the wall time of its daily sheet reads); the
    // edge-deployed source fills `scanMs` when its scan was started before it; the experiments
    // source fills `fallback` when it answered from the stored markers after a failed read.
    const stats = {
      fileReads: 0, readMsMax: 0, readMsSum: 0, scanMs: null, fallback: null,
    };
    let state;
    try {
      const result = await LOADERS[id](context, input, stats);
      // citationsSheet carries a companion facet source; the rest return a bare value.
      if (id === CITATIONS_INPUT) {
        values[CITATIONS_INPUT] = result.value;
        values[CITATIONS_OPTIONS_INPUT] = result.options;
        states[CITATIONS_INPUT] = SOURCE_STATES.OK;
        states[CITATIONS_OPTIONS_INPUT] = SOURCE_STATES.OK;
      } else {
        values[id] = result;
        states[id] = SOURCE_STATES.OK;
      }
      state = SOURCE_STATES.OK;
    } catch (error) {
      // Only THIS MODULE's own query rejections are the caller's to surface, and they carry the
      // `parameter` that `invalidQuery` sets. Rethrowing on any integer `status` also let an
      // upstream client error that happens to carry one (a 401 from the sheet host, say) escape
      // classification entirely, so it could neither degrade the view nor be reported as what it
      // was, and an upstream 400 would have echoed its own message to the caller.
      if (error.status === 400 && hasText(error.parameter)) {
        throw error;
      }
      state = failureState(error);
      // A degraded source answers 200 with a warning, so without this line the failure leaves no
      // server-side trace at all and nothing to alert on.
      // One countable line per source and state, carrying the ids a responder needs. A degraded
      // source answers 200, so this is the only signal that a revoked key or an IAM regression is
      // quietly nulling a column across every view that reads it.
      // An expected degradation (the site's sheets live in Postgres) is not an alert: it logs at
      // info so a `warn` count keeps meaning "something broke".
      const level = error.reason === PG_MIGRATED_REASON ? 'info' : 'warn';
      context.log?.[level]?.(
        `[opportunity-view] source degraded source=${id} state=${state}`,
        degradedLogFields(id, state, error, input),
      );
      // A prerender view renders without experiments when the list cannot be read, as the app does
      // (a failed list is an empty one): the rows reconcile by their stored markers alone and the
      // `unavailable` state keeps the warning. A denial still fails the view closed. Summarization
      // keeps an unavailable source unknown here; only with its GA flag off does `geoExperiments`
      // itself fall back to the stored markers, before this catch.
      const failOpen = id === 'geoExperiments' && state === SOURCE_STATES.UNAVAILABLE
        && input.opportunity?.type === 'prerender';
      values[id] = failOpen ? experimentInput(true) : null;
      states[id] = state;
      if (id === CITATIONS_INPUT) {
        values[CITATIONS_OPTIONS_INPUT] = null;
        states[CITATIONS_OPTIONS_INPUT] = state;
      }
    }
    // After the try/catch: one line for the final state, whichever way the source went.
    logSourceTiming(context, id, state, startedAt, stats);
  }));
  return { values, states };
}

/* -------------------------------------------------------------------------------------------- */
/* Agentic hits source.                                                                          */
/* -------------------------------------------------------------------------------------------- */

/**
 * The hook's window, the four whole weeks before the current week: Monday four weeks back to the
 * last Sunday, as `yyyy-MM-dd`. Computed in UTC (the UI uses the browser's local calendar).
 */
function agenticHitsWindow(now) {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const monday = today - ((now.getUTCDay() + 6) % 7) * DAY_MS;
  const day = (time) => new Date(time).toISOString().slice(0, 10);
  return {
    startDate: day(monday - WINDOW_DAYS * DAY_MS),
    endDate: day(monday - DAY_MS),
  };
}

/**
 * The hook's request batches: each URL as the `{ host, url_path }` pair of `toHostUrlPath` against
 * the site's primary host, deduplicated, sorted in code-unit order of `host\u001fpath`, in batches
 * of 2000.
 */
function agenticHitsRequests(urls, baseURL) {
  const host = extractHostFromUrl(baseURL ?? '');
  const entries = new Map();
  urls.forEach((url) => {
    const entry = typeof url === 'string' ? toHostUrlPath(url, host) : null;
    if (entry) {
      entries.set(
        `${entry.host}${KEY_SEPARATOR}${entry.urlPath}`,
        { host: entry.host, url_path: entry.urlPath },
      );
    }
  });
  const sorted = [...entries.keys()].sort().map((key) => entries.get(key));
  const batches = [];
  for (let start = 0; start < sorted.length; start += AGENTIC_HITS_BATCH_SIZE) {
    batches.push(sorted.slice(start, start + AGENTIC_HITS_BATCH_SIZE));
  }
  return batches;
}

function responseErrorState(error, status) {
  const code = ownValue(error, 'code');
  if (code === '42501' || (typeof code === 'string' && JWT_ERROR_CODE.test(code))
    || status === 401 || status === 403) {
    return SOURCE_STATES.NOT_AUTHORIZED;
  }
  return SOURCE_STATES.UNAVAILABLE;
}

/** `Number(total_hits ?? 0)` restricted to non-negative safe integers; `null` when malformed. */
function hitsCount(value) {
  if (value === undefined || value === null) {
    return 0;
  }
  if (typeof value === 'number') {
    // `Math.abs` only turns -0 into 0: negative counts are rejected first.
    return Number.isSafeInteger(value) && value >= 0 ? Math.abs(value) : null;
  }
  if (typeof value === 'string' && DECIMAL_COUNT.test(value)) {
    const count = Number(value);
    return Number.isSafeInteger(count) ? count : null;
  }
  return null;
}

/** The `{ urlPath, hits }` of a hits row, or `null` when the row is malformed. */
function readRow(row) {
  if (!isPlainObject(row)) {
    return null;
  }
  const urlPath = ownValue(row, 'url_path');
  const hits = hitsCount(ownValue(row, 'total_hits'));
  if ((urlPath !== undefined && urlPath !== null && typeof urlPath !== 'string')
    || hits === null) {
    return null;
  }
  return { urlPath: urlPath || '', hits };
}

/**
 * The hits map of the hook: rows keyed by `pathLookupKey` (rows without a key are ignored, the
 * last row of a key wins), each also stored under its legacy `normalizeOpportunityUrlPath` key
 * unless that key is taken.
 */
function hitsMapOf(lookup) {
  const hits = new Map();
  lookup.forEach(({ urlPath, hits: count }) => {
    const key = pathLookupKey(urlPath);
    if (!key) {
      return;
    }
    hits.set(key, count);
    const legacy = normalizeOpportunityUrlPath(urlPath);
    if (!hits.has(legacy)) {
      hits.set(legacy, count);
    }
  });
  return hits;
}

function agenticClient(context, siteId, agentic) {
  const dataAccess = context.dataAccess ?? {};
  const client = agentic.client === undefined ? dataAccess.Site?.postgrestService : agentic.client;
  const rotation = { shouldRotate, rotatingPostgrest, ...agentic.rotation };
  if (client === null || typeof client !== 'object'
    || !rotation.shouldRotate(siteId, AGENTIC_DATASET)) {
    return client;
  }
  return rotation.rotatingPostgrest(client, siteId, AGENTIC_DATASET);
}

/** A failed hits batch, carrying the state the whole lookup then ends with. */
class HitsBatchFailure extends Error {
  constructor(state) {
    super('Agentic hits batch failed');
    this.name = 'HitsBatchFailure';
    this.state = state;
  }
}

/**
 * One batch of the native RPC, as `[key, row]` entries ready to merge. Every way the batch can
 * fail throws a `HitsBatchFailure` with the state the lookup ends with; anything else thrown here
 * is unexpected and propagates unclassified.
 */
async function readHitsBatch(client, siteId, window, batch) {
  let response;
  try {
    response = await client.rpc(AGENTIC_HITS_RPC, {
      p_site_id: siteId,
      p_start_date: window.startDate,
      p_end_date: window.endDate,
      p_urls: batch,
      p_platform: null,
      p_user_agent: null,
    });
  } catch {
    throw new HitsBatchFailure(SOURCE_STATES.UNAVAILABLE);
  }
  const error = ownValue(response, 'error');
  if (error !== undefined && error !== null) {
    throw new HitsBatchFailure(responseErrorState(error, ownValue(response, 'status')));
  }
  const data = ownValue(response, 'data');
  const rows = data === null || data === undefined ? [] : inertCopy(data);
  if (!Array.isArray(rows)) {
    throw new HitsBatchFailure(SOURCE_STATES.UNAVAILABLE);
  }
  const parsed = rows.map(readRow);
  if (parsed.some((row) => row === null)) {
    throw new HitsBatchFailure(SOURCE_STATES.UNAVAILABLE);
  }
  return parsed.map((row) => [pathLookupKey(row.urlPath), row]).filter(([key]) => key);
}

/**
 * Looks up the last four whole weeks of Agentic hits for the already-collected, authorized row
 * URLs via the native `rpc_agentic_hits_for_urls` function. Batches run a few at a time, and the
 * result is the one a one-at-a-time run would give: all-or-nothing, decided by the first failed
 * batch in batch order (so the same warning state under mixed failures), with a row that appears
 * in several batches taken from the last of them.
 *
 * On any failure the value is `null` (never a fabricated zero map) so the builder does not read it
 * as a known zero; a healthy run with no matching rows returns an empty Map with `state: ok`.
 *
 * @param {object} context Request context (`dataAccess.Site.postgrestService`).
 * @param {object} input `{ siteEntity, site: { id, baseURL|baseUrl }, now?, agentic? }`.
 * @param {string[]} urls Full row URLs already collected by the family's pure collector.
 * @returns {Promise<{ value: Map<string, number>|null, state: string }>}
 */
export async function loadAgenticHits(context, input = {}, urls = []) {
  const site = input.site ?? {};
  const siteId = site.id;
  if (!isIdentifier(siteId)) {
    throw new TypeError('site.id must be a non-empty identifier');
  }
  const now = input.now ?? new Date();
  const window = agenticHitsWindow(now);
  const baseUrl = site.baseURL ?? site.baseUrl;
  const batches = agenticHitsRequests(Array.isArray(urls) ? urls : [], baseUrl);
  if (batches.length === 0) {
    return { value: new Map(), state: SOURCE_STATES.OK };
  }
  const client = agenticClient(context, siteId, input.agentic ?? {});
  if (client === null || typeof client !== 'object' || typeof client.rpc !== 'function') {
    return { value: null, state: SOURCE_STATES.UNAVAILABLE };
  }
  // Re-assert the native hits-by-URLs route authorization before running the query. A denial
  // yields a null value (never a fabricated zero map) so the builder does not read it as 0 hits.
  try {
    await assertSiteAccess(context, input.siteEntity);
    await sourceScope(context, siteId, ROUTE_AGENTIC_HITS, {}, 'POST');
  } catch (error) {
    return { value: null, state: failureState(error) };
  }
  let batchEntries;
  try {
    batchEntries = await mapBounded(batches, AGENTIC_HITS_CONCURRENCY, (batch) => (
      readHitsBatch(client, siteId, window, batch)
    ));
  } catch (error) {
    if (error instanceof HitsBatchFailure) {
      return { value: null, state: error.state };
    }
    throw error;
  }
  // In batch order, whatever order the batches finished in, so the last row of a key still wins.
  const lookup = new Map();
  batchEntries.forEach((entries) => entries.forEach(([key, row]) => lookup.set(key, row)));
  return { value: hitsMapOf(lookup), state: SOURCE_STATES.OK };
}
