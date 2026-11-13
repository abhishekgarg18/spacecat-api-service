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
 * Site-wide traffic endpoints.
 *
 * Reads `site_traffic_adobe_analytics` — Adobe Analytics page metrics per URL,
 * unfiltered by referrer, in two cuts: `all` (every hit) and `paid` (only hits
 * whose AA marketing channel is in the site's paid list; read by the Paid
 * Traffic Report). The caller picks one with `trafficType`.
 *
 * Deliberately NOT part of `llmo-referral-traffic.js`, for one reason that is
 * easy to miss: every referral handler runs through `getSiteAndValidateAccess`,
 * which hardcodes `hasAccess(organization, '', 'LLMO')`. This data is meant to
 * be readable from ASO as well, so the product is not hardcoded: it is taken
 * from the caller's `x-product` header (`ASO` or `LLMO`) and passed to
 * `hasAccess(site, '', product)`. That keeps the full entitlement chain —
 * entitlement tier, the internal-only PLG tier block, site enrollment, trial
 * checks — and keeps delegated agency access working, which
 * `access-control-util` only enables when a productCode is supplied.
 *
 * A missing or unrecognised `x-product` is a 400: without it there is no
 * product to authorize against, and silently defaulting would re-introduce the
 * unchecked-entitlement hole.
 */

import {
  ok, badRequest, forbidden, notFound, internalServerError,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import AccessControlUtil, { X_PRODUCT_HEADER } from '../../support/access-control-util.js';
import { UnauthorizedProductError } from '../../support/errors.js';
import { EntitlementDenialError } from '../../support/entitlement-denial-error.js';
import { checkDateRange } from './traffic-date-range.js';

// The only products this endpoint authorizes against. Both map to a FACS
// `can_view` capability (see routes/facs-capabilities.js).
const ALLOWED_PRODUCTS = ['ASO', 'LLMO'];

// Matches the top-100 cap the ASO Performance Overview already applies. The
// RPC clamps to [1, 1000] itself; this keeps the default aligned and rejects
// obvious junk before a round trip.
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 1000;

// Default window: the 28 most recent complete days. Jobs import the previous
// day, so today never has rows; ending yesterday keeps a partly imported day
// from understating the totals.
const DEFAULT_WINDOW_DAYS = 28;

// The two cuts the table holds. Deliberately not the PTR's RUM vocabulary
// (owned|earned|paid): AA rows are never classified as owned or earned.
const TRAFFIC_TYPES = ['all', 'paid'];
const DEFAULT_TRAFFIC_TYPE = 'all';

// `validateEntitlement` (access-control-util) throws these types when the caller
// is simply not entitled. Everything else out of `hasAccess` is infrastructure.
function isEntitlementDenial(error) {
  return error instanceof UnauthorizedProductError
    || error instanceof EntitlementDenialError;
}

// UTC throughout: setDate/getDate work in local time, which skews the window
// across a DST change on a non-UTC host.
function defaultDateRange() {
  const end = new Date();
  end.setUTCDate(end.getUTCDate() - 1);
  const start = new Date(end);
  start.setUTCDate(start.getUTCDate() - (DEFAULT_WINDOW_DAYS - 1));
  return {
    startDate: start.toISOString().slice(0, 10),
    endDate: end.toISOString().slice(0, 10),
  };
}

// The header value is caller-controlled; keep what reaches the log short and
// free of anything but word characters and hyphens.
function sanitizeForLog(value) {
  return value == null ? 'missing' : String(value).slice(0, 32).replace(/[^\w-]/g, '?');
}

/**
 * `undefined` when the caller did not ask for a type; the validated value
 * otherwise. Unlike pageSize there is no fallback: a paid caller silently served
 * all-traffic rows would label every number wrong.
 */
function normalizeTrafficType(raw) {
  return raw == null ? '' : String(raw).trim().toLowerCase();
}

/**
 * Reads `trafficType` and its `traffic_type` alias. A blank value counts as
 * not set, so the first non-blank one wins; when both are non-blank and
 * disagree the request is ambiguous and is rejected rather than guessed.
 */
function parseTrafficType(camel, snake) {
  const a = normalizeTrafficType(camel);
  const b = normalizeTrafficType(snake);
  if (a && b && a !== b) {
    return { error: 'trafficType and traffic_type disagree; send only one' };
  }
  const value = a || b;
  if (!value) {
    return { value: undefined };
  }
  if (!TRAFFIC_TYPES.includes(value)) {
    return { error: `trafficType must be one of: ${TRAFFIC_TYPES.join(', ')}` };
  }
  return { value };
}

function parseLimit(raw) {
  if (raw == null) {
    return DEFAULT_LIMIT;
  }
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return DEFAULT_LIMIT;
  }
  return Math.min(parsed, MAX_LIMIT);
}

