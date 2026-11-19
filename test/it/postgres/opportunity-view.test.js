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

import { ctx } from './harness.js';
import {
  resetPostgres,
  seedOpportunityViewFixture,
  seedOpportunityViewAgenticFixture,
  seedOpportunityViewCitedFixture,
  seedOpportunityViewLinkedinFixture,
  seedOpportunityViewWikipediaFixture,
  seedOpportunityViewRobotsFixture,
  seedOpportunityViewInfoGainFixture,
  seedOpportunityViewCompetitorFixture,
  seedOpportunityViewPageTocFixture,
  seedOpportunityViewPageMetaFixture,
  seedOpportunityViewPageCommerceFixture,
  seedOpportunityViewPrerenderFixture,
  seedOpportunityViewIndexFixture,
} from './seed.js';
import opportunityViewTests from '../shared/tests/opportunity-view.js';
import opportunityViewAgenticTests from '../shared/tests/opportunity-view-agentic.js';
import opportunityViewFamilyTests from '../shared/tests/opportunity-view-families.js';
import opportunityViewPageTests from '../shared/tests/opportunity-view-pages.js';
import opportunityViewIndexTests from '../shared/tests/opportunity-view-index.js';

opportunityViewTests(() => ctx.httpClient, async () => {
  await resetPostgres();
  await seedOpportunityViewFixture();
});

// Its own reset, so each family's row counts and freshness are its own.
opportunityViewAgenticTests(() => ctx.httpClient, async () => {
  await resetPostgres();
  await seedOpportunityViewAgenticFixture();
});

// Each family resets first, so its row counts and freshness are its own.
const reseed = (seed) => async () => {
  await resetPostgres();
  await seed();
};

opportunityViewFamilyTests(() => ctx.httpClient, {
  cited: reseed(seedOpportunityViewCitedFixture),
  linkedin: reseed(seedOpportunityViewLinkedinFixture),
  wikipedia: reseed(seedOpportunityViewWikipediaFixture),
  robots: reseed(seedOpportunityViewRobotsFixture),
  infoGain: reseed(seedOpportunityViewInfoGainFixture),
  competitor: reseed(seedOpportunityViewCompetitorFixture),
});

opportunityViewPageTests(() => ctx.httpClient, {
  pageToc: reseed(seedOpportunityViewPageTocFixture),
  pageMeta: reseed(seedOpportunityViewPageMetaFixture),
  pageCommerce: reseed(seedOpportunityViewPageCommerceFixture),
  prerender: reseed(seedOpportunityViewPrerenderFixture),
});

// The opportunity index: its own reset, so its fixture is the only opportunity data it sees
// besides the baseline. Both groups inside need the data-service image that carries
// rpc_opportunity_suggestion_counts: the rows group expects no warning and counts the active
// suggestions independently, the counts group asserts the numbers (see the suite).
opportunityViewIndexTests(() => ctx.httpClient, async () => {
  await resetPostgres();
  await seedOpportunityViewIndexFixture();
});
