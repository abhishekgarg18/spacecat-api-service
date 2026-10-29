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

import {
  ENTITLEMENT_1_ID,
  INDEX_BRAND_ID,
  INDEX_BRAND_UNMATCHED_ID,
  INDEX_OPPTY,
  INDEX_PAGE_OPPTY,
  INDEX_PAGE_URL,
  INDEX_SITE_A_ID,
  INDEX_SITE_B_ID,
  INDEX_SITE_C_ID,
  ORG_1_ID,
  SITE_2_ID,
} from '../../shared/seed-ids.js';

/*
 * Fixture of the lean opportunity index (GET /org/:id/brands/{all|:brandId}/opportunity-views).
 * Synthetic: nothing here is captured from a tenant.
 *
 * It spreads one organization over three sites and puts, on them, every record class the index has
 * a rule for, so the HTTP suite can assert each rule against a real database (the projected,
 * status-filtered read; the order; the brand scope) and, on a data service that has
 * rpc_opportunity_suggestion_counts, the active-suggestion count and the hiding of error pages.
 */

const LLMO_CONFIG = { llmo: { dataFolder: 'index-fixture', brand: 'Index Fixture' } };

// updated_at decides the site read order (organization, updated_at DESC, id DESC): A, B, C.
export const indexSites = [
  {
    id: INDEX_SITE_A_ID,
    base_url: 'https://index-a.example.test',
    organization_id: ORG_1_ID,
    delivery_type: 'aem_edge',
    is_live: true,
    name: 'Index fixture A',
    config: LLMO_CONFIG,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-10-03T00:00:00.000Z',
  },
  {
    id: INDEX_SITE_B_ID,
    base_url: 'https://index-b.example.test',
    organization_id: ORG_1_ID,
    delivery_type: 'aem_edge',
    is_live: true,
    name: 'Index fixture B',
    config: LLMO_CONFIG,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-10-02T00:00:00.000Z',
  },
  {
    id: INDEX_SITE_C_ID,
    base_url: 'https://index-b.example.test/en',
    organization_id: ORG_1_ID,
    delivery_type: 'aem_edge',
    is_live: true,
    name: 'Index fixture C (path-scoped)',
    config: LLMO_CONFIG,
    created_at: '2026-09-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
  },
];

export const indexSiteEnrollments = [
  ['a1', INDEX_SITE_A_ID], ['a2', INDEX_SITE_B_ID], ['a3', INDEX_SITE_C_ID],
].map(([suffix, siteId]) => ({
  id: `019ee4aa-0000-7000-8000-00000000e0${suffix}`,
  site_id: siteId,
  entitlement_id: ENTITLEMENT_1_ID,
}));

export const indexBrands = [
  {
    id: INDEX_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'Index Brand',
    site_id: INDEX_SITE_A_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  },
  {
    id: INDEX_BRAND_UNMATCHED_ID,
    organization_id: ORG_1_ID,
    name: 'Index Brand Unmatched',
    site_id: SITE_2_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  },
];

// Both of the first brand's URLs share one origin: the second is deduped, and the first resolves
// to C (the longest path prefix on that host), never to B.
export const indexBrandUrls = [
  { brand_id: INDEX_BRAND_ID, url: 'https://index-b.example.test/en/news' },
  { brand_id: INDEX_BRAND_ID, url: 'https://index-b.example.test/en/shop' },
  { brand_id: INDEX_BRAND_UNMATCHED_ID, url: 'https://nomatch.example.test' },
].map((row) => ({
  organization_id: ORG_1_ID, source: 'customer', status: 'active', ...row,
}));

const record = ({
  id, siteId, type, status = 'NEW', tags = ['isElmo'], data = {}, at,
  guidance = { steps: ['never part of a row'] },
}) => ({
  id,
  site_id: siteId,
  type,
  origin: 'AUTOMATION',
  status,
  title: `Index fixture ${type}`,
  description: 'Index fixture description, never part of a row.',
  tags,
  guidance,
  data,
  runbook: 'https://internal.example/index-fixture',
  updated_by: 'private-seeder',
  created_at: '2026-09-01T00:00:00.000Z',
  updated_at: at,
});

