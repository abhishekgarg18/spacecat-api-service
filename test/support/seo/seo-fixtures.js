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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

/**
 * Synthetic fixtures and a fake Semrush upstream for the SEO surface tests. Every domain,
 * keyword, URL and id below is invented; the shapes follow the documented upstream responses.
 */

import sinon from 'sinon';
import { SEO_ELEMENT_IDS as IDS } from '../../../src/support/seo/element-ids.js';

export const ORG_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
export const BRAND_ID = '11111111-2222-3333-4444-555555555555';
export const WORKSPACE_ID = '99999999-8888-4777-8666-555555555555';
export const IMS_TOKEN = 'synthetic-ims-token';
export const BASE_URL = 'https://www.semrush.com';
export const ENV = { SEMRUSH_PROJECTS_BASE_URL: BASE_URL };

export const PROJECT_FAVOURITE = '10000000-0000-4000-8000-000000000001';
export const PROJECT_BRAND = '10000000-0000-4000-8000-000000000002';
export const PROJECT_EMPTY = '10000000-0000-4000-8000-000000000003';
export const PROJECT_UPDATES = '10000000-0000-4000-8000-000000000004';
export const PROJECT_DRAFT = '10000000-0000-4000-8000-000000000005';
export const PROJECT_FOREIGN = '10000000-0000-4000-8000-0000000000ff';

export const TARGET_DESKTOP = '20000000-0000-4000-8000-000000000001';
export const TARGET_PHONE = '20000000-0000-4000-8000-000000000002';
export const TARGET_OTHER = '20000000-0000-4000-8000-000000000003';
export const TARGET_FOREIGN = '20000000-0000-4000-8000-0000000000ff';
export const SEGMENT_ID = '30000000-0000-4000-8000-000000000001';

/** The brand whose hosts the `matchesBrand` flag is computed from. */
export function makeBrand(overrides = {}) {
  return {
    id: BRAND_ID,
    name: 'Example Bank',
    status: 'active',
    baseUrl: 'https://www.example-bank.com',
    semrushSubWorkspaceId: null,
    urls: [
      { value: 'https://www.example-bank.com/business', status: 'active' },
      { value: 'https://unreviewed-brand.com', status: 'pending' },
    ],
    ...overrides,
  };
}

export function projectItem(id, title, domain, {
  status = 'live', keywords = 100, targets = 1, defaultTarget = TARGET_DESKTOP, favourite = false,
} = {}) {
  return {
    id,
    title,
    domain,
    publish_status: status,
    keywords_count: keywords,
    favourite,
    targets_stats: {
      targets_count: targets,
      // The list item carries ONLY the default target, with the same fields as a targets-list item.
      target: targets > 0
        ? {
          id: defaultTarget,
          name: 'google',
          device: 'desktop',
          location: { id: 2826, name: 'United Kingdom' },
          language: { id: 1000, name: 'English/en' },
          database: 'gb',
        }
        : null,
    },
  };
}

/**
 * The workspace's projects in the order the Users API returns them: the user's favourite first
 * (it is NOT the brand's own project), then the rest, with an empty shell and a draft in the
 * middle that the surface must skip.
 */
export function makeProjectItems() {
  return [
    projectItem(PROJECT_FAVOURITE, 'Competitor A Markets', 'competitor-a.com', {
      favourite: true, keywords: 40, defaultTarget: TARGET_OTHER,
    }),
    projectItem(PROJECT_EMPTY, 'Empty Shell', 'example-bank.com', { keywords: 0, targets: 0 }),
    projectItem(PROJECT_BRAND, 'Example Bank Business', 'example-bank.com', {
      keywords: 120, targets: 2,
    }),
    projectItem(PROJECT_DRAFT, 'Unpublished Draft', 'draft-site.com', { status: 'unpublished' }),
    projectItem(PROJECT_UPDATES, 'Northwind Markets', 'www.northwind-markets.com', {
      status: 'live_with_unpublished_updates', keywords: 8,
    }),
  ];
}

const targetItem = (id, device, keywords, benchmarks) => ({
  id,
  name: 'google',
  device,
  location: { id: 2826, name: 'United Kingdom' },
  language: { id: 1000, name: 'English/en' },
  keywords_count: keywords,
  benchmarks_count: benchmarks,
  database: 'gb',
});

export const TARGETS = {
  [PROJECT_FAVOURITE]: [targetItem(TARGET_OTHER, 'desktop', 40, 1)],
  [PROJECT_BRAND]: [
    targetItem(TARGET_DESKTOP, 'desktop', 80, 2),
    targetItem(TARGET_PHONE, 'phone', 40, 1),
  ],
  [PROJECT_UPDATES]: [targetItem('20000000-0000-4000-8000-000000000004', 'desktop', 8, 0)],
};

