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
  BRAND_1_ID,
  ENTITLEMENT_1_ID,
  FACS_ASO_CODE_SUBJECT,
  FACS_ASO_FAQ_SUBJECT,
  FACS_ASO_SITE_WIDE_SUBJECT,
  FACS_LLMO_CONFIGURE_ONLY_SUBJECT,
  FACS_LLMO_OTHER_BRAND_SUBJECT,
  FACS_LLMO_VIEWER_SUBJECT,
  FACS_OTHER_BRAND_ID,
  FACS_PAID_OPPTY_ID,
  FACS_VIEW_EDGE_OPPTY_ID,
  FACS_VIEW_EDGE_SUGG_ID,
  FACS_VIEW_PAGE_EDGE_SUGG_ID,
  FACS_VIEW_PAGE_PLAIN_SUGG_ID,
  FACS_VIEW_PRERENDER_OPPTY_ID,
  FACS_VIEW_SITE_ID,
  ORG_1_ID,
  ORG_1_IMS_ORG_ID,
  SITE_1_ID,
  SITE_2_ID,
} from '../../shared/seed-ids.js';

/*
 * Per-suite fixture for the FACS-enforced list reads (shared/tests/facs-list-reads.js). NOT part
 * of the baseline seed: ORG_1 holds only BRAND_1 there, SITE_1 holds four opportunities, and the
 * state-access-mapping suites list the bindings. Seeded after resetPostgres() and cleared by the
 * next reset (organizations CASCADE, plus the explicit facs_access_mappings DELETE).
 *
 * Format: snake_case (PostgreSQL / PostgREST)
 */

const binding = (overrides) => ({
  subject_type: 'user',
  ims_org_id: ORG_1_IMS_ORG_ID,
  created_by: 'seed',
  ...overrides,
});

const llmoBrandBinding = (subjectId, brandId, capability) => binding({
  subject_id: subjectId,
  resource_type: 'brand',
  resource_id: brandId,
  product: 'LLMO',
  granted_capabilities: [capability],
});

// ASO scopes a site grant by opportunity type: composite key slot 1 is `opportunity`, its value
// the type, and the column defaults ('all', 'all') are the site-wide grant.
const asoTypedBinding = (subjectId, opportunityType) => binding({
  subject_id: subjectId,
  resource_type: 'site',
  resource_id: SITE_1_ID,
  product: 'ASO',
  granted_capabilities: ['aso/can_view'],
  composite_key_type_1: 'opportunity',
  composite_key_value_1: opportunityType,
});

export const facsListReadsMappings = [
  llmoBrandBinding(FACS_LLMO_VIEWER_SUBJECT, BRAND_1_ID, 'llmo/can_view'),
  // A brand-scoped grant of a different capability: it must not admit a read.
  llmoBrandBinding(FACS_LLMO_CONFIGURE_ONLY_SUBJECT, BRAND_1_ID, 'llmo/can_configure'),
  // A can_view grant on a brand that is NOT linked to SITE_1.
  llmoBrandBinding(FACS_LLMO_OTHER_BRAND_SUBJECT, FACS_OTHER_BRAND_ID, 'llmo/can_view'),
  asoTypedBinding(FACS_ASO_CODE_SUBJECT, 'code-suggestions'),
  asoTypedBinding(FACS_ASO_FAQ_SUBJECT, 'faq'),
  binding({
    subject_id: FACS_ASO_SITE_WIDE_SUBJECT,
    resource_type: 'site',
    resource_id: SITE_1_ID,
    product: 'ASO',
    granted_capabilities: ['aso/can_view'],
  }),
];

/** A second ORG_1 brand, anchored at SITE_2 so it cannot collide with BRAND_1 on SITE_1. */
export const facsListReadsBrands = [
  {
    id: FACS_OTHER_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'FACS Other Brand',
    site_id: SITE_2_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  },
];

/**
 * A paid-media opportunity on SITE_1. `top-paid` lists a NEW or IN_PROGRESS opportunity of this
 * kind directly, with no Athena traffic query, as long as it carries a description and a positive
 * value metric.
 */
