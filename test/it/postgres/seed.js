/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/* eslint-disable no-await-in-loop */
import { execFileSync, spawn } from 'child_process';
import { POSTGRES_CONTAINER } from './setup.js';

import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { scrapeJobAgeFixture } from './seed-data/scrape-job-age.js';
import { scrapeArtifactJobsFixture } from './seed-data/scrape-artifact-jobs.js';
import { IT_BRAND24_PROJECT_ID } from '../env.js';
import {
  ABV_CONSUMER_ID,
  ABV_CONSUMER_CLIENT_ID,
  ABV_CONSUMER_TECHNICAL_ACCOUNT_ID,
  ABV_CONSUMER_IMS_ORG_ID,
  ACTIVATE_PENDING_BRAND_ID,
  BRAND_CLAIMS_EMPTY_BRAND_ID,
  BRAND_CLAIMS_EMPTY_WORKSPACE_ID,
  BRAND_CLAIMS_SECOND_BRAND_ID,
  BRAND_1_ID,
  FACS_OTHER_BRAND_ID,
  FLAT_MODE_BRAND_ID,
  GEO_EXP_PUBLISHING_SCOPE_ID,
  LLMO_DATA_DELETED_SIBLING_BRAND_ID,
  LLMO_DATA_EMPTY_SLUG_BRAND_ID,
  MARKET_SITE_1_ID,
  ORG_1_ID,
  PROMPT_GENERATION_CANARY_BRAND_ID,
  SITE_1_ID,
  SITE_2_ID,
} from '../shared/seed-ids.js';
import { organizations } from './seed-data/organizations.js';
import { facsAccessMappingAuditEvents } from './seed-data/facs-access-mapping-audit-events.js';
import { facsAccessMappings } from './seed-data/facs-access-mappings.js';
import {
  facsListReadsBrands,
  facsListReadsMappings,
  facsListReadsOpportunities,
  facsListReadsViewBrandSites,
  facsListReadsViewOpportunities,
  facsListReadsViewSiteEnrollments,
  facsListReadsViewSites,
  facsListReadsViewSuggestions,
} from './seed-data/facs-list-reads.js';
import { sites } from './seed-data/sites.js';
import { agenticTrafficDaily, agenticTrafficWeekly } from './seed-data/agentic-traffic-by-user-agent.js';
import { audits } from './seed-data/audits.js';
import { opportunities } from './seed-data/opportunities.js';
import { opportunityUrls } from './seed-data/opportunity-urls.js';
import { narrativeOpportunities, narrativeSuggestions } from './seed-data/opportunity-view.js';
import { agenticOpportunities, agenticSuggestions } from './seed-data/opportunity-view-agentic.js';
import { citedOpportunities, citedSuggestions } from './seed-data/opportunity-view-cited.js';
import { linkedinOpportunities, linkedinSuggestions } from './seed-data/opportunity-view-linkedin.js';
import { wikipediaOpportunities, wikipediaSuggestions } from './seed-data/opportunity-view-wikipedia.js';
import { robotsOpportunities, robotsSuggestions } from './seed-data/opportunity-view-robots.js';
import { infoGainOpportunities, infoGainSuggestions } from './seed-data/opportunity-view-info-gain.js';
import { competitorOpportunities, competitorSuggestions } from './seed-data/opportunity-view-competitor.js';
import { pageTocOpportunities, pageTocSuggestions } from './seed-data/opportunity-view-page-toc.js';
import { pageMetaOpportunities, pageMetaSuggestions } from './seed-data/opportunity-view-page-meta.js';
import { pageCommerceOpportunities, pageCommerceSuggestions } from './seed-data/opportunity-view-page-commerce.js';
import {
  prerenderOpportunities,
  prerenderSuggestions,
  prerenderSites,
  prerenderSiteEnrollments,
  prerenderExperiments,
} from './seed-data/opportunity-view-prerender.js';
import {
  indexSites,
  indexSiteEnrollments,
  indexBrands,
  indexBrandUrls,
  indexOpportunities,
  indexPageSuggestions,
  indexSuggestions,
} from './seed-data/opportunity-view-index.js';
import { opportunitySemanticEmbedding } from './seed-data/opportunity-semantic-embedding.js';
import { semanticQueryEmbedding } from './seed-data/semantic-query-embedding.js';
import { suggestionSemanticEmbedding } from './seed-data/suggestion-semantic-embedding.js';
import {
  brandSemanticEmbedding,
  brandSemanticQueryEmbedding,
} from './seed-data/brand-semantic-embedding.js';
import { suggestions } from './seed-data/suggestions.js';
import { suggestionUrls } from './seed-data/suggestion-urls.js';
import { fixes, fixEntitySuggestions } from './seed-data/fixes.js';
import { experiments } from './seed-data/experiments.js';
import { geoExperiments } from './seed-data/geo-experiments.js';
import { siteTopPages } from './seed-data/site-top-pages.js';
import { entitlements } from './seed-data/entitlements.js';
import { siteEnrollments } from './seed-data/site-enrollments.js';
import { projects } from './seed-data/projects.js';
import { sentimentTopics } from './seed-data/sentiment-topics.js';
import { sentimentGuidelines } from './seed-data/sentiment-guidelines.js';
import { auditUrls } from './seed-data/audit-urls.js';
import { trialUsers } from './seed-data/trial-users.js';
import { trialUserActivities } from './seed-data/trial-user-activities.js';
import { asyncJobs, aliasReconciliationPlanJobs } from './seed-data/async-jobs.js';
import { oaeValidations } from './seed-data/oae-validations.js';
import { consumers } from './seed-data/consumers.js';
import { plgOnboardings } from './seed-data/plg-onboardings.js';
import { siteImsOrgAccesses } from './seed-data/site-ims-org-accesses.js';
import { brands } from './seed-data/brands.js';
import {
  profileBrands, profileBrandSites, profileMappings, profileSites,
} from './seed-data/brand-profile.js';
import { brandSites } from './seed-data/brand-sites.js';
import { projectionAudits } from './seed-data/projection-audits.js';
import { featureFlags } from './seed-data/feature-flags.js';
import { prompts } from './seed-data/prompts.js';
import { brandPresenceExecutions } from './seed-data/brand-presence-executions.js';
import {
  brandSemrushProjects,
  brandClaimsEmptyProject,
  brandClaimsMetadataProject,
  sentimentAnalysisBrandSemrushProject,
  defaultMarketFlatProjects,
} from './seed-data/brand-semrush-projects.js';
import { taskManagementConnections } from './seed-data/task-management-connections.js';
import { tickets } from './seed-data/tickets.js';
import { ticketSuggestions } from './seed-data/ticket-suggestions.js';
import {
  tokenOpportunitySummaryFixes,
  tokenOpportunitySummaryOpportunities,
  tokenOpportunitySummaryGrantGroups,
  tokenOpportunitySummarySuggestions,
  tokenOpportunitySummaryTokens,
} from './seed-data/tokens.js';

const POSTGREST_PORT = process.env.IT_POSTGREST_PORT || '3300';
const POSTGREST_URL = `http://localhost:${POSTGREST_PORT}`;
export { POSTGRES_CONTAINER };
export const POSTGRES_DB = 'mysticat';

/**
 * Inserts rows into a PostgREST table with one bulk request.
 * Seed rows carry different optional keys, so the request lists the union of their keys in
 * `columns` and sends `Prefer: missing=default`: a key a row omits takes the column default,
 * exactly as a single-row insert without that key would.
 */
