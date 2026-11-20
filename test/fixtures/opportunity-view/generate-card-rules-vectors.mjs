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

/*
 * Generates `card-rules-vectors.json`, the fixture
 * `test/support/opportunity-view/card-rules-vectors.test.js` holds card mode of the opportunity
 * index (`buildCardIndex` in `src/support/opportunity-view/index-builder.js`) to.
 *
 * It cuts the UI's own code out of a checkout and runs it over the cases below:
 *   - the pure helpers, verbatim: `utils/dataUtils.ts` (validity, categories, tags, the newest
 *     error page, the meta-tags V2 preference, the offsite normalizers), `types/opportunities.ts`
 *     (the type lists), `utils/techGeoOpportunityUtils.ts` (the Robots and prerender cards),
 *     `hooks/usePrerenderGains.ts` (`transformPrerenderSuggestions`);
 *   - the list code of `hooks/useNewOpportunities.ts` and the composition of the legacy read
 *     path in `components/dashboards/opportunities/OpportunitiesDashboard.tsx` and
 *     `opportunityListCards.ts` (the Tech GEO list, the card list, the sections of the "All"
 *     view), verbatim, in a scope that defines what they
 *     read. Only React (`useMemo`, `useCallback`), the I/O hooks and the locale are stubbed.
 *
 * The scope is the page's brand-aggregated path in production: not demo mode, the aggregate
 * loaded, no file-based brand-presence data (R19), every flag given by the case, the error-page
 * probes answered by the case's active counts (a missing count is a failed probe: visible).
 *
 * One stub is narrower than the code it replaces: `canonicalizePrerenderRows` keeps its URL
 * filter but not its dedupe (`utils/prerenderSuggestionDedupe.ts`, which needs `tldts`). The
 * dedupe keeps at least one row per key, so it never empties a list, and the vectors only use the
 * row list to decide whether a prerender card exists.
 *
 * Pinned UI revision: Adobe-AEM-Sites/project-elmo-ui @ 395073964e823bfe262cc4a77593f7ffc0665df7.
 *
 * Run it from the repository root, with a checkout of the UI at the pinned revision:
 *
 *   PROJECT_ELMO_UI=/path/to/project-elmo-ui \
 *     node test/fixtures/opportunity-view/generate-card-rules-vectors.mjs
 *
 * The output defaults to `card-rules-vectors.json` beside this file; pass a path to write
 * elsewhere. When the UI rules change, bump `PINNED_SHA` here, `CARD_UI_PIN` in `index-builder.js`
 * and the pin in `docs/opportunity-view/CONTRACT.md`, regenerate, and review the diff: a changed
 * expectation is a behavior change to make in `index-builder.js`. A slice marker that no longer
 * matches fails loudly.
 */

import {
  mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PINNED_SHA = '395073964e823bfe262cc4a77593f7ffc0665df7';
const UI = process.env.PROJECT_ELMO_UI;
if (!UI) {
  throw new Error('Set PROJECT_ELMO_UI to a checkout of Adobe-AEM-Sites/project-elmo-ui at the pinned revision');
}
const SHA = execFileSync('git', ['-C', UI, 'rev-parse', 'HEAD']).toString().trim();
if (SHA !== PINNED_SHA) {
  throw new Error(`PROJECT_ELMO_UI is at ${SHA}, not the pinned ${PINNED_SHA}`);
}
if (execFileSync('git', ['-C', UI, 'status', '--porcelain', '--', 'src']).toString().trim()) {
  throw new Error('PROJECT_ELMO_UI has uncommitted changes under src/; the vectors would not match the pinned SHA');
}
const OUTPUT = process.argv[2] ?? fileURLToPath(new URL('./card-rules-vectors.json', import.meta.url));

const read = (path) => readFileSync(join(UI, path), 'utf8');
const types = read('src/types/opportunities.ts');
const dataUtils = read('src/utils/dataUtils.ts');
const techGeo = read('src/utils/techGeoOpportunityUtils.ts');
const prerenderGains = read('src/hooks/usePrerenderGains.ts');
const guidanceUtils = read('src/utils/opportunityGuidanceUtils.ts');
const metrics = read('src/utils/opportunityMetrics.ts');
const hook = read('src/hooks/useNewOpportunities.ts');
const dashboard = read('src/components/dashboards/opportunities/OpportunitiesDashboard.tsx');
const listCards = read('src/components/dashboards/opportunities/opportunityListCards.ts');

function slice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  if (start < 0) {
    throw new Error(`missing ${startMarker}`);
  }
  const end = src.indexOf(endMarker, start + startMarker.length);
  if (end < 0) {
    throw new Error(`missing ${endMarker}`);
  }
  return src.slice(start, end);
}

