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
 * each loader authorizes from scratch.
 *
 * Two entry points, both returning the smallest internal shape the pure builders need:
 *   - `loadViewSources(context, input)` loads only the extras a raw opportunity type consumes
 *     (prerender overlays, commerce config, summarization citations/experiments) as
 *     `{ values, states }`, where `states` is one of `ok` / `unavailable` / `not-authorized`.
 *   - `loadAgenticHits(context, input, urls)` looks up the last four whole weeks of Agentic hits
 *     for already-collected row URLs as `{ value: Map|null, state }`.
 *
 * A healthy empty read is distinct from a failure: an empty Map / known value with state `ok`
 * means "no hits / nothing deployed", whereas a `null` value with `unavailable`/`not-authorized`
 * means the source could not be read and the builder must not treat it as a known zero. Invalid
 * query values that only a native read can reject (storeView, category, region) throw an error
 * carrying `status: 400`; the caller surfaces that as a 400, never a degraded 503.
 */

import { GetObjectCommand } from '@aws-sdk/client-s3';
import { facsWrapper, normalizeImsOrgId } from '@adobe/spacecat-shared-http-utils';
import { resolveRouteCapability } from '@adobe/spacecat-shared-http-utils/src/auth/route-utils.js';
import { LaunchDarklyClient } from '@adobe/spacecat-shared-launchdarkly-client';
import { hasText, llmoConfig } from '@adobe/spacecat-shared-utils';
import { parse } from 'tldts';
import AccessControlUtil from '../access-control-util.js';
import routeFacsCapabilities from '../../routes/facs-capabilities.js';
import routeRequiredCapabilities from '../../routes/required-capabilities.js';
import { secondaryResolvers } from '../facs-secondary-resolvers.js';
import { compositeResolvers, filterOpportunitiesByFacsComposite } from '../facs-composite-resolvers.js';
import { queryLlmoFiles } from '../../controllers/llmo/llmo-query-handler.js';
import { rotatingPostgrest, shouldRotate } from '../../controllers/llmo/traffic-rotation.js';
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
  prerender: Object.freeze(['edgeDeployedUrls', 'deployedPrerenderUrls', 'prerenderStatus']),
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
const SHEET_LIMIT = 10000000; // Native queryLlmoFiles default; never silently truncate a sheet.
const AGENTIC_HITS_RPC = 'rpc_agentic_hits_for_urls';
const AGENTIC_HITS_BATCH_SIZE = 2000; // `useOpportunityAgenticHitsPerUrl.ts`: URLs per request.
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