async function insertRows(table, rows, { asWriter = false } = {}) {
  if (rows.length === 0) {
    return;
  }
  // Most tables grant INSERT to postgrest_anon (default), so the unauthenticated
  // seed works. Append-only audit tables revoke anon INSERT (writer-only), so
  // pass { asWriter: true } to seed them with the postgrest_writer JWT.
  const headers = {
    'Content-Type': 'application/json',
    Prefer: 'return=minimal, missing=default',
  };
  if (asWriter) {
    headers.Authorization = `Bearer ${POSTGREST_WRITER_JWT}`;
  }
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].join(',');
  const res = await fetch(`${POSTGREST_URL}/${table}?columns=${encodeURIComponent(columns)}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(rows),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Failed to seed ${table}: ${res.status} ${text}`);
  }
}

export function seedAgenticTrafficByUserAgentFixture() {
  // Serving tables are not writable by the HTTP writer. Seed only the disposable IT DB
  // through its existing owner connection; do not broaden application-role grants.
  const statements = [
    'SELECT * FROM wrpc_create_agentic_traffic_daily_partition(2026, 11);',
    "SELECT * FROM wrpc_create_agentic_traffic_weekly_partition('2026-11-02'::date);",
    ...[
      ['agentic_traffic_daily', 'traffic_date', agenticTrafficDaily],
      ['agentic_traffic_weekly', 'week_start', agenticTrafficWeekly],
    ].map(([table, dateColumn, rows]) => {
      const columns = `site_id, ${dateColumn}, host, platform, agent_type, user_agent, http_status, url_path, page_type, hits`;
      const json = JSON.stringify(rows).replaceAll("'", "''");
      return `INSERT INTO public.${table} (${columns}) SELECT ${columns}`
        + ` FROM jsonb_populate_recordset(NULL::public.${table}, '${json}'::jsonb);`;
    }),
  ];
  execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB,
    '-v', 'ON_ERROR_STOP=1', '-c', statements.join(' '),
  ], { stdio: 'pipe', timeout: 10_000 });
}

export async function seedScrapeJobAgeFixture() {
  const { jobs, urls } = scrapeJobAgeFixture();
  await insertRows('scrape_jobs', jobs);
  await insertRows('scrape_urls', urls);
}

export async function seedScrapeArtifactJobsFixture() {
  await insertRows('scrape_jobs', scrapeArtifactJobsFixture(), { batch: true });
}

export async function seedAliasReconciliationPlanFixture() {
  await insertRows('async_jobs', aliasReconciliationPlanJobs, { asWriter: true });
}

/**
 * Clears all test data via targeted DELETEs instead of TRUNCATE.
 * TRUNCATE acquires ACCESS EXCLUSIVE locks on every table even when empty.
 * DELETE from root tables avoids those locks, but cascade cost grows with the
 * schema. Measure SQL and Docker invocation time separately when profiling resets.
 *
 * Strategy (from mysticat-data-service#176):
 * 1. Delete blocker tables (ON DELETE RESTRICT/SET NULL or standalone)
 * 2. Delete root table (organizations) - CASCADE handles all children
 *
 * site_ims_org_accesses.organization_id and target_organization_id reference
 * organizations with ON DELETE RESTRICT, so grants must be cleared before
 * deleting organizations. access_grant_logs and facs_access_mappings use TEXT
 * columns (no FK to organizations) but are cleared for test isolation.
 * blackboard_fact has no FK to organizations/sites either (website_id is a
 * plain varchar, mystique-owned) - it isn't touched by the organizations
 * CASCADE, so it's cleared explicitly here too (see seedAuditScopePages below).
 * brand_context.organization_id is ON DELETE RESTRICT as well, so Brand
 * Context records (seedBrandContextFixture) are cleared before organizations.
 * brand_context_profiles (the profile rows of seedBrandContextDetailsFixture)
 * is ON DELETE RESTRICT too; the other brand_context_* tables cascade.
 * suggestion_grants.token_id references tokens with ON DELETE RESTRICT, so the grants (written
 * by the opportunity fixtures) go first; the two agentic traffic tables are cleared
 * explicitly as well.
 * serenity_prompt_deletion has no FKs at all, so it is cleared explicitly. The DO block skips it
 * on a data-service image that predates the table.
 *
 * The DELETEs run in one psql session kept open across resets. The organizations cascade fires
 * about 150 FK triggers, many on partitioned tables; PostgreSQL caches their plans per session,
 * so a fresh session per reset re-plans every one of them and the cascade costs many times more.
 */
const CLEAR_SQL = 'DELETE FROM access_grant_logs;'
    + 'DELETE FROM facs_access_mappings;'
    + 'DELETE FROM facs_access_mapping_audit_events;'
    + 'DELETE FROM site_ims_org_accesses;'
    + 'DELETE FROM plg_onboardings;'
    + 'DELETE FROM consumers;'
    + 'DELETE FROM idempotency_keys;'
    + 'DELETE FROM async_jobs;'
    + 'DELETE FROM scrape_urls;'
    + 'DELETE FROM scrape_jobs;'
    + 'DELETE FROM projection_audit;'
    + 'DELETE FROM blackboard_fact;'
    + 'DELETE FROM semantic_query_embedding;'
    + 'DELETE FROM suggestion_grants;'
    + 'DELETE FROM agentic_traffic_weekly;'
    + 'DELETE FROM agentic_traffic_daily;'
    + 'DELETE FROM agentic_traffic;'
    + 'DELETE FROM brand_context;'
    + "DO 'BEGIN IF to_regclass(''public.brand_context_profiles'') IS NOT NULL THEN "
    + "DELETE FROM brand_context_profiles; END IF; END';"
    + 'DELETE FROM brand_primary_binding_qualifications;'
    + "DO 'BEGIN IF to_regclass(''public.serenity_prompt_deletion'') IS NOT NULL THEN "
    + "DELETE FROM serenity_prompt_deletion; END IF; END';"
    + 'DELETE FROM organizations;';

const CLEAR_TIMEOUT_MS = 10_000;
let clearSession;
let clearCount = 0;