const helpers = [
  slice(types, 'export const TECH_GEO_OPPORTUNITY_TYPES', 'export const EDGE_OPTIMIZE_STATUS'),
  slice(types, 'export const KNOWN_TAGS', 'export type Recommendation'),
  slice(dataUtils, 'export const getColumnValue', 'export const applyRegionCategoryFilters'),
  `${slice(dataUtils, 'export const ERROR_PAGE_OPPORTUNITY_TYPES', '\n}\n')}\n}\n`,
  slice(guidanceUtils, 'export function isMultiRecommendationGuidance', '/**'),
  slice(prerenderGains, 'function isPathSuggestion', '/**'),
  slice(prerenderGains, 'export function transformPrerenderSuggestions', '/**'),
  slice(techGeo, 'const ensureTags', '/** Owning-site stamp'),
  slice(techGeo, 'export const computePrerenderCardFigures', '// Helper function to create prerender gains'),
  slice(techGeo, 'export const createPrerenderGainsOpportunity', '/** A per-site prerender'),
  slice(techGeo, 'export const buildPerSitePrerenderCards', '// Main function'),
  `${slice(techGeo, 'export const processTechGeoOpportunities', '\n}\n')}\n}\n`,
  metrics.slice(metrics.indexOf('export const formatNumberWithSuffix')),
].join('\n');

// useNewOpportunities.ts: the lists (R2 to R4), the Robots record (R6), the per-site prerender
// records and cards (R7), the offsite lists (R11).
const hookLists = slice(hook, '    const staleErrorPageIds = useMemo(', '    // In demo mode, separate technical opportunities');
const hookRobots = slice(hook, '    const llmBlockedOpportunity: Opportunity | undefined = isDemoMode', '    // In demo mode, get prerender opportunity');
const hookPerSite = slice(hook, '    const prerenderOpportunitiesPerSite = useMemo', '    const brandPrerender =');
const hookPrerenderCards = slice(hook, '    const prerenderGainsCards = useMemo', '    useEffect(() => {');
const hookOffsite = slice(hook, '    const socialCommunityData = useMemo', '    const contentOptimizationOpportunities = useMemo');
// OpportunitiesDashboard.tsx (the legacy read path) and opportunityListCards.ts: the Tech GEO card
// list, the cards and their lists (R8), the sections (R9).
const dashboardLists = slice(dashboard, '    const techGeoOpportunities = useMemo(() => {', '    const cards = useMemo(() => buildLegacyListCards');
const dashboardCards = slice(dashboard, '    const cards = useMemo(() => buildLegacyListCards', '\n\n');
const legacyListCards = slice(listCards, 'const SECTION_OF_LIST', 'function cardData');
const dashboardAll = slice(dashboard, "        if (selectedFilter === 'all' || selectedFilter === 'onsite' || selectedFilter === 'offsite') {", '        } else {');
// The card's list membership and its metrics (R13, R14), from `renderOpportunityCard`.
const dashboardCardLists = slice(dashboard, "        const isTechGeo = listCard.list === 'tech-geo'", '\n\n');
const dashboardCardMetrics = slice(dashboard, '        let metricData: any[] = []', '        // `updatedAt` is pinned');