/**
 * Numeric columns arrive from PostgREST as strings for BIGINT/NUMERIC. Convert
 * once here so consumers never have to guess which fields need coercing.
 */
function toNumber(value) {
  return value != null ? Number(value) : null;
}

/**
 * Metric columns shared by every site-traffic row RPC (by_url, breakdown),
 * converted from PostgREST snake_case strings to camelCase numbers.
 */
function mapMetrics(row) {
  return {
    pageviews: toNumber(row.pageviews),
    visits: toNumber(row.visits),
    // Named to match the RPC: this is a sum of per-day figures, so it
    // overstates range-level uniques, which Adobe deduplicates.
    sumOfDailyVisitors: toNumber(row.sum_of_daily_visitors),
    entries: toNumber(row.entries),
    exits: toNumber(row.exits),
    bounces: toNumber(row.bounces),
    singlePageVisits: toNumber(row.single_page_visits),
    timeSpent: toNumber(row.time_spent),
    // Derived by the RPC as SUM(bounces)/SUM(entries); null when entries
    // are zero. Never recompute it by averaging daily rates.
    bounceRate: toNumber(row.bounce_rate),
    carts: toNumber(row.carts),
    cartAdditions: toNumber(row.cart_additions),
    cartRemovals: toNumber(row.cart_removals),
    cartViews: toNumber(row.cart_views),
    checkouts: toNumber(row.checkouts),
    orders: toNumber(row.orders),
    revenue: toNumber(row.revenue),
    units: toNumber(row.units),
  };
}

/**
 * A coverage row from a current data service always carries the total_*
 * columns (0 for an empty window). A missing column means an older data
 * service, so report null rather than a misleading zero. With no row at all
 * the window has no data, so zero is right.
 */
function readTotal(row, column) {
  if (!(column in row)) {
    return Object.keys(row).length === 0 ? 0 : null;
  }
  return toNumber(row[column]) ?? 0;
}

/**
 * GET /sites/:siteId/site-traffic/by-url
 *
 * Site-wide page metrics aggregated per (host, url_path) over a date window,
 * ranked by pageviews.
 */