function openClearSession() {
  const proc = spawn('docker', [
    'exec', '-i', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB, '-q', '-At',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  const session = { proc, stdout: '', stderr: '' };
  proc.stdout.on('data', (chunk) => {
    session.stdout += chunk;
  });
  proc.stderr.on('data', (chunk) => {
    session.stderr += chunk;
  });
  proc.on('close', () => {
    if (clearSession === session) {
      clearSession = undefined;
    }
  });
  return session;
}

/** Ends the psql session held by clearData; the harness calls it before stopping containers. */
export function closeClearSession() {
  clearSession?.proc.stdin.end();
  clearSession = undefined;
}

async function clearData() {
  clearSession ??= openClearSession();
  const session = clearSession;
  clearCount += 1;
  const marker = `__clear_done_${clearCount}__`;
  session.stdout = '';
  session.stderr = '';
  session.proc.stdin.write(`${CLEAR_SQL}\n\\echo ${marker}\n`);
  const deadline = Date.now() + CLEAR_TIMEOUT_MS;
  while (!session.stdout.includes(marker)) {
    if (Date.now() > deadline || session.proc.exitCode !== null) {
      session.proc.kill();
      throw new Error(`Failed to clear test data: ${session.stderr || 'psql session timed out or exited'}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  if (session.stderr.includes('ERROR')) {
    throw new Error(`Failed to clear test data: ${session.stderr}`);
  }
}

const REFERRAL_SOURCE_TABLES = {
  optel: 'referral_traffic_optel',
  cdn: 'referral_traffic_cdn',
  adobe_analytics: 'referral_traffic_adobe_analytics',
  ga4: 'referral_traffic_ga4',
  cja: 'referral_traffic_cja',
};

/**
 * Seeds referral-traffic source *presence* for the has-data IT.
 *
 * Clears all five `referral_traffic_*` tables, then inserts one minimal row per
 * requested source. Dates default to today UTC and can be overridden per source
 * via `datesBySource`. Unknown sources throw before any Docker call.
 *
 * Partitions: each row is inserted per its date's month. The image is assumed
 * to ship a partition for the CURRENT month; for any other month (or if the
 * current-month partition is missing) only the "no partition of relation"
 * check_violation is caught and a `<table>_itseed_YYYY_MM` partition for that
 * calendar month is created, then the insert is retried. Any other
 * check_violation is re-raised. If an existing partition (e.g. a default or
 * differently-bounded one) overlaps the month, the CREATE fails and
 * ON_ERROR_STOP surfaces it rather than hiding the overlap. Created
 * partitions persist and are emptied (not dropped) by later calls.
 * Runs as postgres via psql to bypass grants.
 *
 * Keep siteId/source inputs trusted constants only (canonical seed UUIDs and
 * the whitelisted source-to-table map), never request-derived values.
 *
 * @param {string} siteId  Site the rows belong to (a canonical seed UUID).
 * @param {Array<'optel'|'cdn'|'adobe_analytics'|'ga4'|'cja'>} sources Sources to
 *   mark present; pass [] to clear all five (test cleanup).
 * @param {Object<string, string>} datesBySource UTC date (YYYY-MM-DD) per source.
 */
export function seedReferralPresence(siteId, sources = [], datesBySource = {}) {
  sources.forEach((source) => {
    if (!Object.hasOwn(REFERRAL_SOURCE_TABLES, source)) {
      throw new Error(`Unknown referral source: ${source}`);
    }
  });
  const today = new Date().toISOString().slice(0, 10);
  const statements = [
    ...Object.values(REFERRAL_SOURCE_TABLES).map((t) => `DELETE FROM ${t};`),
    ...sources.map((source) => {
      const table = REFERRAL_SOURCE_TABLES[source];
      const date = datesBySource[source] ?? today;
      const [year, month] = date.split('-').map(Number);
      const monthStart = `${date.slice(0, 7)}-01`;
      const nextMonth = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
      const insert = `INSERT INTO ${table} (site_id, traffic_date, url_path, pageviews) VALUES ('${siteId}', '${date}', '/it-seed', 1);`;
      return `DO $$ BEGIN ${insert} EXCEPTION WHEN check_violation THEN `
        + "IF SQLERRM LIKE 'no partition of relation%' THEN "
        + `CREATE TABLE IF NOT EXISTS ${table}_itseed_${date.slice(0, 7).replace('-', '_')} `
        + `PARTITION OF ${table} FOR VALUES FROM ('${monthStart}') TO ('${nextMonth}'); `
        + `${insert} ELSE RAISE; END IF; END; $$;`;
    }),
  ];
  execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB,
    '-v', 'ON_ERROR_STOP=1', '-c', statements.join(' '),
  ], { stdio: 'pipe', timeout: 10_000 });
}

/**
 * Seeds `site_traffic_adobe_analytics` rows for the site-traffic IT.
 *
 * Clears the table, then inserts the given rows. Rows go into an on-demand
 * far-future (2099) partition, so they cannot collide with the image's real
 * monthly partitions. Runs as the `postgres`
 * superuser via psql: the table is written only by the import RPC in
 * production, and that RPC needs S3.
 *
 * Keep inputs trusted constants only (canonical seed UUIDs and fixed test
 * paths), never request-derived values: they are interpolated into SQL.
 *
 * @param {Array<{ siteId: string, date: string, host?: string, urlPath: string,
 *   pageviews: number, entries?: number, bounces?: number, visitors?: number,
 *   trafficType?: string, orders?: number, revenue?: number }>} rows
 *   Rows to insert; pass [] to clear the table (test cleanup).
 */
export function seedSiteTraffic(rows = []) {
  const statements = [
    'DELETE FROM site_traffic_adobe_analytics;',
    "CREATE TABLE IF NOT EXISTS site_traffic_adobe_analytics_itseed PARTITION OF site_traffic_adobe_analytics FOR VALUES FROM ('2099-01-01') TO ('2099-02-01');",
    // traffic_type, orders and revenue are only written when a row sets them,
    // so seeding plain rows keeps the table defaults (data-service#48, #97).
    ...rows.map((r) => {
      const extra = [
        ['traffic_type', r.trafficType && `'${r.trafficType}'`],
        ['orders', r.orders],
        ['revenue', r.revenue],
      ].filter(([, v]) => v !== undefined && v !== null && v !== '');
      return 'INSERT INTO site_traffic_adobe_analytics '
        + `(site_id, traffic_date, host, url_path, pageviews, entries, bounces, visitors${extra.map(([c]) => `, ${c}`).join('')}) `
        + `VALUES ('${r.siteId}', '${r.date}', '${r.host ?? ''}', '${r.urlPath}', `
        + `${r.pageviews}, ${r.entries ?? 0}, ${r.bounces ?? 0}, ${r.visitors ?? 0}${extra.map(([, v]) => `, ${v}`).join('')});`;
    }),
  ];
  execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB,
    '-v', 'ON_ERROR_STOP=1', '-c', statements.join(' '),
  ], { stdio: 'pipe', timeout: 10_000 });
}

/**
 * Seeds `site_traffic_adobe_analytics_breakdown` rows (one per site, day,
 * traffic type, dimension, value) into a 2099-01 IT partition. The table and
 * `rpc_site_traffic_breakdown*` ship in a data-service release newer than the
 * pinned IT image; only the skipped by-dimension IT cases call this.
 * @param {object[]} rows - { siteId, date, dimension, value, pageviews,
 *   trafficType?, entries?, bounces? }
 */
export function seedSiteTrafficBreakdown(rows = []) {
  const statements = [
    'DELETE FROM site_traffic_adobe_analytics_breakdown;',
    "CREATE TABLE IF NOT EXISTS site_traffic_adobe_analytics_breakdown_itseed PARTITION OF site_traffic_adobe_analytics_breakdown FOR VALUES FROM ('2099-01-01') TO ('2099-02-01');",
    ...rows.map((r) => 'INSERT INTO site_traffic_adobe_analytics_breakdown '
      + '(site_id, traffic_date, traffic_type, dimension, value, pageviews, entries, bounces) '
      + `VALUES ('${r.siteId}', '${r.date}', '${r.trafficType ?? 'all'}', '${r.dimension}', '${r.value}', `
      + `${r.pageviews}, ${r.entries ?? 0}, ${r.bounces ?? 0});`),
  ];
  execFileSync('docker', [
    'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', POSTGRES_DB,
    '-v', 'ON_ERROR_STOP=1', '-c', statements.join(' '),
  ], { stdio: 'pipe', timeout: 10_000 });
}

/**
 * Seeds all tables, parallelizing inserts within each FK dependency level.
 *
 * Level 0: no FK deps
 * Level 1: depend on organizations
 * Level 2: depend on sites
 * Level 3: depend on opportunities, audits, topics, trial_users
 * Level 4: depend on fix_entities + suggestions
 */
async function seed() {
  // Level 0: no dependencies
  await Promise.all([
    insertRows('organizations', organizations),
    insertRows('async_jobs', asyncJobs),
    insertRows('consumers', consumers),
    insertRows('projection_audit', projectionAudits),
    insertRows('facs_access_mapping_audit_events', facsAccessMappingAuditEvents, { asWriter: true }),
    insertRows('facs_access_mappings', facsAccessMappings),
  ]);

  // Level 1a: depend on organizations
  await Promise.all([
    insertRows('projects', projects),
    insertRows('entitlements', entitlements),
    insertRows('trial_users', trialUsers),
    // feature_flags grants INSERT to postgrest_writer only (SELECT to anon), so
    // seed it with the writer JWT — same as the append-only audit tables.
    insertRows('feature_flags', featureFlags, { asWriter: true }),
    insertRows('task_management_connections', taskManagementConnections),
  ]);

  // Level 1b: depend on projects
  await insertRows('sites', sites);

  // Level 2: depend on sites
  // brands.site_id → sites.id, and chk_active_brand_has_site_id requires an
  // active brand to carry a site_id, so brands must seed after sites.
  await Promise.all([
    insertRows('brands', brands),
    insertRows('audits', audits),
    insertRows('opportunities', opportunities),
    insertRows('site_enrollments', siteEnrollments),
    insertRows('site_ims_org_accesses', siteImsOrgAccesses),
    insertRows('experiments', experiments),
    insertRows('site_top_pages', siteTopPages),
    insertRows('plg_onboardings', plgOnboardings),
    insertRows('trial_user_activities', trialUserActivities),
    insertRows('sentiment_topics', sentimentTopics),
  ]);

  // Level 3: depend on opportunities, audits, topics, brands + sites
  await Promise.all([
    insertRows('suggestions', suggestions),
    insertRows('fix_entities', fixes),
    insertRows('audit_urls', auditUrls),
    insertRows('sentiment_guidelines', sentimentGuidelines),
    insertRows('brand_sites', brandSites),
    insertRows('tickets', tickets),
    insertRows('opportunity_urls', opportunityUrls),
    insertRows('opportunity_semantic_embedding', opportunitySemanticEmbedding),
  ]);

  // Global query-embedding cache (no FK to organizations, so it is cleared explicitly in
  // clearData rather than via the organizations cascade).
  await insertRows('semantic_query_embedding', semanticQueryEmbedding);

  // Level 4: depend on fix_entities + suggestions + tickets
  await Promise.all([
    insertRows('fix_entity_suggestions', fixEntitySuggestions),
    insertRows('ticket_suggestions', ticketSuggestions),
    insertRows('oae_validations', oaeValidations),
    insertRows('suggestion_urls', suggestionUrls),
    insertRows('suggestion_semantic_embedding', suggestionSemanticEmbedding),
  ]);
}

export async function seedGeoExperimentFixture() {
  await insertRows('geo_experiments', geoExperiments);
}

export async function seedGeoExperimentPublishingScopeFixture(brandId = BRAND_1_ID, metadata = {}) {
  await insertRows('geo_experiments', [{
    ...geoExperiments[0],
    id: GEO_EXP_PUBLISHING_SCOPE_ID,
    site_id: MARKET_SITE_1_ID,
    opportunity_id: null,
    prompts_location: null,
    insights_location: null,
    insights_list: [],
    metadata: { ...metadata, brandId },
  }]);
}

/**
 * Optional per-test fixture: a prompt carrying an `intent` plus a
 * brand_presence_executions row referencing it. NOT part of the baseline seed —
 * other suites (e.g. categories-prompts) count prompts under ORG_1/BRAND_1 and
 * assume an empty baseline, so this is seeded only by the topic-prompts IT after
 * resetPostgres(). Cleared by the next suite's clearData (organizations CASCADE).
 */
export async function seedBrandPresenceIntentFixture() {
  await insertRows('prompts', prompts); // FK: BPE.prompt_id → prompts.id
  await insertRows('brand_presence_executions', brandPresenceExecutions);
}

/**
 * Optional per-test fixture: three `brand_to_semrush_projects` rows under
 * BRAND_1 (live whole-country, soft-deleted, non-country) for the brand-markets
 * IT (test/it/shared/tests/brand-markets.js). NOT part of the baseline seed —
 * a `sites.js` IT relies on BRAND_1 carrying zero mapping rows in the baseline,
 * so this is seeded only by that suite after its own resetPostgres().
 */
export async function seedBrandMarketsFixture() {
  // brand_to_semrush_projects does not grant INSERT to postgrest_anon, so seed
  // with the writer JWT (same as feature_flags above).
  await insertRows('brand_to_semrush_projects', brandSemrushProjects, { asWriter: true });
}

/**
 * Optional per-suite fixture: BRAND_1's semantic index rows (repeated for a brand of another
 * org, to prove the search stays in its brand) and the cached vectors of the queries
 * the brand-semantic-index IT sends. NOT part of the baseline seed, so only that suite depends on
 * the `brand_semantic_embedding` table; cleared by the next resetPostgres (organizations CASCADE,
 * `DELETE FROM semantic_query_embedding`).
 */
export async function seedBrandSemanticIndexFixture() {
  await insertRows('semantic_query_embedding', brandSemanticQueryEmbedding);
  await insertRows('brand_semantic_embedding', [
    ...brandSemanticEmbedding(BRAND_1_ID),
    ...brandSemanticEmbedding(ACTIVATE_PENDING_BRAND_ID),
  ]);
}

// BRAND_1 starts without a Brand24 project or entitlement; only the Market Discovery suite opts
// in. Granting needs ORG_1's serenity flag from the baseline seed.
export async function seedMarketDiscoveryFixture() {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
  };
  const res = await fetch(`${POSTGREST_URL}/brands?id=eq.${BRAND_1_ID}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ brand24_project_id: IT_BRAND24_PROJECT_ID }),
  });
  if (!res.ok) {
    throw new Error(`Failed to seed brands.brand24_project_id: ${res.status} ${await res.text()}`);
  }
  const grant = await fetch(`${POSTGREST_URL}/rpc/wrpc_set_brand24_enabled`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      p_organization_id: ORG_1_ID,
      p_brand_id: BRAND_1_ID,
      p_enabled: true,
      p_updated_by: 'it-seed',
    }),
  });
  if (!grant.ok) {
    throw new Error(`Failed to seed the Brand24 entitlement: ${grant.status} ${await grant.text()}`);
  }
}