/** Re-evaluate the REAL source route: an item capability is not a collection capability. */
async function sourceScope(context, siteId, path, params = {}, method = 'GET') {
  if (!context.attributes?.authInfo) {
    throw sourceError(SOURCE_STATES.NOT_AUTHORIZED, 'Source authentication is unavailable');
  }
  const attributes = { ...context.attributes };
  delete attributes.facs;
  delete attributes.facsComposite;
  const scope = {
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

/** getEdgeDeployedUrls's two-query, raw-URL-deduplicated read, in a fresh collection scope. */
async function edgeDeployedUrls(context, { siteEntity, site, suggestions: visible = [] }) {
  await assertSiteAccess(context, siteEntity);
  const scope = await sourceScope(context, site.id, ROUTE_EDGE_DEPLOYED_URLS);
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
  // Normalize the external overlay keys, then let the adapter own the join to the visible rows.
  const external = new Map([...raw].map(([url, entry]) => [normalizeSourceUrl(url), entry]));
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

async function readSheet(context, source, filePath, query = {}) {
  const segments = safeRelativePath(filePath).split('/');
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
  const scope = await sourceScope(context, source.siteId, ROUTE_LLMO_DATA(filePath), params);
  scope.data = { limit: SHEET_LIMIT, offset: 0, ...query };
  return queryLlmoFiles(scope, { dataFolder: source.dataFolder });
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

async function deployedPrerenderUrls(context, input) {
  const source = await sheetContext(context, input);
  if (source === null) {
    return new Map();
  }
  const result = await readSheet(context, source, 'deployed-prerender-opportunity-urls.json');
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

async function prerenderStatus(context, { siteEntity, site }) {
  await assertSiteAccess(context, siteEntity);
  await sourceScope(context, site.id, ROUTE_FILES);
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

function ownedSourceUrl(url, baseURL) {
  // No try/catch: `bareHost` swallows its own parse failure and returns '', and `tldts` answers
  // `{ domain: null }` rather than throwing on malformed input. The catch this replaced became
  // unreachable when the hand-rolled `new URL` calls went, and an unreachable catch is worse than
  // none: it hides a dependency that starts throwing instead of letting it surface.
  const hostname = bareHost(url);
  const siteHost = bareHost(baseURL);
  if (!hostname || !siteHost) {
    return false;
  }
  if (hostname === siteHost || hostname.endsWith(`.${siteHost}`)) {
    return true;
  }
  const { domain } = parse(`https://${hostname}/`);
  return !!domain && domain === parse(`https://${siteHost}/`).domain;
}

/** Aggregate URL/week FIRST, then category/region-filter, as extractURLDataOptimized does. */
function citationsMap(datasets, selected, baseURL) {
  const value = new Map();
  datasets.forEach(({ rows }) => {
    const aggregates = new Map();
    rows.forEach((row) => {
      const sources = row.sources || row.Sources || '';
      if (typeof sources !== 'string') {
        return;
      }
      const urls = new Set(sources.split(/[;\r\n]+/).map((url) => url.trim())
        .filter(Boolean).map(normalizeSourceUrl));
      urls.forEach((url) => {
        if (!ownedSourceUrl(url, baseURL)) {
          return;
        }
        if (!aggregates.has(url)) {
          aggregates.set(url, { count: 0, regions: new Set(), categories: new Set() });
        }
        const aggregate = aggregates.get(url);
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
    aggregates.forEach((aggregate, url) => {
      const matches = (values, filter) => filter === 'all' || [...values].join(',').split(',')
        .some((item) => item.toLowerCase() === filter.toLowerCase());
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
 * regions present in the sheets actually read (with exact row counts). Channel is the sole
 * supported 'owned' scope.
 */
function citationFacets(indexRows, source, weeks, rows) {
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
  const categories = new Map();
  const regions = new Map();
  rows.forEach((row) => {
    const category = row.Topic || row.Category;
    if (hasText(category)) {
      categories.set(category, (categories.get(category) ?? 0) + 1);
    }
    if (hasText(row.Region)) {
      regions.set(row.Region, (regions.get(row.Region) ?? 0) + 1);
    }
  });
  return {
    platform: facetValues(platforms, false),
    category: facetValues(categories, true),
    region: facetValues(regions, true),
    channel: rows.length > 0 ? [{ value: 'owned' }] : [],
  };
}

function emptyFacets() {
  return {
    platform: [], category: [], region: [], channel: [],
  };
}

async function citationsSheet(context, input) {
  const selected = citationContext(input.query);
  const source = await sheetContext(context, input);
  if (source === null) {
    return { value: new Map(), options: emptyFacets() };
  }
  await validateCitationFilters(context, source, selected);
  const weeks = citationWeeks(input.now ?? new Date());
  const index = await readSheet(context, source, 'query-index.json');
  if (index.noData) {
    return { value: new Map(), options: emptyFacets() };
  }
  const indexRows = sheetRows(index.data);
  const paths = citationPaths(indexRows, source, selected, weeks);
  const byWeek = new Map();
  const merged = [];
  // Serial by design, not bounded concurrency: the reads are few (one per week in the window),
  // index order is preserved, and the first fetch or parse failure fails the whole source.
  for (const path of paths) {
    // eslint-disable-next-line no-await-in-loop
    const result = await readSheet(context, source, path, { sheets: 'all,brand_vs_competitors' });
    const entry = indexEntry(path, source);
    const key = `${entry.year}-${entry.week}`;
    if (!byWeek.has(key)) {
      byWeek.set(key, { rows: [] });
    }
    if (!result.noData) {
      const payload = result.data;
      if (!isPlainObject(payload) || (!isPlainObject(payload.all) && payload[':type'] !== 'sheet')) {
        throw sourceError(SOURCE_STATES.UNAVAILABLE, 'Missing citations sheet');
      }
      const rows = sheetRows(payload.all ?? payload);
      byWeek.get(key).rows.push(...rows);
      merged.push(...rows);
    }
  }
  return {
    value: citationsMap([...byWeek.values()], selected, input.site.baseURL ?? input.site.baseUrl),
    options: citationFacets(indexRows, source, weeks, merged),
  };
}

/* -------------------------------------------------------------------------------------------- */
/* Summarization GA experiments source.                                                          */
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
  if (!Array.isArray(tenants) || tenants.length !== 1 || !hasText(tenants[0])
    || !isIdentifier(organizationId) || !['dev', 'stage', 'prod'].includes(environment)) {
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

async function geoExperiments(context, {
  siteEntity, site, opportunity, suggestions = [],
}) {
  const isGAExperience = await summarizationGA(context, site, siteEntity);
  if (!isGAExperience) {
    return experimentInput(false);
  }
  await assertSiteAccess(context, siteEntity);
  await sourceScope(context, site.id, ROUTE_GEO_EXPERIMENTS);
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
    isGAExperience: true,
    inProgressSuggestionIds: [...inProgress].sort(),
    completedSuggestionIds: [...completed].sort(),
    failedOrCancelledSuggestionIds: [...failedOrCancelled].sort(),
  };
}

const LOADERS = Object.freeze({
  edgeDeployedUrls,
  deployedPrerenderUrls,
  prerenderStatus,
  commerceConfig,
  citationsSheet,
  geoExperiments,
});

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
 * Loads only the native extras a raw opportunity type consumes. Every source enforces its own
 * site access, FACS collection scope and S2S capability before reading; a healthy empty read is
 * returned as an empty value with `state: ok`, distinct from a `null` value with a failure state.
 * Invalid query values that only a native read can reject propagate as a 400 rather than degrade.
 *
 * @param {object} context Request context (`attributes`, `dataAccess`, `s3`, `env`, `pathInfo`).
 * @param {object} input `{ siteEntity, site, opportunity, suggestions, query, now? }`.
 * @returns {Promise<{ values: Record<string, *>, states: Record<string, string> }>}
 */
export async function loadViewSources(context, input = {}) {
  const ids = EXTRAS_BY_TYPE[input.opportunity?.type] ?? [];
  const values = {};
  const states = {};
  await Promise.all(ids.map(async (id) => {
    try {
      const result = await LOADERS[id](context, input);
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
    } catch (error) {
      // Only THIS MODULE's own query rejections are the caller's to surface, and they carry the
      // `parameter` that `invalidQuery` sets. Rethrowing on any integer `status` also let an
      // upstream client error that happens to carry one (a 401 from the sheet host, say) escape
      // classification entirely, so it could neither degrade the view nor be reported as what it
      // was, and an upstream 400 would have echoed its own message to the caller.
      if (error.status === 400 && hasText(error.parameter)) {
        throw error;
      }
      const state = failureState(error);
      // A degraded source answers 200 with a warning, so without this line the failure leaves no
      // server-side trace at all and nothing to alert on.
      // One countable line per source and state, carrying the ids a responder needs. A degraded
      // source answers 200, so this is the only signal that a revoked key or an IAM regression is
      // quietly nulling a column across every view that reads it.
      context.log?.warn?.(`[opportunity-view] source degraded source=${id} state=${state}`, {
        source: id,
        state,
        type: input.opportunity?.type ?? null,
        siteId: input.site?.id ?? null,
        opportunityId: input.opportunity?.id ?? null,
        ...logSafe(error),
      });
      values[id] = null;
      states[id] = state;
      if (id === CITATIONS_INPUT) {
        values[CITATIONS_OPTIONS_INPUT] = null;
        states[CITATIONS_OPTIONS_INPUT] = state;
      }
    }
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

/**
 * Looks up the last four whole weeks of Agentic hits for the already-collected, authorized row
 * URLs via the native `rpc_agentic_hits_for_urls` function. Batches run one at a time and the
 * first failure ends the lookup: the result is all-or-nothing.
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
  const lookup = new Map();
  for (const batch of batches) {
    let response;
    try {
      // eslint-disable-next-line no-await-in-loop
      response = await client.rpc(AGENTIC_HITS_RPC, {
        p_site_id: siteId,
        p_start_date: window.startDate,
        p_end_date: window.endDate,
        p_urls: batch,
        p_platform: null,
        p_user_agent: null,
      });
    } catch {
      return { value: null, state: SOURCE_STATES.UNAVAILABLE };
    }
    const error = ownValue(response, 'error');
    if (error !== undefined && error !== null) {
      return { value: null, state: responseErrorState(error, ownValue(response, 'status')) };
    }
    const data = ownValue(response, 'data');
    const rows = data === null || data === undefined ? [] : inertCopy(data);
    if (!Array.isArray(rows)) {
      return { value: null, state: SOURCE_STATES.UNAVAILABLE };
    }
    const parsed = rows.map(readRow);
    if (parsed.some((row) => row === null)) {
      return { value: null, state: SOURCE_STATES.UNAVAILABLE };
    }
    parsed.forEach((row) => {
      const key = pathLookupKey(row.urlPath);
      if (key) {
        lookup.set(key, row);
      }
    });
  }
  return { value: hitsMapOf(lookup), state: SOURCE_STATES.OK };
}