export function createSiteTrafficByUrlHandler() {
  return async function getSiteTrafficByUrl(context) {
    const { log, dataAccess } = context;
    const { Site } = dataAccess;

    if (!Site?.postgrestService) {
      // Server misconfiguration, not a caller error: 500 so it alarms.
      log.error('Site traffic APIs require PostgREST (DATA_SERVICE_PROVIDER=postgres)');
      return internalServerError('Site traffic data is not available. PostgreSQL data service is required.');
    }

    const rangeError = checkDateRange(context.data);
    if (rangeError) {
      log.info(`Site traffic by-url rejected (date range guardrail): ${rangeError}`);
      return badRequest(rangeError);
    }

    const q = context.data || {};
    const trafficType = parseTrafficType(q.trafficType, q.traffic_type);
    if (trafficType.error) {
      log.info(`Site traffic by-url rejected (${sanitizeForLog(q.trafficType ?? q.traffic_type)}): ${trafficType.error}`);
      return badRequest(trafficType.error);
    }
    // convertingEntries is defined only for the paid cut.
    const isPaid = trafficType.value === 'paid';

    const product = context.pathInfo?.headers?.[X_PRODUCT_HEADER];
    if (!ALLOWED_PRODUCTS.includes(product)) {
      log.info(`Site traffic by-url rejected (${X_PRODUCT_HEADER}: ${sanitizeForLog(product)})`);
      return badRequest(`Product code required in ${X_PRODUCT_HEADER} header (one of: ${ALLOWED_PRODUCTS.join(', ')})`);
    }

    const { siteId } = context.params;
    const site = await Site.findById(siteId);
    if (!site) {
      return notFound('Site not found');
    }

    // Authorize against the caller's own product, so the entitlement, site
    // enrollment and delegated-access checks in access-control-util all run.
    const accessControlUtil = AccessControlUtil.fromContext(context);
    let allowed;
    try {
      allowed = await accessControlUtil.hasAccess(site, '', product);
    } catch (e) {
      if (!isEntitlementDenial(e)) {
        // TierClient / data-access failures ("Missing organization for site",
        // connection errors) are infrastructure problems, not authorization
        // decisions: surface them as 500 so they alarm.
        log.error(`Site traffic by-url access error for site ${siteId}, product ${product}: ${e.message}`);
        return internalServerError('Access validation failed');
      }
      log.info(`Site traffic by-url denied for site ${siteId}, product ${product}: ${e.message}`);
      allowed = false;
    }
    if (!allowed) {
      return forbidden(`Access denied: a valid ${product} entitlement for this site is required to view site traffic data`);
    }

    const defaults = defaultDateRange();
    const startDate = q.startDate || q.start_date || defaults.startDate;
    const endDate = q.endDate || q.end_date || defaults.endDate;
    const limit = parseLimit(q.pageSize ?? q.page_size ?? q.limit);

    // One object for both RPCs, so rows and coverage can never mix types.
    // p_traffic_type is sent only when the caller set it: the RPC defaults to
    // 'all', so callers that omit it keep working against a data service that
    // predates the parameter.
    const rpcParams = {
      p_site_id: siteId,
      p_start_date: startDate,
      p_end_date: endDate,
      ...(trafficType.value ? { p_traffic_type: trafficType.value } : {}),
    };
    // Both read the same partitions for the same window, so run them together.
    // by_url sums days away; coverage is the only way a caller can tell that a
    // missed import day is understating the totals. PostgREST reports query
    // errors in `error`; a thrown rejection (network, client bug) is caught
    // here so it is logged with the site rather than escaping the handler.
    let byUrl;
    let coverageResult;
    try {
      [byUrl, coverageResult] = await Promise.all([
        Site.postgrestService.rpc('rpc_site_traffic_by_url', { ...rpcParams, p_limit: limit }),
        Site.postgrestService.rpc('rpc_site_traffic_coverage', rpcParams),
      ]);
    } catch (e) {
      log.error(`Site traffic by-url request failed for site ${siteId}: ${e.message}`);
      return internalServerError('Failed to fetch site traffic by URL');
    }
    const { data, error } = byUrl;

    if (error) {
      log.error(`Site traffic by-url PostgREST error for site ${siteId}: ${error.message}`);
      return internalServerError('Failed to fetch site traffic by URL');
    }
    if (coverageResult.error) {
      log.error(`Site traffic coverage PostgREST error for site ${siteId}: ${coverageResult.error.message}`);
      return internalServerError('Failed to fetch site traffic by URL');
    }

    /* c8 ignore next — PostgREST guarantees non-null data when error is null */
    const rows = data ?? [];
    // The RPC always returns exactly one row; fall back to "no data" defensively.
    const coverageRow = coverageResult.data?.[0] ?? {};
    // Totals are null, not 0, when the coverage RPC predates the total_*
    // columns: a zero next to real rows would read as a valid "no data" result.
    const totals = {
      pageviews: readTotal(coverageRow, 'total_pageviews'),
      entries: readTotal(coverageRow, 'total_entries'),
      bounces: readTotal(coverageRow, 'total_bounces'),
      // Commerce totals arrived in a later data-service release, so they are
      // null on a deployment that has the traffic totals but not these yet.
      orders: readTotal(coverageRow, 'total_orders'),
      // Revenue may be a decimal: toNumber keeps the fraction.
      revenue: readTotal(coverageRow, 'total_revenue'),
      // Defined for the paid cut only: any other cut gets null so a diluted
      // all-traffic value can never reach a client. Deliberately not readTotal:
      // null (not 0) on an empty window, when not every day was measured, or
      // when the data service predates the column. A zero would read as a real
      // 0% conversion rate.
      convertingEntries: isPaid ? toNumber(coverageRow.total_converting_entries) : null,
    };
    const hasCoverageRow = Boolean(coverageResult.data?.[0]);
    const {
      pageviews, entries, bounces, orders, revenue,
    } = totals;
    const trafficTotals = { pageviews, entries, bounces };
    if (hasCoverageRow && Object.values(trafficTotals).includes(null)) {
      log.warn(`Site traffic coverage RPC returned no total_* columns for site ${siteId}; totals are null (data service predates them)`);
    } else if (hasCoverageRow && (
      orders === null || revenue === null
      || !('total_converting_entries' in coverageRow)
    )) {
      log.debug(`Site traffic coverage RPC returned no total_orders/total_revenue/total_converting_entries for site ${siteId}; those totals are null`);
    }

    return ok({
      startDate,
      endDate,
      // Echoed so a caller can refuse rows of the wrong cut (e.g. an older
      // route that ignores the parameter and returns all traffic).
      trafficType: trafficType.value ?? DEFAULT_TRAFFIC_TYPE,
      // Per site, not per row: a quiet page legitimately has no row on some
      // days, but one import writes every page of the site for a day.
      coverage: {
        daysWithData: toNumber(coverageRow.days_with_data) ?? 0,
        firstDate: coverageRow.first_date ?? null,
        lastDate: coverageRow.last_date ?? null,
      },
      // Site totals over every page of this cut, from the coverage RPC: `rows`
      // stops at the page limit, so summing rows would understate a big site.
      // Entries are the site's visits (one entry page per visit) and
      // bounces / entries is the site bounce rate. Page visits are not summed
      // because a visit counts once on every page it touches.
      totals,
      rows: rows.map((row) => ({
        host: row.host ?? '',
        urlPath: row.url_path,
        ...mapMetrics(row),
        // Paid entries whose visit placed an order (paid conversion rate =
        // convertingEntries / entries). Paid cut only: null for any other
        // trafficType, and null when not measured; never coerced to 0.
        convertingEntries: isPaid ? toNumber(row.converting_entries) : null,
      })),
    });
  };
}

