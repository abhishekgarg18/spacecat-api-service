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

import { runLegs } from '../leg-runner.js';
import { buildElementPayload } from '../request-builders.js';
import {
  normalizeMovementGauges, normalizeStartEnd, normalizeUrlRankDistribution,
} from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { elementScope } from './common.js';

/**
 * `landing-page-summary`: how many URLs rank, and how did the average URL position and the URL
 * rank mix move? Four numerics and bars of the Landing Pages Overview page, in parallel.
 *
 * The URL filter is sent as `dynamic.url` (`eq` for `urlEquals`, `contains` for `urlContains`):
 * this is the only operation that sends `contains`, because on the numerics and bars it is the
 * cheap form (on the table it costs up to 21 s, so the table operation filters on the client).
 */

/** Parameters: project, target, domain, dates, SERP features, tags, intents, segment, URL. */
export const spec = Object.freeze({
  project: 'default',
  target: true,
  dates: true,
  domain: true,
  serpFeatures: true,
  tags: true,
  segment: true,
  intents: 'accept',
  url: 'both',
});

export async function run({
  session, query, resolved, log, reqCtx,
}) {
  const { elements } = session;
  const scope = elementScope(query, resolved);
  const call = (elementId) => elements.fetch(elementId, buildElementPayload(elementId, scope));

  const legs = [
    {
      block: 'rankingUrls',
      run: async () => normalizeStartEnd(await call(SEO_ELEMENT_IDS.LANDING_PAGE_URL_RANKINGS)),
    },
    {
      block: 'averageUrlPosition',
      run: async () => normalizeStartEnd(
        await call(SEO_ELEMENT_IDS.LANDING_PAGE_AVERAGE_POSITION),
      ),
    },
    {
      block: 'urlRankDistribution',
      run: async () => normalizeUrlRankDistribution(
        await call(SEO_ELEMENT_IDS.LANDING_PAGE_URL_SPREAD),
      ),
    },
    {
      block: 'movement',
      run: async () => normalizeMovementGauges(await call(SEO_ELEMENT_IDS.LANDING_PAGE_MOVEMENT)),
    },
  ];

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  return {
    blocks: {
      rankingUrls: values.rankingUrls,
      averageUrlPosition: values.averageUrlPosition,
      urlRankDistribution: values.urlRankDistribution,
      movement: values.movement,
    },
    errors,
    effective: null,
    granularity: null,
  };
}