export const BENCHMARKS = [
  { id: 'b1', url: 'competitor-b.com/' },
  { id: 'b2', url: 'northwind-markets.com/business-banking/' },
];

export const SEGMENTS = [{ id: SEGMENT_ID, name: 'Business pages' }];

// ---------------------------------------------------------------------------------------------
// Element responses
// ---------------------------------------------------------------------------------------------

export const numeric = (main, secondary) => ({
  type: 'simpleNumeric',
  title: '',
  blocks: {
    firstSectionMainValue: [{ firstSectionMainValue: main }],
    ...(secondary === undefined ? {} : {
      firstSectionSecondaryValue: [{ firstSectionSecondaryValue: secondary }],
    }),
  },
});

export const gauges = (winners, losers, total) => ({
  type: 'simpleNumeric',
  blocks: {
    firstSectionMainValue: [{ firstSectionMainValue: winners }],
    firstSectionSecondaryValue: [{ firstSectionSecondaryValue: total }],
    secondSectionMainValue: [{ secondSectionMainValue: losers }],
    secondSectionSecondaryValue: [{ secondSectionSecondaryValue: total }],
  },
});

export const lines = (points) => ({ type: 'line', title: '', blocks: { lines: points } });
export const table = (rows, extra = {}) => ({ type: 'table', title: '', blocks: { data: rows, ...extra } });
export const bar = (points) => ({ type: 'bar', title: '', blocks: { data: points } });
export const filterValues = (entries) => ({ type: 'columnBasedFilter', blocks: { value: entries } });

export const dashboardTableRow = (overrides = {}) => ({
  project_id: PROJECT_BRAND,
  project_name: 'Example Bank Business',
  domain: 'example-bank.com',
  target: 'desktop__google__United Kingdom__English/en',
  target_id: TARGET_DESKTOP,
  metric_today: 10.5,
  metric_3_diff_rel: 1.1,
  metric_14_diff_rel: 2.2,
  metric_30_diff_rel: 3.3,
  metric_60_diff_rel: 4.4,
  metric_90_diff_rel: 5.5,
  metric_180_diff_rel: 6.6,
  metric_365_diff_rel: 7.7,
  ...overrides,
});

export const TARGET_LABEL = 'Example Bank Business-United Kingdom-desktop-English/en';

export const keywordRow = (keyword, overrides = {}) => ({
  keyword,
  position_start: 5,
  position_end: 3,
  position_diff: 2,
  url_before: 'https://www.example-bank.com/a',
  url_after: 'https://www.example-bank.com/b',
  url_change: 'yes',
  traffic: 12.5,
  traffic_diff: 1.25,
  search_volume: 900,
  intents: 'c',
  serp_features: 'Organic,AI Overview',
  tags: 'loans,loans__business',
  preferred_url_end_status: 'not set',
  modal_date_start: '2026-09-15',
  modal_date_end: '2026-10-13',
  ...overrides,
});