// The breakdown dimensions the data service stores (one per row). Required:
// there is no sensible default, and a missing one is a caller bug.
const DIMENSIONS = ['marketing_channel', 'campaign', 'device_type'];

function parseDimension(raw) {
  const value = raw == null ? '' : String(raw).trim().toLowerCase();
  if (!DIMENSIONS.includes(value)) {
    return { error: `dimension is required and must be one of: ${DIMENSIONS.join(', ')}` };
  }
  return { value };
}

/**
 * GET /sites/:siteId/site-traffic/by-dimension
 *
 * Site-level Adobe Analytics metrics broken down by one dimension
 * (marketing channel, campaign or device type) over a date window, ranked by
 * page views. Same auth, x-product rule and date guardrail as by-url.
 */
export function createSiteTrafficByDimensionHandler() {
  return async function getSiteTrafficByDimension(context) {
    const { log, dataAccess } = context;
    const { Site } = dataAccess;

    if (!Site?.postgrestService) {
      log.error('Site traffic APIs require PostgREST (DATA_SERVICE_PROVIDER=postgres)');
      return internalServerError('Site traffic data is not available. PostgreSQL data service is required.');
    }

    const q = context.data || {};
    const startDate = q.startDate ?? q.start_date;
    const endDate = q.endDate ?? q.end_date;
    // Unlike by-url there is no default window: both dates are required.
    if (startDate == null || endDate == null) {
      log.info('Site traffic by-dimension rejected: missing startDate/endDate');
      return badRequest('startDate and endDate are required');
    }
    const rangeError = checkDateRange(q);
    if (rangeError) {
      log.info(`Site traffic by-dimension rejected (date range guardrail): ${rangeError}`);
      return badRequest(rangeError);
    }

    const dimension = parseDimension(q.dimension);
    if (dimension.error) {
      log.info(`Site traffic by-dimension rejected (${sanitizeForLog(q.dimension)}): ${dimension.error}`);
      return badRequest(dimension.error);
    }

    const trafficType = parseTrafficType(q.trafficType, q.traffic_type);
    if (trafficType.error) {
      log.info(`Site traffic by-dimension rejected (${sanitizeForLog(q.trafficType ?? q.traffic_type)}): ${trafficType.error}`);
      return badRequest(trafficType.error);
    }

    const product = context.pathInfo?.headers?.[X_PRODUCT_HEADER];
    if (!ALLOWED_PRODUCTS.includes(product)) {
      log.info(`Site traffic by-dimension rejected (${X_PRODUCT_HEADER}: ${sanitizeForLog(product)})`);
      return badRequest(`Product code required in ${X_PRODUCT_HEADER} header (one of: ${ALLOWED_PRODUCTS.join(', ')})`);
    }

    const { siteId } = context.params;
    const site = await Site.findById(siteId);
    if (!site) {
      return notFound('Site not found');
    }

    const accessControlUtil = AccessControlUtil.fromContext(context);
    let allowed;
    try {
      allowed = await accessControlUtil.hasAccess(site, '', product);
    } catch (e) {
      if (!isEntitlementDenial(e)) {
        log.error(`Site traffic by-dimension access error for site ${siteId}, product ${product}: ${e.message}`);
        return internalServerError('Access validation failed');
      }
      log.info(`Site traffic by-dimension denied for site ${siteId}, product ${product}: ${e.message}`);
      allowed = false;
    }
    if (!allowed) {
      return forbidden(`Access denied: a valid ${product} entitlement for this site is required to view site traffic data`);
    }

    const limit = parseLimit(q.pageSize ?? q.page_size ?? q.limit);
    // p_traffic_type only when the caller set it; the RPC defaults to 'all'.
    const rpcParams = {
      p_site_id: siteId,
      p_start_date: startDate,
      p_end_date: endDate,
      p_dimension: dimension.value,
      ...(trafficType.value ? { p_traffic_type: trafficType.value } : {}),
    };

    // Rows and coverage share one parameter set (minus p_limit), so they can
    // never mix dimensions or traffic types; run them together like by-url.
    let result;
    let coverageResult;
    try {
      [result, coverageResult] = await Promise.all([
        Site.postgrestService.rpc('rpc_site_traffic_breakdown', { ...rpcParams, p_limit: limit }),
        Site.postgrestService.rpc('rpc_site_traffic_breakdown_coverage', rpcParams),
      ]);
    } catch (e) {
      log.error(`Site traffic by-dimension request failed for site ${siteId}: ${e.message}`);
      return internalServerError('Failed to fetch site traffic by dimension');
    }
    const { data, error } = result;
    if (error) {
      log.error(`Site traffic by-dimension PostgREST error for site ${siteId}: ${error.message}`);
      return internalServerError('Failed to fetch site traffic by dimension');
    }
    if (coverageResult.error) {
      log.error(`Site traffic by-dimension coverage PostgREST error for site ${siteId}: ${coverageResult.error.message}`);
      return internalServerError('Failed to fetch site traffic by dimension');
    }

    /* c8 ignore next — PostgREST guarantees non-null data when error is null */
    const rows = data ?? [];
    // The RPC always returns exactly one row; fall back to "no data" defensively.
    const coverageRow = coverageResult.data?.[0] ?? {};
    return ok({
      startDate,
      endDate,
      trafficType: trafficType.value ?? DEFAULT_TRAFFIC_TYPE,
      dimension: dimension.value,
      // Days with rows for this dimension and traffic type in the window.
      coverage: {
        daysWithData: toNumber(coverageRow.days_with_data) ?? 0,
        firstDate: coverageRow.first_date ?? null,
        lastDate: coverageRow.last_date ?? null,
      },
      // Ordered by the RPC: pageviews desc, then value asc (deterministic).
      rows: rows.map((row) => ({
        value: row.value,
        ...mapMetrics(row),
      })),
    });
  };
}