const harness = `
const useMemo = (fn: any, _deps?: any) => fn()
const useCallback = (fn: any, _deps?: any) => fn
// Message descriptors by key: a metric is identified by its label key (\`formatMessage\` below).
const intlMessages: any = { opportunities: new Proxy({}, { get: (_t, key) => ({ id: String(key) }) }) }
const formatNumberWithLocale = (value: number) => String(value)
const applyDemoOpportunityDates = (value: any) => value
const canonicalizePrerenderRows = (rows: any[]) => rows.filter((row) => Boolean(row?.url))
const SuggestionStatus = {
  NEW: 'NEW', PENDING_VALIDATION: 'PENDING_VALIDATION', APPROVED: 'APPROVED',
  IN_PROGRESS: 'IN_PROGRESS', FIXED: 'FIXED', SKIPPED: 'SKIPPED',
}
${helpers}
${legacyListCards}

function hookPart(input: any) {
  const { feed, flags, activeCounts, prerenderSuggestions } = input
  const enabled = true
  const isDemoMode = false
  const isSiteChanged = false
  const oppRecordsStale = false
  const opportunitiesLoading = false
  const opportunities = feed
  const opportunitiesError = null
  const useAggregatedList = true
  const includeBrandPrerenderCards = true
  const socialLoading = false
  const thirdPartyLoading = false
  const effectiveSocialData = null
  const effectiveThirdPartyData = null
  const effectiveOpportunities = feed
  const isMetaTagsOpportunityEnabled = flags.metaTags
  const isContentFreshnessEnabled = flags.contentFreshness
  const isCompetitorAnalysisEnabled = false
  const isContentCoverageEnabled = flags.contentCoverage
  const demoGeoData: any = { data: [] }
  const demoSocialOpportunities: any[] = []
  const demoPartnerOpportunities: any[] = []
  const formatMessage: any = undefined
  const formatNumber: any = undefined
  // useHiddenErrorPageOpportunityIds: a probe answers the active count; no count is a failed
  // probe, which stays visible.
  const useHiddenErrorPageOpportunityIds = (candidates: any[], _enabled: boolean) => new Set(
    candidates.filter((o: any) => activeCounts[o.id] === 0).map((o: any) => o.id),
  )
${hookLists}
${hookRobots}
${hookPerSite}
  const brandPrerender = {
    active: true,
    loading: false,
    perSite: prerenderOpportunitiesPerSite.map((site: any) => ({
      ...site,
      gains: transformPrerenderSuggestions(site.opportunity, prerenderSuggestions[site.opportunity.id] ?? []),
    })),
  }
${hookPrerenderCards}
${hookOffsite}
  return {
    contentOptimizationOpportunities: filteredContentOpportunities,
    techGeoOpportunities,
    techGeoLlmBlockedOpportunity: llmBlockedOpportunity,
    techSeoOpportunities,
    socialCommunityOpportunities,
    earnedContentOpportunities,
    prerenderGainsCards,
  }
}

export function compose(input: any) {
  const lists = hookPart(input)
  const {
    contentOptimizationOpportunities,
    techGeoOpportunities: techGeoOpportunitiesRaw,
    techGeoLlmBlockedOpportunity,
    techSeoOpportunities,
    socialCommunityOpportunities,
    earnedContentOpportunities,
    prerenderGainsCards,
  } = lists
  const techGeoAgenticTrafficData = null
  const prerenderOpportunity = undefined
  const prerenderGainsData = null
  const demoTechnicalOpportunities: any[] = []
  const formatMessage: any = undefined
  const formatNumber: any = undefined
${dashboardLists}
${dashboardCards}
  const searchFiltered = cards
  const selectedFilter = 'all'
  const grouped = (() => {
${dashboardAll}
    }
  })()
  const metricsOf = (listCard: any) => {
    const opportunity: any = listCard.opportunity
    const formatMessage = (descriptor: any) => descriptor.id
    const formatNumber = (value: number) => String(value)
${dashboardCardLists}
${dashboardCardMetrics}
    // With an identity number formatter, a value is the stored number as the page prints it.
    return metricData.map((metric: any) => ({ label: metric.description, value: metric.value }))
  }
  const sections = ['onsite', 'technical', 'offsite'] as const
  return sections.flatMap((section) => (grouped as any)[section].map((listCard: any) => ({
    section,
    key: listCard.key,
    type: listCard.opportunity.type,
    tags: listCard.opportunity.tags ?? [],
    category: determineCategoryTag(listCard.opportunity),
    synthetic: listCard.key === 'techgeo-llm-blocked' ? 'llm-blocked' : null,
    issues: listCard.issues,
    metrics: metricsOf(listCard),
    // \`renderOpportunityCard\` passes \`thumbnailUrl={opportunity.data?.thumbnail}\` on every card.
    thumbnail: listCard.opportunity.data?.thumbnail ?? null,
  })))
}
`;