export async function seedBrandClaimsHeadFixture({ metadataOnly = false } = {}) {
  await seedBrandMarketsFixture();
  await insertRows('brands', [{
    id: BRAND_CLAIMS_EMPTY_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'Empty Claims IT Brand',
    site_id: SITE_2_ID,
    semrush_sub_workspace_id: BRAND_CLAIMS_EMPTY_WORKSPACE_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  }]);
  await insertRows('brand_to_semrush_projects', [
    metadataOnly ? brandClaimsMetadataProject : brandClaimsEmptyProject,
  ], { asWriter: true });
}

export async function seedBrandClaimsSnapshotAccessFixture() {
  await insertRows(
    'facs_access_mappings',
    facsListReadsMappings.filter((row) => row.resource_id === BRAND_1_ID),
  );
}

export async function seedSentimentAnalysisProjectFixture() {
  await insertRows(
    'brand_to_semrush_projects',
    [sentimentAnalysisBrandSemrushProject],
    { asWriter: true },
  );
}

/**
 * Optional per-test fixture: an ORG_1 brand with NO Semrush sub-workspace (flat mode),
 * for the Brand Presence elements IT's 404 `subWorkspaceRequired` case. Pending with no
 * primary site (mirrors the activate-brand conflict fixture) so it cannot collide with
 * `brands_base_site_unique`. NOT part of the baseline seed — brand-count ITs assume ORG_1
 * holds only BRAND_1; cleared by the next resetPostgres (organizations CASCADE).
 */
