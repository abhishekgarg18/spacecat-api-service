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
  normalizeStartEnd, normalizeTrafficPotentialKeywordRows, normalizeTrafficPotentialTagRows,
} from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { TABLE_MAX_RESPONSE_BYTES } from '../constants.js';
import { elementScope } from './common.js';

/**
 * `traffic-potential`: how much more traffic and value would better rankings bring, and for
 * which keywords or tags?
 *
 *  - `groupBy=keyword`: Traffic Potential by Keyword, the source of every total;
 *  - `groupBy=tag`: Traffic Potential by Tag and the $-Value table by Tag, merged on the tag;
 *  - always: the start/end Search Volume (sent with `main_domain`, the one element that
 *    ignores `any_domain`) and Average Position, the only source of the start-snapshot values.
 *    The raw start values are returned; the caller nulls them when a filter is set, because the
 *    data source narrows only the end value.
 * Traffic and gains are per 30 days.
 */

/** Parameters: project, target, domain, dates, `groupBy`, SERP features, tags, segment. */
export const spec = Object.freeze({
  project: 'default',
  target: true,
  dates: true,
  domain: true,
  groupBy: true,
  serpFeatures: true,
  tags: true,
  segment: true,
  intents: 'reject',
});

export async function run({
  session, query, resolved, log, reqCtx,
}) {
  const { elements } = session;
  const scope = elementScope(query, resolved);
  const table = (elementId) => elements.fetch(
    elementId,
    buildElementPayload(elementId, scope),
    { maxResponseBytes: TABLE_MAX_RESPONSE_BYTES },
  );
  const numeric = (elementId) => elements.fetch(elementId, buildElementPayload(elementId, scope));

  const legs = [];
  if (query.groupBy === 'tag') {
    legs.push({
      block: 'tagRows',
      required: true,
      sizeCode: 'tooManyRows',
      run: async () => {
        const [traffic, value] = await Promise.all([
          table(SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_TAG_TABLE),
          table(SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_TAG_VALUE_TABLE),
        ]);
        return normalizeTrafficPotentialTagRows(traffic, value);
      },
    });
  } else {
    legs.push({
      block: 'keywordRows',
      required: true,
      sizeCode: 'tooManyKeywords',
      run: async () => normalizeTrafficPotentialKeywordRows(
        await table(SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_KEYWORD_TABLE),
      ),
    });
  }
  legs.push(
    {
      block: 'searchVolume',
      run: async () => normalizeStartEnd(
        await numeric(SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME),
      ),
    },
    {
      block: 'averagePosition',
      run: async () => normalizeStartEnd(
        await numeric(SEO_ELEMENT_IDS.TRAFFIC_POTENTIAL_AVERAGE_POSITION),
      ),
    },
  );

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  return {
    blocks: {
      keywordRows: values.keywordRows ?? null,
      tagRows: values.tagRows ?? null,
      searchVolume: values.searchVolume,
      averagePosition: values.averagePosition,
    },
    errors,
    effective: null,
    granularity: null,
  };
}
