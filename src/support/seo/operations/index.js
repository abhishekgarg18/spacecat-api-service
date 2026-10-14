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

import * as filters from './filters.js';
import * as portfolio from './portfolio.js';
import * as trends from './trends.js';
import * as keywordSummary from './keyword-summary.js';
import * as keywordRankings from './keyword-rankings.js';
import * as landingPageSummary from './landing-page-summary.js';
import * as landingPages from './landing-pages.js';
import * as trafficPotential from './traffic-potential.js';

/**
 * The operation registry: `:operation` -> `{ spec, run }`. `spec` declares the request
 * parameters the operation takes (see `parseSeoQuery`) and how its project and target resolve
 * (see `resolveScope`); `run` fetches the legs and returns
 * `{ blocks, errors, effective, granularity }`.
 *
 * The keys are the allowlist of the route: anything else is a 404 `unknownOperation`.
 */
export const SEO_OPERATIONS = Object.freeze({
  filters,
  portfolio,
  trends,
  'keyword-summary': keywordSummary,
  'keyword-rankings': keywordRankings,
  'landing-page-summary': landingPageSummary,
  'landing-pages': landingPages,
  'traffic-potential': trafficPotential,
});