/** One full, plausible answer for every element the surface calls. */
export function defaultElementResponses() {
  return {
    [IDS.DASHBOARD_SOV_TABLE]: table([dashboardTableRow()]),
    [IDS.DASHBOARD_TRAFFIC_TABLE]: table([dashboardTableRow({ metric_today: 1790.09 })]),
    [IDS.DASHBOARD_POSITION_TABLE]: table([dashboardTableRow({ metric_today: 14.7 })]),
    [IDS.DASHBOARD_SOV_LINE]: lines([
      { x: '2026-10-12T00:00:00Z', y: 10, legend: TARGET_LABEL },
      { x: '2026-10-13T00:00:00Z', y: 11, legend: TARGET_LABEL },
      { x: '2026-10-14T00:00:00Z', y: 0, legend: TARGET_LABEL },
    ]),
    [IDS.DASHBOARD_TRAFFIC_LINE]: lines([
      { x: '2026-10-13T00:00:00Z', y: 1700, legend: TARGET_LABEL },
    ]),
    [IDS.DASHBOARD_POSITION_LINE]: lines([
      { x: '2026-10-13T00:00:00Z', y: 14.7, legend: TARGET_LABEL },
    ]),
    [IDS.TARGET_FILTER]: filterValues([{ label: TARGET_LABEL, value: TARGET_DESKTOP }]),
    [IDS.TAG_FILTER]: filterValues([
      { value: 'loans', helpText: 54 },
      { value: 'loans__business', helpText: 20 },
      { value: null, helpText: 3 },
    ]),
    [IDS.SOV_LINE]: lines([
      { x: '2026-09-13T00:00:00Z', y: 11, legend: 'example-bank.com' },
      { x: '2026-10-11T00:00:00Z', y: 10.5, legend: 'example-bank.com' },
      { x: '2026-10-11T00:00:00Z', y: 4, legend: 'competitor-b.com' },
    ]),
    [IDS.POSITION_LINE]: lines([
      { x: '2026-10-11T00:00:00Z', y: 14.7, legend: 'example-bank.com' },
    ]),
    [IDS.TRAFFIC_LINE]: lines([
      { x: '2026-09-15T00:00:00Z', y: 1732, legend: 'example-bank.com' },
      { x: '2026-10-13T00:00:00Z', y: 1790.09, legend: 'example-bank.com' },
      { x: '2026-10-13T00:00:00Z', y: 40, legend: 'competitor-b.com' },
    ]),
    [IDS.PERIOD_DELTAS_TABLE]: table([
      { header: 'Avg. Position', current: 14.7, last3_diff_rel: 1.2 },
      {
        header: 'Share of Voice', current: 10.5, last3_diff_rel: 9.7, last365_diff_rel: 2,
      },
      { header: 'Traffic', current: 1790.09, last30_diff_rel: 5 },
      { header: 'Mystery', current: 1 },
    ]),
    [IDS.SOV_START_END]: numeric(10.5336, 11.0115),
    [IDS.POSITION_START_END]: numeric(14.7009, 10.562),
    [IDS.KEYWORD_RANKING_COUNT]: numeric(351, 363),
    [IDS.KEYWORD_MOVEMENT]: {
      type: 'verticalGroupedBarChart',
      blocks: {
        firstSegmentData: [
          { label: 'loser', value: 129 }, { label: 'neutral', value: 75 }, { label: 'winner', value: 177 },
        ],
        secondSegmentData: [
          { label: 'winner', value: 492.08 }, { label: 'loser', value: -94.69 }, { label: 'neutral', value: 0 },
        ],
      },
    },
    [IDS.KEYWORD_POSITION_SPREAD_HISTORY]: bar([
      { bar: '2026-10-13T00:00:00Z', legend: '20+', value: 65 },
      { bar: '2026-09-15T00:00:00Z', legend: '1-3', value: 157 },
      { bar: '2026-09-15T00:00:00Z', legend: '20+', value: 44 },
    ]),
    [IDS.KEYWORD_INTENT_TRAFFIC_HISTORY]: bar([
      { bar: '2026-10-13T00:00:00Z', legend: 'Navig.', value: 2048.6 },
      { bar: '2026-10-13T00:00:00Z', legend: 'Inform.', value: 1252.5 },
    ]),
    [IDS.KEYWORD_INTENT_BY_POSITION]: bar([
      { bar: '21+', legend: 'Comm.', value: 5 },
      { bar: '1-3', legend: 'Trans.', value: 2 },
    ]),
    [IDS.KEYWORD_RANKINGS_TABLE]: table([keywordRow('business loans'), keywordRow('a loan')], {
      userVariables: [{ closest_start_date: '2026-09-15T00:00:00Z' }],
    }),
    [IDS.LANDING_PAGE_URL_RANKINGS]: numeric(344, 360),
    [IDS.LANDING_PAGE_AVERAGE_POSITION]: numeric(44.88, null),
    [IDS.LANDING_PAGE_URL_SPREAD]: {
      type: 'verticalGroupedBarChart',
      blocks: { firstSegmentData: [{ label: '21+', value: 1924 }, { label: '1-3', value: 307 }] },
    },
    [IDS.LANDING_PAGE_MOVEMENT]: gauges(177, 99, 351),
    [IDS.LANDING_PAGES_TABLE]: table([
      {
        url: 'https://www.example-bank.com/business/loans',
        kw_count: 5,
        pos_start: 37.8,
        pos_end: 27,
        pos_diff: 10.8,
        traffic_end: 3.63,
        traffic_diff: 1.1,
        seo_value: null,
        cpc: 2.5,
        search_volume: 10620,
      },
    ]),
    [IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME]: numeric(531360, 571630),
    [IDS.TRAFFIC_POTENTIAL_AVERAGE_POSITION]: numeric(14.7009, 11.3719),
    [IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE]: table([{
      keyword: 'business loans',
      position_end: 7,
      position_start: 9,
      position_diff: 2,
      search_volume: 49500,
      cpc: 22.09,
      traffic: 1881,
      delta_rank1: 16137,
      delta_rank2: 4306.5,
      delta_rank3: 2000,
      delta_rank4: 1000,
      delta_rank5: 500,
    }]),
    [IDS.TRAFFIC_POTENTIAL_TAG_TABLE]: table([{
      tags: 'loans',
      keywords_count: 14,
      avg_position_end: 19.1667,
      sov_end: 2.948,
      cpc: 3,
      traffic: 1214.86,
      delta_rank1: 7684.94,
      delta_rank2: 1,
      delta_rank3: 2,
      delta_rank4: 3,
      delta_rank5: 4,
      sv: 24450,
    }]),
    [IDS.TRAFFIC_POTENTIAL_TAG_VALUE_TABLE]: table([{
      tags: 'loans',
      keywords_count: 14,
      avg_position_end: 19.1667,
      sov_end: 2.948,
      cpc: 3,
      sv: 24450,
      traffic: 1214.86,
      value_rank1: 100,
      value_rank2: 50,
      value_rank3: 25,
    }]),
  };
}