export const indexOpportunities = [
  record({
    id: INDEX_OPPTY.errorPage404AllTerminal, siteId: INDEX_SITE_A_ID, type: 'llm-error-pages-404', at: '2026-10-10T00:00:07.000Z',
  }),
  record({
    id: INDEX_OPPTY.errorPage5xxActive, siteId: INDEX_SITE_A_ID, type: 'llm-error-pages-5xx', status: 'IN_PROGRESS', tags: ['isElmo', 'tech-geo'], at: '2026-10-10T00:00:06.000Z',
  }),
  record({
    id: INDEX_OPPTY.wikipediaNoSuggestions,
    siteId: INDEX_SITE_A_ID,
    type: 'wikipedia-analysis',
    tags: ['isElmo', 'earned'],
    // Card-mode figures: two recommendations ("2 issues") and the two traffic values.
    guidance: { recommendations: [{ insight: 'never part of a card' }, { insight: 'never part of a card' }] },
    data: {
      projectedTrafficLost: 1200,
      projectedTrafficValue: 5400.5,
      thumbnail: 'https://index-a.example.test/images/opportunity.png',
    },
    at: '2026-10-10T00:00:05.000Z',
  }),
  // Thumbnails on the prerender and llm-blocked records: the built cards (prerender, synthetic
  // Robots) must still answer `card.thumbnail: null`, as the page builds them without `data`.
  record({
    id: INDEX_OPPTY.prerenderLarge, siteId: INDEX_SITE_A_ID, type: 'prerender', data: { thumbnail: 'https://index-a.example.test/images/prerender.png' }, at: '2026-10-10T00:00:04.000Z',
  }),
  record({
    id: INDEX_OPPTY.metaTags, siteId: INDEX_SITE_A_ID, type: 'meta-tags', at: '2026-10-10T00:00:03.000Z',
  }),
  record({
    id: INDEX_OPPTY.resolved, siteId: INDEX_SITE_A_ID, type: 'faq', status: 'RESOLVED', at: '2026-10-10T00:00:02.000Z',
  }),
  record({
    id: INDEX_OPPTY.ignored, siteId: INDEX_SITE_A_ID, type: 'faq', status: 'IGNORED', at: '2026-10-10T00:00:01.000Z',
  }),
  record({
    id: INDEX_OPPTY.llmBlockedTagged, siteId: INDEX_SITE_B_ID, type: 'llm-blocked', data: { thumbnail: 'https://index-b.example.test/images/robots.png' }, at: '2026-10-09T00:00:09.000Z',
  }),
  record({
    id: INDEX_OPPTY.llmBlockedUntagged, siteId: INDEX_SITE_B_ID, type: 'llm-blocked', tags: [], data: { thumbnail: 'https://index-b.example.test/images/robots.png' }, at: '2026-10-09T00:00:08.000Z',
  }),
  record({
    id: INDEX_OPPTY.prerenderUntagged, siteId: INDEX_SITE_B_ID, type: 'prerender', tags: ['Content Gain'], at: '2026-10-09T00:00:07.000Z',
  }),
  record({
    id: INDEX_OPPTY.contentFreshness, siteId: INDEX_SITE_B_ID, type: 'content-freshness', at: '2026-10-09T00:00:06.000Z',
  }),
  record({
    id: INDEX_OPPTY.competitorAnalysis, siteId: INDEX_SITE_B_ID, type: 'offsite-competitor-analysis', at: '2026-10-09T00:00:05.000Z',
  }),
  record({
    id: INDEX_OPPTY.legacy4xx, siteId: INDEX_SITE_B_ID, type: '4xx', status: 'IN_PROGRESS', at: '2026-10-09T00:00:04.000Z',
  }),
  record({
    id: INDEX_OPPTY.unknownType, siteId: INDEX_SITE_B_ID, type: 'brand-new-type', tags: ['isElmo', ' Social ', 'content'], at: '2026-10-09T00:00:03.000Z',
  }),
  record({
    id: INDEX_OPPTY.upperCaseTag, siteId: INDEX_SITE_B_ID, type: 'generic-opportunity', tags: ['ISELMO'], at: '2026-10-09T00:00:02.000Z',
  }),
  record({
    id: INDEX_OPPTY.largeData,
    siteId: INDEX_SITE_B_ID,
    type: 'generic-opportunity',
    data: { padding: 'x'.repeat(200_000) },
    at: '2026-10-09T00:00:01.000Z',
  }),
  record({
    id: INDEX_OPPTY.citedPending, siteId: INDEX_SITE_C_ID, type: 'cited-analysis', at: '2026-10-08T00:00:02.000Z',
  }),
  record({
    id: INDEX_OPPTY.errorPage403Approved, siteId: INDEX_SITE_C_ID, type: 'llm-error-pages-403', at: '2026-10-08T00:00:01.000Z',
  }),
  // The page filter's records (site C, base URL https://index-b.example.test/en).
  record({
    id: INDEX_PAGE_OPPTY.readability, siteId: INDEX_SITE_C_ID, type: 'readability', at: '2026-10-07T00:00:04.000Z',
  }),
  record({
    id: INDEX_PAGE_OPPTY.faq, siteId: INDEX_SITE_C_ID, type: 'faq', at: '2026-10-07T00:00:03.000Z',
  }),
  record({
    id: INDEX_PAGE_OPPTY.toc, siteId: INDEX_SITE_C_ID, type: 'toc', at: '2026-10-07T00:00:02.000Z',
  }),
  record({
    id: INDEX_PAGE_OPPTY.summarizationTerminal, siteId: INDEX_SITE_C_ID, type: 'summarization', at: '2026-10-07T00:00:01.000Z',
  }),
  // Behind FT_LLMO-2717 and FT_LLMO-4911: listed only with those flags on.
  record({
    id: INDEX_PAGE_OPPTY.metaTags, siteId: INDEX_SITE_C_ID, type: 'meta-tags', at: '2026-10-07T00:00:00.500Z',
  }),
  record({
    id: INDEX_PAGE_OPPTY.contentFreshness, siteId: INDEX_SITE_C_ID, type: 'content-freshness', at: '2026-10-07T00:00:00.400Z',
  }),
];