const workDir = mkdtempSync(join(tmpdir(), 'card-rules-ui-'));
let ui;
try {
  const file = join(workDir, 'ui-cards.mts');
  writeFileSync(file, harness);
  ui = await import(pathToFileURL(file).href);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------------------------------ */
/* Cases. Each feed is already in feed order (the server's `orderCardFeed` is tested apart).  */
/* ------------------------------------------------------------------------------------------ */

const UUID = (n) => `019ee4bb-0000-7000-8000-${String(n).padStart(12, '0')}`;
const SITE_A = { id: UUID(9001), baseURL: 'https://a.example.com' };
const SITE_B = { id: UUID(9002), baseURL: 'https://b.example.com' };
const SITE_C = { id: UUID(9003), baseURL: 'https://c.example.com' };
const ALL_ON = { metaTags: true, contentFreshness: true, contentCoverage: true };
const ALL_OFF = { metaTags: false, contentFreshness: false, contentCoverage: false };

let next = 0;
function record(site, type, overrides = {}) {
  next += 1;
  return {
    id: UUID(next),
    siteId: site.id,
    siteBaseURL: site.baseURL,
    type,
    status: 'NEW',
    title: `${type} ${next}`,
    tags: ['isElmo'],
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
    data: {},
    guidance: null,
    ...overrides,
  };
}
const suggestions = (statuses, url = 'https://a.example.com/p') => statuses.map((status, i) => ({
  id: `s-${i}`, status, data: { url: url && `${url}${i}` },
}));

function mixed() {
  const feed = [
    record(SITE_A, 'generic-opportunity', {
      guidance: { recommendations: [{}, {}] },
      data: { projectedTrafficLost: 1200, projectedTrafficValue: 0, thumbnail: 'http://a.example.com/img/plain-http.png' },
    }),
    record(SITE_A, 'faq', { status: 'IN_PROGRESS', tags: ['isElmo', 'content', 'faq'] }),
    record(SITE_A, 'summarization', { tags: ['isElmo', 'tech-geo'] }),
    record(SITE_A, 'commerce-product-page-enrichment'),
    record(SITE_A, 'llm-error-pages-404', { updatedAt: '2026-10-03T00:00:00.000Z' }),
    record(SITE_B, 'llm-error-pages-404', { updatedAt: '2026-10-05T00:00:00.000Z' }),
    record(SITE_B, 'llm-error-pages-5xx'),
    record(SITE_A, 'headings', {
      tags: ['isElmo', 'Content', 'headings'],
      data: { projectedTrafficLost: 10, projectedTrafficValue: 20, thumbnail: 'https://a.example.com/img/headings.png' },
    }),
    record(SITE_A, 'toc'),
    record(SITE_A, 'meta-tags'),
    record(SITE_A, 'reddit-analysis'),
    record(SITE_B, 'generic-opportunity', {
      tags: ['isElmo', ' Social '],
      data: { projectedTrafficLost: 0, projectedTrafficValue: 5400.5 },
    }),
    record(SITE_A, 'wikipedia-analysis', { data: { thumbnail: 'data:image/png;base64,AAAA' } }),
    record(SITE_B, 'generic-opportunity', { tags: ['ISELMO', 'earned'] }),
    record(SITE_A, 'content-freshness'),
    record(SITE_A, 'offsite-competitor-analysis'),
    record(SITE_A, 'llm-content-gaps'),
    record(SITE_A, 'prerender', { data: { thumbnail: 'https://a.example.com/img/prerender.png' } }),
    record(SITE_B, 'prerender', { data: { scrapeForbidden: true } }),
    record(SITE_A, 'llm-blocked', { data: { thumbnail: 'https://a.example.com/img/robots.png' } }),
    record(SITE_B, 'unknown-future-type'),
    record(SITE_A, 'readability', { tags: ['notElmo'] }),
  ];
  return { feed, prerender: [feed[17], feed[18]] };
}

function caseOf(name, build, flags, extra = {}) {
  const {
    feed, prerender = [], activeCounts = {}, prerenderSuggestions = {},
  } = build();
  return {
    name,
    flags,
    feed,
    activeCounts: { ...activeCounts },
    prerenderSuggestions: Object.fromEntries(prerender
      .map((r) => [r.id, prerenderSuggestions[r.id] ?? []])),
    ...extra,
  };
}

const cases = [
  caseOf('mixed lists with every flag off', () => {
    const { feed, prerender } = mixed();
    return {
      feed,
      prerender,
      activeCounts: { [feed[5].id]: 3, [feed[6].id]: 1 },
      prerenderSuggestions: { [prerender[0].id]: suggestions(['NEW', 'REJECTED']) },
    };
  }, ALL_OFF),
  caseOf('mixed lists with every flag on', () => {
    const { feed, prerender } = mixed();
    return {
      feed,
      prerender,
      activeCounts: { [feed[5].id]: 3, [feed[6].id]: 1 },
      prerenderSuggestions: { [prerender[0].id]: suggestions(['NEW']) },
    };
  }, ALL_ON),
  caseOf('the newest error page has no active suggestion: no card of that type', () => {
    const older = record(SITE_A, 'llm-error-pages-403', { updatedAt: '2026-10-01T00:00:00.000Z' });
    const newer = record(SITE_B, 'llm-error-pages-403', { updatedAt: '2026-10-09T00:00:00.000Z' });
    const unknown = record(SITE_C, 'llm-error-pages-5xx');
    return { feed: [older, newer, unknown], activeCounts: { [older.id]: 5, [newer.id]: 0 } };
  }, ALL_OFF),
  caseOf('error pages tie on updatedAt or carry an invalid date: the first in feed order wins', () => {
    const first = record(SITE_A, 'llm-error-pages-404', { updatedAt: '2026-10-04T00:00:00.000Z' });
    const tie = record(SITE_B, 'llm-error-pages-404', { updatedAt: '2026-10-04T00:00:00.000Z' });
    const bad = record(SITE_A, 'llm-error-pages-5xx', { updatedAt: 'not a date' });
    const later = record(SITE_B, 'llm-error-pages-5xx', { updatedAt: '2026-10-08T00:00:00.000Z' });
    const missing = record(SITE_C, 'llm-error-pages-403', { updatedAt: undefined });
    const dated = record(SITE_A, 'llm-error-pages-403', { updatedAt: '2026-10-08T00:00:00.000Z' });
    return { feed: [first, tie, bad, later, missing, dated] };
  }, ALL_OFF),
  caseOf('meta-tags V2 preference: one card per site, the newest V2, the survivors last', () => {
    const v1a = record(SITE_A, 'meta-tags', { updatedAt: '2026-10-09T00:00:00.000Z', data: { dataSources: [] } });
    const v2a = record(SITE_A, 'meta-tags', { updatedAt: '2026-10-02T00:00:00.000Z', data: { total_tags: 4 } });
    const v2aOld = record(SITE_A, 'meta-tags', { updatedAt: '2026-10-01T00:00:00.000Z', data: { tags_with_fixes: 2 } });
    const toc = record(SITE_A, 'toc');
    const v1b = record(SITE_B, 'meta-tags', { updatedAt: '2026-10-03T00:00:00.000Z' });
    const v1bNewer = record(SITE_B, 'meta-tags', { updatedAt: undefined, createdAt: '2026-10-04T00:00:00.000Z' });
    const headings = record(SITE_B, 'headings');
    return { feed: [v1a, v2a, v2aOld, toc, v1b, v1bNewer, headings] };
  }, ALL_ON),
  caseOf('a single meta-tags record is not reordered', () => {
    const meta = record(SITE_A, 'meta-tags');
    const toc = record(SITE_A, 'toc');
    return { feed: [meta, toc] };
  }, ALL_ON),
  caseOf('prerender cards: one per site, kept on rows or scrapeForbidden', () => {
    const a1 = record(SITE_A, 'prerender');
    const a2 = record(SITE_A, 'prerender');
    const bUntagged = record(SITE_B, 'prerender', { tags: [] });
    const b = record(SITE_B, 'prerender', { tags: ['isElmo', 'tech-geo'] });
    const c = record(SITE_C, 'prerender', { data: { scrapeForbidden: false } });
    return {
      feed: [a1, a2, bUntagged, b, c],
      prerender: [a1, b, c],
      prerenderSuggestions: {
        [a1.id]: suggestions(['FIXED', 'SKIPPED']),
        [b.id]: suggestions(['REJECTED', 'OUTDATED', 'DEPLOYED']),
        [c.id]: suggestions(['APPROVED', 'PENDING_VALIDATION', 'IN_PROGRESS']),
      },
    };
  }, ALL_OFF),
  caseOf('the Robots card comes from the first llm-blocked record, tagged or not', () => {
    const untagged = record(SITE_B, 'llm-blocked', { tags: [] });
    const tagged = record(SITE_A, 'llm-blocked', { status: 'IN_PROGRESS' });
    const content = record(SITE_A, 'faq');
    return { feed: [untagged, tagged, content] };
  }, ALL_OFF),
  caseOf('a record in two lists keeps its first card (X1)', () => {
    const techSocial = record(SITE_A, 'llm-error-pages-404', { tags: ['isElmo', 'social'] });
    const seoEarned = record(SITE_A, 'toc', { tags: ['isElmo', 'earned'] });
    const both = record(SITE_B, 'generic-opportunity', { tags: ['isElmo', 'social', 'earned'] });
    return { feed: [techSocial, seoEarned, both], activeCounts: { [techSocial.id]: 1 } };
  }, ALL_OFF),
  caseOf('tags: category added, type words and a stray content tag dropped', () => {
    const feed = [
      record(SITE_A, 'cited-analysis', { tags: ['isElmo', 'content', 'cited', 'analysis', 'earned'] }),
      record(SITE_A, 'multimedia-video', { tags: ['isElmo', 'video', 'multimedia-video-extra', 'content'] }),
      record(SITE_A, 'youtube-analysis', { tags: ['isElmo', 'Tech-SEO'] }),
      record(SITE_A, 'generic-opportunity', { tags: ['isElmo', 'commerce'] }),
      record(SITE_A, 'info-gain', { tags: ['isElmo', 'gain', 'info'] }),
    ];
    return { feed };
  }, ALL_OFF),
  caseOf('an empty feed', () => ({ feed: [] }), ALL_ON),
  caseOf('a prerender record whose suggestions have no URL (known edge)', () => {
    const urlless = record(SITE_A, 'prerender');
    const faq = record(SITE_A, 'faq');
    return {
      feed: [urlless, faq],
      prerender: [urlless],
      prerenderSuggestions: { [urlless.id]: suggestions(['NEW', 'APPROVED'], '') },
    };
  }, ALL_OFF, { knownEdge: 'prerender-without-url' }),
  // One site (`?siteId=`, LLMO-8677): card mode reads only that site, so the expected cards are
  // the page's cards for a brand whose only site it is: the UI code run over that site's records.
  caseOf('one site: the mixed records of one site, every flag on', () => {
    const { feed } = mixed();
    const own = feed.filter((r) => r.siteId === SITE_A.id);
    const prerender = own.filter((r) => r.type === 'prerender');
    const errorPage = own.find((r) => r.type === 'llm-error-pages-404');
    return {
      feed: own,
      prerender,
      activeCounts: { [errorPage.id]: 2 },
      prerenderSuggestions: { [prerender[0].id]: suggestions(['NEW']) },
    };
  }, ALL_ON, { siteId: SITE_A.id }),
  caseOf('one site: the site\'s own error page is the candidate; a counted zero hides it', () => {
    const own404 = record(SITE_A, 'llm-error-pages-404', { updatedAt: '2026-10-01T00:00:00.000Z' });
    const own5xx = record(SITE_A, 'llm-error-pages-5xx', { updatedAt: '2026-10-01T00:00:00.000Z' });
    const faq = record(SITE_A, 'faq');
    return { feed: [own404, own5xx, faq], activeCounts: { [own404.id]: 4, [own5xx.id]: 0 } };
  }, ALL_OFF, { siteId: SITE_A.id }),
  caseOf('one site: the Robots card comes from the site\'s own untagged llm-blocked record', () => {
    const robots = record(SITE_A, 'llm-blocked', { tags: [] });
    const headings = record(SITE_A, 'headings');
    return { feed: [robots, headings] };
  }, ALL_OFF, { siteId: SITE_A.id }),
  caseOf('social types: Reddit, YouTube and LinkedIn, tagged or not', () => {
    const feed = [
      record(SITE_A, 'offsite-linkedin-analysis'),
      record(SITE_A, 'reddit-analysis'),
      record(SITE_B, 'offsite-linkedin-analysis', { tags: ['isElmo', 'social'] }),
      record(SITE_A, 'youtube-analysis'),
    ];
    return { feed };
  }, ALL_OFF),
  caseOf('issue counts: one recommendation, none, and no guidance', () => {
    const feed = [
      record(SITE_A, 'faq', { guidance: { recommendations: [{}] } }),
      record(SITE_A, 'headings', { guidance: { recommendations: [] } }),
      record(SITE_A, 'toc'),
    ];
    return { feed };
  }, ALL_OFF),
];

const vectors = cases.map((c) => ({
  ...c,
  expected: ui.compose(c),
}));

writeFileSync(OUTPUT, `${JSON.stringify({
  generatedFrom: {
    repository: 'Adobe-AEM-Sites/project-elmo-ui',
    sha: SHA,
    files: [
      'src/types/opportunities.ts (type lists, KNOWN_TAGS)',
      'src/utils/dataUtils.ts (getColumnValue to normalizeEarnedContentOpportunity, staleErrorPageOpportunityIds)',
      'src/utils/opportunityGuidanceUtils.ts (isMultiRecommendationGuidance)',
      'src/utils/opportunityMetrics.ts (formatNumberWithSuffix to formatOpportunityMetrics)',
      'src/hooks/usePrerenderGains.ts (isPathSuggestion, transformPrerenderSuggestions)',
      'src/utils/techGeoOpportunityUtils.ts (ensureTags, computePrerenderCardFigures, createPrerenderGainsOpportunity, buildPerSitePrerenderCards, processTechGeoOpportunities)',
      'src/hooks/useNewOpportunities.ts (the lists, the Robots record, the per-site prerender cards, the offsite lists)',
      'src/components/dashboards/opportunities/opportunityListCards.ts (buildLegacyListCards)',
      'src/components/dashboards/opportunities/OpportunitiesDashboard.tsx (the legacy read path: techGeoOpportunities, the sections, the list membership and metrics of renderOpportunityCard)',
    ],
    note: 'Expected cards were produced by running the UI code itself over these cases, on the brand-aggregated production path. `metrics` are the figures the page shows: their label key and their value, printed with an identity number formatter. `thumbnail` is the image the page shows (`data.thumbnail`). Four differences are approved and applied by the test: a record in two lists yields two cards here, card mode keeps the first (X1); prerender figures are not in the index (X5); card mode returns a thumbnail only as the normalized href of an https URL without a user part, a valid RFC 3986 URI of at most 2048 characters (LLMO-8468); a prerender card whose suggestions have no URL is kept by card mode (the known edge). Regenerate with generate-card-rules-vectors.mjs in this directory when the UI rules change.',
  },
  cases: vectors,
}, null, 2)}\n`);
