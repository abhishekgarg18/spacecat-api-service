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
import { normalizeLandingPageRows } from '../normalizers.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { TABLE_MAX_RESPONSE_BYTES } from '../constants.js';
import { elementScope } from './common.js';

/**
 * `landing-pages`: which pages gained or lost organic traffic, and how many keywords does each
 * rank for? The Aggregated Landing Pages table, fetched once unpaginated and unsorted; the
 * caller filters, sorts and pages. Only `urlEquals` is sent upstream (`dynamic.url` `eq`, 3.8 s):
 * a fragment filter is applied on the client, because `contains` takes up to 21 s on the table.
 */

/** Parameters: project, target, domain, dates, SERP features, tags, segment, `urlEquals`. */
export const spec = Object.freeze({
  project: 'default',
  target: true,
  dates: true,
  domain: true,
  serpFeatures: true,
  tags: true,
  segment: true,
  intents: 'reject',
  url: 'equals',
});

export async function run({
  session, query, resolved, log, reqCtx,
}) {
  const scope = elementScope(query, resolved);
  const legs = [{
    block: 'rows',
    required: true,
    sizeCode: 'tooManyRows',
    run: async () => normalizeLandingPageRows(await session.elements.fetch(
      SEO_ELEMENT_IDS.LANDING_PAGES_TABLE,
      buildElementPayload(SEO_ELEMENT_IDS.LANDING_PAGES_TABLE, scope),
      { maxResponseBytes: TABLE_MAX_RESPONSE_BYTES },
    )),
  }];

  const { values, errors } = await runLegs(legs, { log, reqCtx });
  return {
    blocks: { rows: values.rows },
    errors,
    effective: null,
    granularity: null,
  };
}