export const facsListReadsOpportunities = [
  {
    id: FACS_PAID_OPPTY_ID,
    site_id: SITE_1_ID,
    type: 'consent-banner',
    origin: 'AUTOMATION',
    title: 'Add a consent banner',
    description: 'Pages that collect paid traffic show no consent banner',
    status: 'NEW',
    data: { projectedTrafficValue: 1500 },
    tags: ['paid media'],
  },
];

/*
 * Opportunity-view fixture. The prerender view overlays what the site's other opportunities
 * already deployed at the edge: a page whose URL a non-prerender `isElmo` opportunity edge-deployed
 * is derived as fixed. The baseline prerender fixture cannot show that, because every one of its
 * pages is already covered by a domain-wide rule, so this one owns a site whose two pages are not.
 * BRAND_1 is linked to the site through `brand_sites`, which is what makes a brand-scoped LLMO
 * grant on BRAND_1 reach it.
 */
export const FACS_VIEW_PAGE_EDGE_URL = 'https://www.example.test/facs/page-edge';
export const FACS_VIEW_PAGE_PLAIN_URL = 'https://www.example.test/facs/page-plain';

export const facsListReadsViewSites = [
  {
    id: FACS_VIEW_SITE_ID,
    base_url: 'https://facs-view.example.test',
    organization_id: ORG_1_ID,
    delivery_type: 'aem_edge',
    is_live: true,
    name: 'FACS list reads view fixture',
    config: {},
  },
];

export const facsListReadsViewSiteEnrollments = [
  {
    id: 'fc000009-0000-4000-8000-000000000009',
    site_id: FACS_VIEW_SITE_ID,
    entitlement_id: ENTITLEMENT_1_ID,
  },
];

export const facsListReadsViewBrandSites = [
  {
    organization_id: ORG_1_ID,
    brand_id: BRAND_1_ID,
    site_id: FACS_VIEW_SITE_ID,
    paths: ['/'],
    updated_by: 'seed',
  },
];

export const facsListReadsViewOpportunities = [
  {
    id: FACS_VIEW_PRERENDER_OPPTY_ID,
    site_id: FACS_VIEW_SITE_ID,
    type: 'prerender',
    origin: 'AUTOMATION',
    status: 'NEW',
    title: 'Content Gain Opportunity',
    description: 'Pre-rendering HTML for JavaScript-heavy pages',
    tags: ['isElmo', 'Content Gain', 'Pre-rendering'],
    data: {
      thresholds: { contentGainRatio: 1.1 }, scrapeForbidden: false, scrapeForbiddenCount: 0,
    },
  },
  {
    id: FACS_VIEW_EDGE_OPPTY_ID,
    site_id: FACS_VIEW_SITE_ID,
    type: 'faq',
    origin: 'AI',
    status: 'NEW',
    title: 'Add relevant FAQs',
    description: 'Add concise answers to common customer questions',
    tags: ['isElmo', 'content-optimization'],
    data: {},
  },
];

const pageSuggestion = (id, url) => ({
  id,
  opportunity_id: FACS_VIEW_PRERENDER_OPPTY_ID,
  type: 'CONFIG_UPDATE',
  rank: 0,
  status: 'NEW',
  data: {
    url,
    valuable: true,
    wordCountBefore: 400,
    wordCountAfter: 500,
    contentGainRatio: 1.25,
    citabilityScore: 70,
  },
});

export const facsListReadsViewSuggestions = [
  pageSuggestion(FACS_VIEW_PAGE_EDGE_SUGG_ID, FACS_VIEW_PAGE_EDGE_URL),
  pageSuggestion(FACS_VIEW_PAGE_PLAIN_SUGG_ID, FACS_VIEW_PAGE_PLAIN_URL),
  {
    id: FACS_VIEW_EDGE_SUGG_ID,
    opportunity_id: FACS_VIEW_EDGE_OPPTY_ID,
    type: 'CONTENT_UPDATE',
    rank: 1,
    status: 'NEW',
    data: {
      url: FACS_VIEW_PAGE_EDGE_URL,
      edgeDeployed: 1789740000000,
      item: { question: 'Question?', answer: 'Answer.' },
    },
  },
];