export async function seedFlatModeBrandFixture() {
  await insertRows('brands', [{
    id: FLAT_MODE_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'Flat Mode IT Brand',
    site_id: null,
    status: 'pending',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  }]);
}

export async function seedDefaultMarketFlatFixture() {
  await seedFlatModeBrandFixture();
  await insertRows('brand_to_semrush_projects', defaultMarketFlatProjects, { asWriter: true });
}

/**
 * Optional per-test fixture for the prompt generation brand canary IT: the allowlisted
 * ORG_1 canary brand (pending, no primary site, so it cannot collide with
 * `brands_base_site_unique`), plus one `base_url` and one `base_url_mystique` prompt on
 * both that brand and the unlisted BRAND_1, so the onboarding_plg source each listing
 * hides is observable. NOT part of the baseline seed — brand-count ITs assume ORG_1 holds
 * only BRAND_1; cleared by the next resetPostgres (organizations CASCADE).
 */
export async function seedPromptGenerationCanaryFixture() {
  await insertRows('brands', [{
    id: PROMPT_GENERATION_CANARY_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'Prompt Generation Canary IT Brand',
    site_id: null,
    status: 'pending',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  }]);
  const plgPrompt = (brandId, source) => ({
    organization_id: ORG_1_ID,
    brand_id: brandId,
    prompt_id: `canary-it-${brandId.slice(0, 8)}-${source}`,
    name: `Canary IT ${source}`,
    text: `canary it prompt from ${source}`,
    regions: ['us'],
    status: 'active',
    origin: 'ai',
    source,
  });
  await insertRows('prompts', [PROMPT_GENERATION_CANARY_BRAND_ID, BRAND_1_ID]
    .flatMap((brandId) => [plgPrompt(brandId, 'base_url'), plgPrompt(brandId, 'base_url_mystique')]));
}

export async function seedActivationDuplicateNameFixture() {
  const response = await fetch(`${POSTGREST_URL}/brands?id=eq.${BRAND_1_ID}&organization_id=eq.${ORG_1_ID}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
      Prefer: 'return=representation',
    },
    body: JSON.stringify({ status: 'pending', created_by: 'llmo-slack-onboarding' }),
  });
  if (!response.ok || (await response.json()).length !== 1) {
    throw new Error(`Failed to seed activation draft: ${response.status}`);
  }
  await insertRows('brands', [{
    id: FLAT_MODE_BRAND_ID,
    organization_id: ORG_1_ID,
    name: ' test brand ',
    site_id: SITE_2_ID,
    status: 'active',
    origin: 'human',
    updated_by: 'seed',
  }]);
}

export async function seedActivationSiteConflictFixture() {
  const ownerId = 'af829500-0000-4000-8000-000000000010';
  await insertRows('brands', [{
    id: ownerId,
    organization_id: ORG_1_ID,
    name: 'Occupied Activation Target',
    site_id: SITE_2_ID,
    semrush_sub_workspace_id: 'af829500-0000-4000-8000-000000000011',
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  }]);
  return ownerId;
}

/**
 * Optional per-test fixture: a second active ORG_1 brand linked to SITE_1 through a
 * brand_sites row, so the Brand Claims ITs exercise explicit scope on a multi-brand
 * site. Anchored at SITE_2 to satisfy the active-brand constraint without conflicting
 * with `brands_base_site_unique`, which BRAND_1 holds for SITE_1. NOT part of the baseline
 * seed — brand-count ITs assume ORG_1 holds only BRAND_1; cleared by the next
 * resetPostgres (organizations CASCADE).
 */
export async function seedBrandClaimsSecondBrandFixture() {
  await insertRows('brands', [{
    id: BRAND_CLAIMS_SECOND_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'Second Claims IT Brand',
    site_id: SITE_2_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  }]);
  await insertRows('brand_sites', [{
    organization_id: ORG_1_ID,
    brand_id: BRAND_CLAIMS_SECOND_BRAND_ID,
    site_id: SITE_1_ID,
    paths: ['/'],
    updated_by: 'seed',
  }]);
}

/**
 * Optional per-test fixture: makes SITE_2 a multi-brand site for the LLMO data `brandId` IT.
 * An active ORG_1 brand named '日本語' (empty EDS slug) is SITE_2's primary brand, next to a
 * soft-deleted sibling that `brands_base_site_unique` allows. Mystique counts the deleted row
 * too, so SITE_2 resolves to a per-brand folder. NOT part of the baseline seed; cleared by the
 * next resetPostgres (organizations CASCADE).
 */
export async function seedLlmoDataBrandFolderFixture() {
  await insertRows('brands', [{
    id: LLMO_DATA_EMPTY_SLUG_BRAND_ID,
    organization_id: ORG_1_ID,
    name: '日本語',
    site_id: SITE_2_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  }, {
    id: LLMO_DATA_DELETED_SIBLING_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'Deleted Sibling',
    site_id: SITE_2_ID,
    status: 'deleted',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  }]);
}

/**
 * Optional per-test fixture for the FACS suite: links FACS_OTHER_BRAND (ORG_1, based at
 * SITE_2) to SITE_1 through a brand_sites row, so SITE_1 has a second brand the suite's
 * BRAND_1 viewers hold no grant on. Seeded after seedFacsListReadsFixture; cleared by the
 * next resetPostgres (organizations CASCADE).
 */
export async function seedFacsOtherBrandOnSite1Fixture() {
  await insertRows('brand_sites', [{
    organization_id: ORG_1_ID,
    brand_id: FACS_OTHER_BRAND_ID,
    site_id: SITE_1_ID,
    paths: ['/'],
    updated_by: 'seed',
  }]);
}

/**
 * Optional per-test fixture (LLMO-7617): Brand Foundation review candidates for an ORG_1
 * brand, written directly with a non-customer `source` the way the discovery projector
 * does. One per review state: pending (listed only with ?include=candidates), active (an
 * accepted discovery, part of the operational brand) and ignored (rejected, never listed).
 * Cleared by the next resetPostgres (organizations CASCADE).
 */
export async function seedBrandBoundConfigurationFixture(brandId) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
  };
  const response = await fetch(`${POSTGREST_URL}/brands?id=eq.${brandId}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ semrush_sub_workspace_id: `it-regions-${brandId}`, regions: ['US'] }),
  });
  if (!response.ok) {
    throw new Error(`Failed to bind configuration fixture: ${response.status}`);
  }
  const base = { organization_id: ORG_1_ID, brand_id: brandId, updated_by: 'seed' };
  await insertRows('competitors', [
    {
      ...base,
      name: 'Accepted discovery',
      url: 'https://accepted-discovery.example',
      regions: ['US'],
      source: 'discovered',
      status: 'active',
    },
    {
      ...base,
      name: 'Rejected discovery',
      url: 'https://rejected-discovery.example',
      regions: ['US'],
      source: 'discovered',
      status: 'ignored',
    },
  ], { asWriter: true });
  return async () => {
    const read = await fetch(
      `${POSTGREST_URL}/brands?id=eq.${brandId}&select=*,brand_aliases(*),competitors(*),brand_social_accounts(*),brand_earned_sources(*),brand_associated_brands(*)`,
      { headers },
    );
    if (!read.ok) {
      throw new Error(`Failed to read configuration fixture: ${read.status}`);
    }
    return (await read.json())[0];
  };
}

