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
 * @fileoverview Semrush SEO Enterprise element ids (product `seo`). Element ids are scoped to
 * a workspace AND a product, so these are only valid under `products/seo/...`.
 */

export const SEO_ELEMENT_IDS = Object.freeze({
  // Dashboard "All Targets" tabs: workspace-wide lines and tables.
  DASHBOARD_SOV_LINE: '184a8d65-2248-4030-86e2-288340667f87',
  DASHBOARD_SOV_TABLE: '5d6024b9-fadb-4c36-9e3f-e01b49a4f89b',
  DASHBOARD_TRAFFIC_LINE: '7824cf8d-95c3-4040-807d-be01d1367798',
  DASHBOARD_TRAFFIC_TABLE: 'c12ea399-18e3-4524-bafc-383f537e8f2f',
  DASHBOARD_POSITION_LINE: 'c3fb912a-3e63-4ec1-884a-36cf3feb0843',
  DASHBOARD_POSITION_TABLE: 'e824fd35-cc86-40c0-9c32-c14626eca128',

  // Search Performance > Overview.
  SOV_LINE: '11128cba-5950-46de-a108-1d15bd8879fb',
  POSITION_LINE: 'a857fc5f-7e29-464a-a5e2-6b4e20bc262f',
  TRAFFIC_LINE: '513bbe5e-6bdc-40c4-b9eb-40ea43c8d495',
  PERIOD_DELTAS_TABLE: '8b3f86f8-a754-4ba0-83f6-871087795ce3',
  SOV_START_END: 'c3a28a82-a0f6-40ef-874f-801dfbf968ac',
  POSITION_START_END: 'cf53b4f6-9387-430d-90ce-787df18a7911',

  // Search Performance > Keyword Rankings Overview.
  KEYWORD_RANKING_COUNT: 'b78afd72-925a-4017-b4f2-7e6b7ea233ce',
  KEYWORD_MOVEMENT: '0f58e370-f2c7-4538-83aa-115cd9f59f6f',
  KEYWORD_POSITION_SPREAD_HISTORY: '2a24c3ea-df0e-4ec0-9100-db66bd841b0e',
  KEYWORD_INTENT_TRAFFIC_HISTORY: 'e1cee3c1-c789-460c-86b6-9f5703936082',
  KEYWORD_INTENT_BY_POSITION: '15190dd3-d19b-4a6b-9f01-1dfe31b34038',
  KEYWORD_RANKINGS_TABLE: 'cc4df0d9-26e2-4ccc-9f77-f9dea7ec1e8e',

  // Search Performance > Landing Pages Overview.
  LANDING_PAGE_URL_RANKINGS: '966de1fc-84f7-4cfa-a927-638799235628',
  LANDING_PAGE_AVERAGE_POSITION: 'ff61c90b-c8b4-407d-bd68-e4b13b0ac9ff',
  LANDING_PAGE_URL_SPREAD: 'dcd881c1-115a-4a9e-b04b-0383baae5b9c',
  LANDING_PAGE_MOVEMENT: '8baa47bc-c6f3-4aec-bcec-e360978e442a',
  LANDING_PAGES_TABLE: '539a5676-5d41-46de-8b17-a8da1dc7ae6e',

  // Search Performance > Traffic Potential.
  TRAFFIC_POTENTIAL_SEARCH_VOLUME: 'a77e851d-4426-474f-b317-cbd526435bdc',
  TRAFFIC_POTENTIAL_AVERAGE_POSITION: '4c69ff79-9b9d-4232-90ae-c8304a967567',
  TRAFFIC_POTENTIAL_KEYWORD_TABLE: 'd44021c4-a632-4b07-8b06-bf19c1d75029',
  TRAFFIC_POTENTIAL_TAG_TABLE: 'f19c83b6-d7a1-4a23-ab20-09da4f9229a2',
  TRAFFIC_POTENTIAL_TAG_VALUE_TABLE: 'e4ca4895-f0f4-4899-b221-7f8f8735391a',

  // Column-based filter elements (option lists).
  TARGET_FILTER: 'd3befb0d-fe4a-425f-903c-0a7651a71a9c',
  TAG_FILTER: '625defad-a4ee-47ec-bf02-9e063a1383ff',
});

/**
 * The `multiChart` / `multiTable` containers. They are UI-only pill containers with no blocks
 * of their own: `POST /data` answers HTTP 500 with an empty body (G13). Never call them; the
 * nested elements above carry the data.
 */
export const SEO_CONTAINER_ELEMENT_IDS = Object.freeze(new Set([
  '670e334a-1fe5-41a2-aaf4-8c08aeb9c4a9', // Search Performance development (multiChart)
  '1aad879c-f46b-44a1-a035-9609f2feafc6', // Traffic Potential by Tag (multiTable)
  'e219b01c-895b-45c6-a86c-0186913318f3', // Traffic Potential by Keyword (multiTable)
]));

/** The only elements that take `auto_bucketing` (the line charts). */
export const SEO_LINE_ELEMENT_IDS = Object.freeze(new Set([
  SEO_ELEMENT_IDS.DASHBOARD_SOV_LINE,
  SEO_ELEMENT_IDS.DASHBOARD_TRAFFIC_LINE,
  SEO_ELEMENT_IDS.DASHBOARD_POSITION_LINE,
  SEO_ELEMENT_IDS.SOV_LINE,
  SEO_ELEMENT_IDS.POSITION_LINE,
  SEO_ELEMENT_IDS.TRAFFIC_LINE,
]));

/** The tables: they never receive the `enumerable` intent filter (G7). */
export const SEO_TABLE_ELEMENT_IDS = Object.freeze(new Set([
  SEO_ELEMENT_IDS.DASHBOARD_SOV_TABLE,
  SEO_ELEMENT_IDS.DASHBOARD_TRAFFIC_TABLE,
  SEO_ELEMENT_IDS.DASHBOARD_POSITION_TABLE,
  SEO_ELEMENT_IDS.PERIOD_DELTAS_TABLE,
  SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE,
  SEO_ELEMENT_IDS.LANDING_PAGES_TABLE,
  SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE,
  SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_TAG_TABLE,
  SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_TAG_VALUE_TABLE,
]));