let suggestionSequence = 0;
const suggestions = (opportunityId, statuses) => statuses.map((status) => {
  suggestionSequence += 1;
  return {
    id: `019ee51c-0000-7000-8000-${String(suggestionSequence).padStart(12, '0')}`,
    opportunity_id: opportunityId,
    type: 'CONFIG_UPDATE',
    rank: suggestionSequence,
    status,
    data: { url: `https://index-a.example.test/page-${suggestionSequence}` },
    updated_by: 'private-seeder',
  };
});

/** Every status the data service defines that is NOT in the UI's active set. */
export const TERMINAL_SUGGESTION_STATUSES = [
  'SKIPPED', 'FIXED', 'OUTDATED', 'REJECTED', 'DEPLOYED', 'VERIFICATION_FAILED',
  'VERIFICATION_ERROR', 'REVERTED',
];

export const PRERENDER_ACTIVE_SUGGESTIONS = 1100;

export const indexSuggestions = [
  // Only terminal statuses: the index must not list this error page.
  ...suggestions(INDEX_OPPTY.errorPage404AllTerminal, TERMINAL_SUGGESTION_STATUSES),
  // Three active, none of them NEW or PENDING_VALIDATION: a count over those two would say 0.
  ...suggestions(INDEX_OPPTY.errorPage5xxActive, ['IN_PROGRESS', 'APPROVED', 'ERROR', 'REJECTED']),
  // More than the 1,000 rows of a PostgREST page, so only a real grouped count gets it right.
  ...suggestions(INDEX_OPPTY.prerenderLarge, [
    ...Array(PRERENDER_ACTIVE_SUGGESTIONS).fill('NEW'), ...Array(5).fill('OUTDATED'),
  ]),
  ...suggestions(INDEX_OPPTY.citedPending, ['PENDING_VALIDATION', 'PENDING_VALIDATION', 'SKIPPED']),
  ...suggestions(INDEX_OPPTY.errorPage403Approved, ['APPROVED', 'DEPLOYED', 'DEPLOYED']),
];