export async function seedBrandReviewCandidatesFixture(brandId) {
  const base = { organization_id: ORG_1_ID, brand_id: brandId, updated_by: 'seed' };
  const competitor = (name, source, status) => ({
    ...base,
    name,
    url: `https://${name.toLowerCase().replaceAll(' ', '-')}.example`,
    aliases: [],
    regions: [],
    source,
    status,
  });
  await insertRows('competitors', [
    competitor('Found Rival', 'discovered', 'pending'),
    competitor('Accepted Rival', 'ai_generated', 'active'),
    competitor('Rejected Rival', 'discovered', 'ignored'),
  ], { asWriter: true });
  await insertRows('brand_associated_brands', [{
    ...base,
    name: 'Found Sub',
    url: 'https://found-sub.example.com',
    regions: [],
    source: 'ai_generated',
    status: 'pending',
  }], { asWriter: true });
}

export async function withCompetitorWriteBlocked(brandId, name, run) {
  const literal = (value) => `'${value.replace(/'/g, "''")}'`;
  const args = ['exec', '-i', POSTGRES_CONTAINER, 'psql', '-U', 'postgres',
    '-d', POSTGRES_DB, '-At', '-v', 'ON_ERROR_STOP=1'];
  const locker = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '';
  let errors = '';
  locker.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const exited = new Promise((resolve, reject) => {
    locker.on('error', reject);
    locker.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(errors))));
  });
  const ready = new Promise((resolve) => {
    locker.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes('competitor_lock_ready')) {
        resolve();
      }
    });
  });
  let released = false;
  const release = async () => {
    if (!released) {
      released = true;
      locker.stdin.end('COMMIT;\n');
    }
    await exited;
  };
  const waitForBlocked = async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const blocked = execFileSync('docker', [
        'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres',
        '-d', POSTGRES_DB, '-At', '-c',
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query ILIKE '%competitors%');",
      ], { encoding: 'utf8', timeout: 5000 }).trim();
      if (blocked === 't') {
        return;
      }
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
    }
    throw new Error('Competitor PATCH did not reach its blocked child write');
  };
  locker.stdin.write(`BEGIN;\nSELECT id FROM competitors WHERE brand_id = ${literal(brandId)} AND name = ${literal(name)} FOR UPDATE;\n\\echo competitor_lock_ready\n`);
  let timer;
  let failure;
  let result;
  try {
    await Promise.race([
      ready,
      exited.then(() => {
        throw new Error('Competitor lock ended before acquisition');
      }),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Competitor lock acquisition timed out')), 10000);
      }),
    ]);
    result = await run(waitForBlocked, release);
  } catch (error) {
    failure = error;
  } finally {
    clearTimeout(timer);
    try {
      await release();
    } catch (cleanupError) {
      failure = failure
        ? new AggregateError([failure, cleanupError], 'Competitor race and lock cleanup failed')
        : cleanupError;
    }
  }
  if (failure) {
    throw failure;
  }
  return result;
}

/**
 * Optional per-test fixture (LLMO-7617): one row per lifecycle state in every reviewable
 * brand child table, so the per-item /status endpoints can be exercised against each state.
 * Keys follow `found` (pending discovery), `own` (customer-authored), `gone` (soft-deleted
 * discovery) and `stale` (discovery expired by a newer generation run):
 *   socials     https://social.example.com/<key>
 *   urls        https://<key>.example.com
 *   competitors "<Key> Rival"
 *   associated  "<Key> Sub" (url https://<key>-sub.example.com)
 * Cleared by the next resetPostgres (organizations CASCADE).
 */
export async function seedBrandCandidateLifecycleFixture(brandId) {
  const base = { organization_id: ORG_1_ID, brand_id: brandId, updated_by: 'seed' };
  const states = [
    ['found', 'discovered', 'pending'],
    ['own', 'customer', 'active'],
    ['gone', 'discovered', 'deleted'],
    ['stale', 'ai_generated', 'expired'],
  ];
  const rows = (build) => states.map(([key, source, status]) => ({
    ...base, ...build(key), source, status,
  }));
  const title = (key) => `${key[0].toUpperCase()}${key.slice(1)}`;
  await insertRows('brand_social_accounts', rows((key) => ({
    url: `https://social.example.com/${key}`, regions: [],
  })), { asWriter: true });
  await insertRows('brand_urls', rows((key) => ({
    url: `https://${key}.example.com`,
  })), { asWriter: true });
  await insertRows('competitors', rows((key) => ({
    name: `${title(key)} Rival`, url: `https://${key}-rival.example`, aliases: [], regions: [],
  })), { asWriter: true });
  await insertRows('brand_associated_brands', rows((key) => ({
    name: `${title(key)} Sub`, url: `https://${key}-sub.example.com`, regions: [],
  })), { asWriter: true });
}

/**
 * Optional per-test fixture (LLMO-7617): a governed Brand Context record
 * (brand_context, the persisted mystique a_brand_context roll-up) for an ORG_1
 * brand. Carries a stale business-goals snapshot and focus areas so the read can prove it
 * serves the canonical brands.business_goals and never exposes focus areas. Cleared by
 * resetPostgres (explicit DELETE: the org FK is ON DELETE RESTRICT).
 */
export async function seedBrandContextFixture(brandId, { status = 'active' } = {}) {
  await insertRows('brand_context', [{
    organization_id: ORG_1_ID,
    brand_id: brandId,
    company_name: 'Context Brand Inc',
    company_website: 'https://context-brand.example.com',
    parent_company: 'Context Holdings',
    company_context: 'Makes modular furniture.',
    industry: 'Retail',
    market_segment: ['Furniture'],
    identity: {
      aliases: ['Context Co'],
      target_geographies: ['US'],
      brand_tagline: 'Sit better',
      key_products: ['Sofa'],
      brand_voice: ['warm'],
      certifications: ['B Corp'],
      support_channels: ['help center'],
      sustainability_posture: 'Net zero by 2030',
      // Filled but unlabelled: the value is served with a null source.
      mission_statement: 'Make sitting better',
      buyer_personas: [{
        name: 'Home Furnishing Shopper',
        description: 'Buys modular furniture for a growing family',
        primary_product_lines: ['Sactionals'],
        topic_priorities: ['Durability', 'Modularity'],
      }],
      top_competitors: ['Rival', { name: 'Other Rival', origin: 'web_search' }],
    },
    focus_areas: [{ name: 'Offsite-only focus area' }],
    business_goals: 'Stale snapshot goals',
    business_goals_source: 'customer',
    // The shape mystique writes: bare identity keys and display labels.
    field_provenance: {
      key_products: 'Found Through Web Search',
      brand_voice: 'Customer-Configured',
      support_channels: 'AI-discovered',
      brand_tagline: 'Found Through Web Search',
      certifications: 'Found Through Web Search',
      sustainability_posture: 'AI-discovered',
      buyer_personas: 'Found Through Web Search',
    },
    references: [{ url: 'https://context-brand.example.com/about', via: 'web_search', title: 'About' }],
    is_estimated: true,
    generated_at: '2026-10-01T00:00:00.000Z',
    agent_version: 'it-seed',
    origin: 'ai_generated',
    status,
    updated_by: 'seed',
  }], { asWriter: true });
}

