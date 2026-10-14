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
  normalizeIntentByPosition, normalizeIntentTrafficHistory, normalizeKeywordMovement,
  normalizePositionSpreadHistory, normalizeStartEnd,
} from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { dateRange, elementScope } from './common.js';

/**
 * `keyword-summary`: how many keywords rank, how did they move, and how is the position mix
 * changing? Five numerics and bars of the Keyword Rankings Overview page, in parallel. The
 * `intents` filter is sent here (as `enumerable`) because these are numerics and bars; no
 * element receives `auto_bucketing` (the two history bars are always daily).
 */

/** Parameters: project, target, domain, dates, SERP features, tags, intents, segment. */
export const spec = Object.freeze({
  project: 'default',
  target: true,
  dates: true,
  domain: true,
  serpFeatures: true,
  tags: true,
  segment: true,
  intents: 'accept',
});

export async function run({
  session, query, resolved, log, reqCtx,
}) {
  const { elements } = session;
  const scope = elementScope(query, resolved);
  const call = (elementId) => elements.fetch(elementId, buildElementPayload(elementId, scope));

  const legs = [
    {
      block: 'rankingKeywords',
      run: async () => normalizeStartEnd(await call(SEO_ELEMENT_IDS.KEYWORD_RANKING_COUNT)),
    },
    {
      block: 'movement',
      run: async () => normalizeKeywordMovement(await call(SEO_ELEMENT_IDS.KEYWORD_MOVEMENT)),
    },
    {
      block: 'positionSpreadHistory',
      run: async () => normalizePositionSpreadHistory(
        await call(SEO_ELEMENT_IDS.KEYWORD_POSITION_SPREAD_HISTORY),
      ),
    },
    {
      block: 'intentTrafficHistory',
      run: async () => normalizeIntentTrafficHistory(
        await call(SEO_ELEMENT_IDS.KEYWORD_INTENT_TRAFFIC_HISTORY),
      ),
    },
    {
      block: 'intentByPosition',
      run: async () => normalizeIntentByPosition(
        await call(SEO_ELEMENT_IDS.KEYWORD_INTENT_BY_POSITION),
      ),
    },
  ];

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  return {
    blocks: {
      rankingKeywords: values.rankingKeywords,
      movement: values.movement,
      positionSpreadHistory: values.positionSpreadHistory,
      intentTrafficHistory: values.intentTrafficHistory,
      intentByPosition: values.intentByPosition,
    },
    errors,
    // The daily history bar reveals the first and last day the data source used.
    effective: values.positionSpreadHistory ? dateRange(values.positionSpreadHistory) : null,
    granularity: null,
  };
}