let pageSuggestionSequence = 0;
const pageSuggestion = (opportunityId, status, data) => {
  pageSuggestionSequence += 1;
  return {
    id: `019ee51d-0000-7000-8000-${String(pageSuggestionSequence).padStart(12, '0')}`,
    opportunity_id: opportunityId,
    type: 'CONTENT_UPDATE',
    rank: pageSuggestionSequence,
    status,
    data,
    updated_by: 'private-seeder',
  };
};

/**
 * The page filter's suggestions. Each one says why it counts, or why not, for INDEX_PAGE_URL.
 * None is in `suggestion_urls`: the filter must not need the URL index.
 */
export const indexPageSuggestions = [
  // readability reads pageUrl before url; case, www and a trailing slash do not matter.
  pageSuggestion(INDEX_PAGE_OPPTY.readability, 'NEW', {
    url: 'https://index-b.example.test/en/other', pageUrl: 'https://INDEX-B.example.test/en/products/sofa/',
  }),
  pageSuggestion(INDEX_PAGE_OPPTY.readability, 'APPROVED', {
    pageUrl: 'https://www.index-b.example.test/en/products/sofa',
  }),
  // Not live: not counted.
  pageSuggestion(INDEX_PAGE_OPPTY.readability, 'FIXED', { pageUrl: INDEX_PAGE_URL }),
  // A relative url, resolved against the site's base URL.
  pageSuggestion(INDEX_PAGE_OPPTY.faq, 'IN_PROGRESS', { url: '/en/products/sofa' }),
  // A topic-level FAQ: about no page.
  pageSuggestion(INDEX_PAGE_OPPTY.faq, 'NEW', { url: '', topic: 'sofas' }),
  // Another query string is another page.
  pageSuggestion(INDEX_PAGE_OPPTY.toc, 'NEW', { url: `${INDEX_PAGE_URL}?ref=x` }),
  // On the page, but terminal only: the card is counted 0 and checked without a read.
  pageSuggestion(INDEX_PAGE_OPPTY.summarizationTerminal, 'SKIPPED', { url: INDEX_PAGE_URL }),
  // A url that is not a string ends the field chain: pageUrl is not read, so not on the page.
  pageSuggestion(INDEX_PAGE_OPPTY.toc, 'NEW', { url: 42, pageUrl: INDEX_PAGE_URL }),
  // meta-tags: the page is only in the nested opportunity.page_url.
  pageSuggestion(INDEX_PAGE_OPPTY.metaTags, 'NEW', { opportunity: { page_url: INDEX_PAGE_URL } }),
  // meta-tags stores many urls without a scheme: the site's own host, here with a trailing slash
  // and an empty query, still names the page.
  pageSuggestion(INDEX_PAGE_OPPTY.metaTags, 'NEW', { url: 'www.index-b.example.test/en/products/sofa/?' }),
  // content-freshness fills url from the nested page_url only when url is missing.
  pageSuggestion(INDEX_PAGE_OPPTY.contentFreshness, 'NEW', { opportunity: { page_url: INDEX_PAGE_URL } }),
  pageSuggestion(INDEX_PAGE_OPPTY.contentFreshness, 'NEW', {
    url: '', opportunity: { page_url: INDEX_PAGE_URL },
  }),
  // More than one keyset page (1,000 rows) on one opportunity, off the page, then one more on the
  // `?ref=x` page with the highest id: it is reached only through `id > after` on real PostgREST.
  ...Array.from({ length: 1001 }, (_, i) => pageSuggestion(INDEX_PAGE_OPPTY.toc, 'NEW', {
    url: `https://index-b.example.test/en/other-${i}`,
  })),
  pageSuggestion(INDEX_PAGE_OPPTY.toc, 'NEW', { url: `${INDEX_PAGE_URL}?ref=x` }),
];