/**
 * Optional per-test fixture (LLMO-9750): a generated Brand Context template, with an unreviewed
 * suggestion, for an ORG_1 brand. brand_context_generated_template is not writable through the
 * REST tables, so it is written through wrpc_project_brand_context as postgrest_writer, the path
 * Mystique uses. Needs a data-service image carrying mysticat-data-service#225.
 */
export async function seedBrandContextSuggestionFixture(brandId, {
  text = 'Suggested brand context from the generator.',
  fingerprint = 'fp-suggestion-1',
  generatedAt = '2026-11-01T10:00:00.000Z',
} = {}) {
  const res = await fetch(`${POSTGREST_URL}/rpc/wrpc_project_brand_context`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
    },
    body: JSON.stringify({
      p_organization_id: ORG_1_ID,
      p_brand_id: brandId,
      p_payload: {
        generated_template: {
          fields: {
            template_status: 'generated',
            input_fingerprint: fingerprint,
            generated_at: generatedAt,
            text,
          },
          sources: { text: 'discovered' },
        },
      },
      p_updated_by: 'seed',
    }),
  });
  const body = await res.text();
  if (!res.ok) {
    throw new Error(`Failed to project the brand context suggestion: ${res.status} ${body}`);
  }
  const failed = Object.entries(JSON.parse(body).sections ?? {})
    .filter(([, section]) => section.status !== 'ok');
  if (failed.length > 0) {
    throw new Error(`Failed to project the brand context suggestion: ${JSON.stringify(failed)}`);
  }
}

/**
 * Optional per-test fixture (LLMO-9462): one Unified Brand Context run for an ORG_1 brand,
 * written into the typed brand_context_* tables through wrpc_project_brand_context as
 * postgrest_writer, the path Mystique uses. Every value lands pending. Needs a data-service
 * image carrying mysticat-data-service#206.
 */
