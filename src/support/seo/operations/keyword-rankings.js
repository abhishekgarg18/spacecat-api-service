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
  keywordRowDates, normalizeCompareRows, normalizeKeywordRows,
} from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { TABLE_MAX_RESPONSE_BYTES } from '../constants.js';
import { elementScope } from './common.js';

/**
 * `keyword-rankings`: which keywords does the domain rank for, which gained or lost, with
 * which URLs - and, with `compareDomain`, where does a competitor rank for the same keywords.
 *
 * The table is fetched ONCE, unpaginated and unsorted (a server-side sort or page costs 17 to
 * 37 s against 3 to 15 s for the whole table); the caller filters, sorts and pages. The
 * comparison pull is the same table for the competitor, in parallel, reduced to the three
 * fields the join needs. Intents are not sent (the caller filters the `intents` column).
 */

/** Parameters: project, target, domain, compareDomain, dates, SERP features, tags, segment. */
export const spec = Object.freeze({
  project: 'default',
  target: true,
  dates: true,
  domain: true,
  compareDomain: true,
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
  const fetchTable = (domain) => elements.fetch(
    SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE,
    buildElementPayload(SEO_ELEMENT_IDS.KEYWORD_RANKINGS_TABLE, { ...scope, domain }),
    { maxResponseBytes: TABLE_MAX_RESPONSE_BYTES },
  );

  let effective = null;
  const legs = [{
    block: 'rows',
    required: true,
    sizeCode: 'tooManyKeywords',
    run: async () => {
      const raw = await fetchTable(scope.domain);
      effective = keywordRowDates(raw);
      return normalizeKeywordRows(raw);
    },
  }];
  if (resolved.compareDomain) {
    legs.push({
      block: 'compareRows',
      sizeCode: 'tooManyKeywords',
      run: async () => normalizeCompareRows(await fetchTable(resolved.compareDomain)),
    });
  }

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  return {
    blocks: { rows: values.rows, compareRows: values.compareRows ?? null },
    errors,
    effective,
    granularity: null,
  };
}