// ---------------------------------------------------------------------------------------------
// Fake upstream
// ---------------------------------------------------------------------------------------------

export function fakeResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    headers: { get: (name) => lower[String(name).toLowerCase()] ?? null },
  };
}

/**
 * A stand-in for `globalThis.fetch` that plays the Users API and the SEO elements.
 *
 * @param {object} [options]
 * @param {object[]} [options.projectItems]
 * @param {Record<string, object|Function>} [options.elements] element id -> response body, an
 *   HTTP-like `{ status, body }` override, or a function of the request body.
 * @returns {{ fetch: Function, calls: Array<object>, elementCalls: () => Array<object>,
 *   metadataCalls: () => Array<object> }}
 */
export function createFakeUpstream({
  projectItems = makeProjectItems(),
  targets = TARGETS,
  benchmarks = BENCHMARKS,
  segments = SEGMENTS,
  elements = {},
  workspaceId = WORKSPACE_ID,
  pageSize = 50,
} = {}) {
  const calls = [];
  const responses = { ...defaultElementResponses(), ...elements };

  const fetch = sinon.spy(async (url, init = {}) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';
    const call = {
      method, url, pathname, query: Object.fromEntries(searchParams), headers: init.headers,
    };
    const base = `/enterprise/pages/api/v3/workspaces/${workspaceId}/products/seo/elements/`;
    if (method === 'POST' && pathname.startsWith(base)) {
      const elementId = pathname.slice(base.length).replace(/\/data$/, '');
      call.kind = 'element';
      call.elementId = elementId;
      call.body = JSON.parse(init.body);
      calls.push(call);
      const entry = responses[elementId];
      if (entry === undefined) {
        return fakeResponse(404, { message: 'element not found in workspace' });
      }
      const resolved = typeof entry === 'function' ? entry(call.body) : entry;
      if (resolved && typeof resolved === 'object' && Number.isInteger(resolved.status)
        && 'body' in resolved) {
        return fakeResponse(resolved.status, resolved.body, resolved.headers);
      }
      return fakeResponse(200, resolved);
    }
    call.kind = 'metadata';
    calls.push(call);
    const usersApi = '/enterprise/users/api/';
    const path = pathname.startsWith(usersApi) ? pathname.slice(usersApi.length) : pathname;
    const ws = `workspaces/${workspaceId}`;
    if (path === `v2/${ws}/projects`) {
      const page = Number(searchParams.get('page') ?? 1);
      const limit = Number(searchParams.get('limit') ?? pageSize);
      const size = Math.min(limit, pageSize);
      return fakeResponse(200, {
        page,
        total: projectItems.length,
        items: projectItems.slice((page - 1) * size, page * size),
      });
    }
    let match = path.match(new RegExp(`^v1/${ws}/projects/([^/]+)/targets$`));
    if (match) {
      const items = targets[match[1]];
      return items
        ? fakeResponse(200, { page: 1, total: items.length, items })
        : fakeResponse(404, { message: 'project not found' });
    }
    match = path.match(new RegExp(`^v1/${ws}/projects/([^/]+)/targets/([^/]+)/benchmarks$`));
    if (match) {
      return fakeResponse(200, { page: 1, total: benchmarks.length, items: benchmarks });
    }
    match = path.match(new RegExp(`^v1/${ws}/projects/([^/]+)/segments$`));
    if (match) {
      return fakeResponse(200, { page: 1, total: segments.length, items: segments });
    }
    return fakeResponse(404, { message: 'not found' });
  });

  return {
    fetch,
    calls,
    elementCalls: () => calls.filter((c) => c.kind === 'element'),
    metadataCalls: () => calls.filter((c) => c.kind === 'metadata'),
  };
}