export async function seedBrandContextDetailsFixture(brandId) {
  const res = await fetch(`${POSTGREST_URL}/rpc/wrpc_project_brand_context`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
    },
    body: JSON.stringify({
      p_organization_id: ORG_1_ID,
      p_brand_id: brandId,
      p_payload: {
        profile: {
          fields: {
            company_name: 'Details Brand Inc',
            company_website: 'https://details-brand.example.com',
            brand_tagline: 'Sit better',
          },
          sources: { company_name: 'discovered', company_website: 'discovered' },
        },
        aliases: [{ alias: 'Details Co' }, { alias: 'DB' }],
        buyer_personas: [{ name: 'Home Shopper', description: 'Buys modular furniture' }],
      },
      p_updated_by: 'seed',
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Failed to project brand context: ${res.status} ${text}`);
  }
  const failed = Object.entries(JSON.parse(text).sections ?? {})
    .filter(([, section]) => section.status !== 'ok');
  if (failed.length > 0) {
    throw new Error(`Failed to project brand context sections: ${JSON.stringify(failed)}`);
  }
}

/**
 * Seeds a single recent `brand-claims` Audit row for `siteId` — the timestamp the
 * on-demand Brand Claims request cooldown (LLMO-7263) reads via
 * `Site.getLatestAuditByAuditType('brand-claims')`. Returns the ISO `auditedAt`
 * used so a test can assert the derived `availableAt` (= auditedAt + 7 days).
 *
 * Kept out of the baseline seed so it doesn't perturb the audit-count assertions
 * in the shared Audits suite (SITE_1 there is asserted to have exactly 3 audits).
 * Seed it only after resetPostgres(); cleared by the next suite's clearData.
 *
 * @param {string} siteId - Site to attach the audit to.
 * @param {{ agoMs?: number, brandId?: string, id?: string }} [opts] - How long ago the
 *   audit ran (default 1h), the brand recorded in `auditResult.brandId` (default none:
 *   a legacy site-wide audit), and the row id (override to seed more than one audit).
 * @returns {Promise<string>} The ISO `auditedAt` used.
 */
export async function seedRecentBrandClaimsAudit(siteId, {
  agoMs = 60 * 60 * 1000,
  brandId,
  id = 'bc111111-bc11-4c11-bc11-bc1111111111',
} = {}) {
  const auditedAt = new Date(Date.now() - agoMs).toISOString();
  await insertRows('audits', [{
    id,
    site_id: siteId,
    audit_type: 'brand-claims',
    audit_result: {
      onDemand: true, week: 36, year: 2026, ...(brandId ? { brandId } : {}),
    },
    full_audit_ref: 'brand-claims/it-seed',
    is_live: true,
    is_error: false,
    audited_at: auditedAt,
  }]);
  return auditedAt;
}

/**
 * Optional per-test fixture: a single ACTIVE S2S consumer holding ONLY
 * `organization:create` — the exact grant BEP presents to `POST /event/abv-onboarding`
 * (spec §7). Kept OUT of the baseline `consumers` seed because consumers.js asserts the
 * baseline has exactly two consumers; the ABV onboarding IT
 * (shared/tests/abv-onboarding.js) seeds it after resetPostgres() and mints a matching
 * S2S JWT (createS2SConsumerToken) so `s2sAuthWrapper` (Layer 1) honours the capability.
 * Cleared by the next suite's clearData (organizations CASCADE leaves consumers, but
 * clearData DELETEs consumers explicitly).
 */
export async function seedAbvOnboardingConsumer() {
  await insertRows('consumers', [{
    id: ABV_CONSUMER_ID,
    client_id: ABV_CONSUMER_CLIENT_ID,
    technical_account_id: ABV_CONSUMER_TECHNICAL_ACCOUNT_ID,
    ims_org_id: ABV_CONSUMER_IMS_ORG_ID,
    consumer_name: 'IT ABV Onboarding Consumer',
    status: 'ACTIVE',
    capabilities: ['organization:create'],
    revoked_at: null,
    created_at: '2026-01-15T10:00:00.000Z',
    updated_at: '2026-01-15T10:00:00.000Z',
    updated_by: 'system',
  }]);
}

export async function seedBrandProfileFixture() {
  await insertRows('sites', profileSites);
  await insertRows('brands', profileBrands);
  await Promise.all([
    insertRows('brand_sites', profileBrandSites),
    insertRows('facs_access_mappings', profileMappings),
  ]);
}

/**
 * Optional per-suite fixture for the FACS-enforced list reads (shared/tests/facs-list-reads.js):
 * state-layer bindings for the LLMO and ASO personas, a second ORG_1 brand anchored at SITE_2, a
 * paid-media opportunity on SITE_1, and an opportunity-view site whose prerender page has been
 * edge-deployed by another opportunity. NOT part of the baseline seed (ORG_1 holds only BRAND_1
 * there and SITE_1 holds four opportunities); cleared by the next resetPostgres.
 */
export async function seedFacsListReadsFixture() {
  await insertRows('facs_access_mappings', facsListReadsMappings);
  await insertRows('sites', facsListReadsViewSites);
  await Promise.all([
    insertRows('brands', facsListReadsBrands),
    insertRows('site_enrollments', facsListReadsViewSiteEnrollments),
    insertRows('opportunities', [...facsListReadsOpportunities, ...facsListReadsViewOpportunities]),
  ]);
  await Promise.all([
    insertRows('brand_sites', facsListReadsViewBrandSites),
    insertRows('suggestions', facsListReadsViewSuggestions),
  ]);
}

/** Lean narrative-only fixture, isolated from the baseline. */
export async function seedOpportunityViewFixture() {
  await insertRows('opportunities', narrativeOpportunities);
  await insertRows('suggestions', narrativeSuggestions);
}

/**
 * Lean agentic-errors fixture: one captured llm-error-pages-5xx opportunity and 25 of its
 * suggestions. Seeded on its own, never with the narrative fixture, so each suite's row counts
 * and freshness are its own.
 */
export async function seedOpportunityViewAgenticFixture() {
  await insertRows('opportunities', agenticOpportunities);
  await insertRows('suggestions', agenticSuggestions);
}

/** Lean cited-platforms fixture: one captured opportunity and its trimmed suggestion set. */
export async function seedOpportunityViewCitedFixture() {
  await insertRows('opportunities', citedOpportunities);
  await insertRows('suggestions', citedSuggestions);
}

/** Lean cited-platforms fixture for LinkedIn: one report and its suggestions. */
export async function seedOpportunityViewLinkedinFixture() {
  await insertRows('opportunities', linkedinOpportunities);
  await insertRows('suggestions', linkedinSuggestions);
}

/** Lean Wikipedia-analysis fixture: one captured opportunity and its trimmed suggestion set. */
export async function seedOpportunityViewWikipediaFixture() {
  await insertRows('opportunities', wikipediaOpportunities);
  await insertRows('suggestions', wikipediaSuggestions);
}

/** Lean robots-blocking fixture: one captured opportunity and its trimmed suggestion set. */
export async function seedOpportunityViewRobotsFixture() {
  await insertRows('opportunities', robotsOpportunities);
  await insertRows('suggestions', robotsSuggestions);
}

/** Lean info-gain fixture: one captured opportunity and its trimmed suggestion set. */
export async function seedOpportunityViewInfoGainFixture() {
  await insertRows('opportunities', infoGainOpportunities);
  await insertRows('suggestions', infoGainSuggestions);
}

/**
 * Lean offsite-competitor-analysis fixture: one captured opportunity and its trimmed
 * suggestion set.
 */
export async function seedOpportunityViewCompetitorFixture() {
  await insertRows('opportunities', competitorOpportunities);
  await insertRows('suggestions', competitorSuggestions);
}

/** Lean page-suggestions (toc) fixture: one captured opportunity and its trimmed suggestion set. */
export async function seedOpportunityViewPageTocFixture() {
  await insertRows('opportunities', pageTocOpportunities);
  await insertRows('suggestions', pageTocSuggestions);
}

/**
 * Lean page-suggestions (meta-tags) fixture: one captured opportunity and its trimmed suggestion
 * set. This type also loads IN_PROGRESS.
 */
export async function seedOpportunityViewPageMetaFixture() {
  await insertRows('opportunities', pageMetaOpportunities);
  await insertRows('suggestions', pageMetaSuggestions);
}

/**
 * Lean page-suggestions (commerce) fixture: one captured opportunity and its trimmed suggestion
 * set. This type also loads OUTDATED and consumes the commerce config source.
 */
export async function seedOpportunityViewPageCommerceFixture() {
  await insertRows('opportunities', pageCommerceOpportunities);
  await insertRows('suggestions', pageCommerceSuggestions);
}

/** Lean prerender fixture: one captured opportunity and its trimmed suggestion set. */
export async function seedOpportunityViewPrerenderFixture() {
  // Its own site: no llmo.dataFolder, so the deployed-URL sheet source resolves empty-ok, and
  // enrolled in ORG_1's LLMO entitlement so the LLMO-scoped source access check passes.
  await insertRows('sites', prerenderSites);
  await insertRows('site_enrollments', prerenderSiteEnrollments);
  await insertRows('opportunities', prerenderOpportunities);
  await insertRows('suggestions', prerenderSuggestions);
  await insertRows('geo_experiments', prerenderExperiments);
}

/**
 * Lean opportunity index fixture: three LLMO sites of ORG_1 (one path-scoped), two brands, every
 * record class the index has a rule for, and suggestions in every status the data service defines.
 */
export async function seedOpportunityViewIndexFixture() {
  await insertRows('sites', indexSites);
  await insertRows('site_enrollments', indexSiteEnrollments);
  await insertRows('brands', indexBrands);
  await insertRows('brand_urls', indexBrandUrls);
  await insertRows('opportunities', indexOpportunities);
  await insertRows('suggestions', indexSuggestions);
  await insertRows('suggestions', indexPageSuggestions);
}

/**
 * Grants suggestions through wrpc_grant_suggestions as postgrest_writer, the same
 * write path used in production. Each call creates one grant group and uses one token.
 */
async function grantSuggestions(suggestionIds, { site_id: siteId, token_type: tokenType, cycle }) {
  const res = await fetch(`${POSTGREST_URL}/rpc/wrpc_grant_suggestions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
    },
    body: JSON.stringify({
      p_suggestion_ids: suggestionIds,
      p_site_id: siteId,
      p_token_type: tokenType,
      p_cycle: cycle,
    }),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Failed to grant suggestions: ${res.status} ${text}`);
  }
  const [result] = JSON.parse(text);
  if (!result?.success) {
    throw new Error(`Failed to grant suggestions: ${result?.reason ?? text}`);
  }
}

/**
 * Optional per-test fixture for the token-by-type opportunity summary IT. Kept out
 * of the baseline seed so existing opportunity/suggestion/fix count assertions
 * remain unchanged.
 */
export async function seedTokenOpportunitySummaryFixture() {
  await Promise.all([
    insertRows('tokens', tokenOpportunitySummaryTokens, { asWriter: true }),
    insertRows('opportunities', tokenOpportunitySummaryOpportunities),
  ]);
  await Promise.all([
    insertRows('suggestions', tokenOpportunitySummarySuggestions),
    insertRows('fix_entities', tokenOpportunitySummaryFixes),
  ]);
  // suggestion_grants is not writable by PostgREST roles; grants are only
  // created by the SECURITY DEFINER RPC, which also consumes the token. Calls
  // run sequentially because grants on one token lock and increment the same row.
  for (const { tokenId, suggestionIds } of tokenOpportunitySummaryGrantGroups) {
    const token = tokenOpportunitySummaryTokens.find(({ id }) => id === tokenId);
    // eslint-disable-next-line no-await-in-loop
    await grantSuggestions(suggestionIds, token);
  }
}

/**
 * Resets the PostgreSQL database: clears blockers and root rows, then re-seeds baseline.
 * Called in suite and per-test hooks for full isolation.
 */
export async function resetPostgres() {
  await clearData();
  await seed();
}
