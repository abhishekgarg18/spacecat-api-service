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

/*
 * Every family must project the SAME bytes from the same data regardless of the order the
 * suggestion feed arrives in.
 *
 * This is not cosmetic. The feed comes from `Suggestion.allByOpportunityId` /
 * `allByOpportunityIdAndStatus`, which return storage order: unordered in SQL terms and not
 * stable across reads. A comparator that tie-breaks on "loaded order" therefore reshuffles the
 * response for identical data, which makes the endpoint unstable for clients and makes any
 * row-order assertion flaky. Six families shipped that way (robots, cited, Wikipedia, page
 * suggestions, prerender and generic narrative) and the defect was invisible to their unit tests,
 * because each test fed rows in one fixed order. All nine are covered here.
 *
 * Inputs are the committed IT fixtures, so this runs against real captured producer data. The
 * permutations are deterministic (identity, reverse, rotate) so a failure reproduces exactly.
 */

import { expect } from 'chai';
import { buildAgenticErrorsView } from '../../../src/support/opportunity-view/agentic-errors.js';
import { buildCitedPlatformsView } from '../../../src/support/opportunity-view/cited-platforms.js';
import { buildWikipediaView } from '../../../src/support/opportunity-view/wikipedia-analysis.js';
import { buildRobotsBlockingView } from '../../../src/support/opportunity-view/robots-blocking.js';
import { buildCompetitorAnalysisView } from '../../../src/support/opportunity-view/competitor-analysis.js';
import { buildInfoGainView } from '../../../src/support/opportunity-view/info-gain.js';
import { buildGenericNarrativeView } from '../../../src/support/opportunity-view/generic-narrative.js';
import { buildPageSuggestionsView } from '../../../src/support/opportunity-view/page-suggestions.js';
import { buildPrerenderView } from '../../../src/support/opportunity-view/prerender.js';
import { agenticOpportunities, agenticSuggestions } from '../../it/postgres/seed-data/opportunity-view-agentic.js';
import { citedOpportunities, citedSuggestions } from '../../it/postgres/seed-data/opportunity-view-cited.js';
import { wikipediaOpportunities, wikipediaSuggestions } from '../../it/postgres/seed-data/opportunity-view-wikipedia.js';
import { robotsOpportunities, robotsSuggestions } from '../../it/postgres/seed-data/opportunity-view-robots.js';
import { competitorOpportunities, competitorSuggestions } from '../../it/postgres/seed-data/opportunity-view-competitor.js';
import { infoGainOpportunities, infoGainSuggestions } from '../../it/postgres/seed-data/opportunity-view-info-gain.js';
import { narrativeOpportunities, narrativeSuggestions } from '../../it/postgres/seed-data/opportunity-view.js';
import { pageMetaOpportunities, pageMetaSuggestions } from '../../it/postgres/seed-data/opportunity-view-page-meta.js';
import { pageTocOpportunities, pageTocSuggestions } from '../../it/postgres/seed-data/opportunity-view-page-toc.js';
import { pageCommerceOpportunities, pageCommerceSuggestions } from '../../it/postgres/seed-data/opportunity-view-page-commerce.js';
import { prerenderOpportunities, prerenderSuggestions } from '../../it/postgres/seed-data/opportunity-view-prerender.js';

const dto = (row) => ({
  id: row.id,
  siteId: row.site_id,
  type: row.type,
  data: row.data,
  status: row.status,
  title: row.title,
  description: row.description,
  guidance: row.guidance,
  tags: row.tags,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
const feed = (rows) => rows.map((row) => ({
  id: row.id, status: row.status, data: row.data, updatedAt: row.updated_at,
}));

// A site shape for the families that resolve relative row URLs against the site's base.
const site = { id: '33333333-3333-4333-b333-333333333333', baseUrl: 'https://www.example.com' };
// Prerender reads its stored sources explicitly: declaring them healthy-but-empty is what makes
// every row's live traffic 0, so every pair ties on traffic and the comparator has to finish the
// job on the row URL. A missing source would mark them unavailable and skip that path entirely.
const prerenderSources = {
  sourceInputs: {
    edgeDeployedUrls: new Map(),
    deployedPrerenderUrls: new Map(),
    prerenderStatus: {},
    agenticHits: new Map(),
    geoExperiments: {
      isGAExperience: true,
      inProgressSuggestionIds: [],
      completedSuggestionIds: [],
      failedOrCancelledSuggestionIds: [],
    },
  },
  sourceStates: {
    edgeDeployedUrls: 'ok',
    deployedPrerenderUrls: 'ok',
    prerenderStatus: 'ok',
    agenticHits: 'ok',
    geoExperiments: 'ok',
  },
};

const FAMILIES = [
  ['agentic errors', buildAgenticErrorsView, agenticOpportunities, agenticSuggestions, {}],
  ['cited platforms', buildCitedPlatformsView, citedOpportunities, citedSuggestions, {}],
  ['Wikipedia', buildWikipediaView, wikipediaOpportunities, wikipediaSuggestions],
  ['robots blocking', buildRobotsBlockingView, robotsOpportunities, robotsSuggestions, {}],
  ['competitor', buildCompetitorAnalysisView, competitorOpportunities, competitorSuggestions, {}],
  ['info gain', buildInfoGainView, infoGainOpportunities, infoGainSuggestions, {}],
  ['generic narrative', buildGenericNarrativeView, narrativeOpportunities, narrativeSuggestions, {}],
  // One page type per config shape: plain per-URL grouping (meta-tags), nested parent/child rows
  // with a high-impact selection (toc), and store-view bucketing (commerce).
  ['page suggestions (meta-tags)', buildPageSuggestionsView, pageMetaOpportunities, pageMetaSuggestions, { query: {}, site }],
  ['page suggestions (toc)', buildPageSuggestionsView, pageTocOpportunities, pageTocSuggestions, { query: {}, site }],
  ['page suggestions (commerce)', buildPageSuggestionsView, pageCommerceOpportunities, pageCommerceSuggestions, { query: {}, site }],
  ['prerender', buildPrerenderView, prerenderOpportunities, prerenderSuggestions, { query: {}, site, ...prerenderSources }],
];

// Identity, reverse and a rotation: enough to break any comparator that leans on arrival order,
// and deterministic so a failure is reproducible.
const PERMUTATIONS = [
  ['as loaded', (rows) => [...rows]],
  ['reversed', (rows) => [...rows].reverse()],
  ['rotated', (rows) => [...rows.slice(3), ...rows.slice(0, 3)]],
];

describe('Opportunity-view projection is independent of feed order', () => {
  FAMILIES.forEach(([name, build, opportunities, suggestions, extra]) => {
    it(`${name} projects identical bytes however the feed is ordered`, () => {
      const opportunity = dto(opportunities[0]);
      const rows = feed(suggestions);
      expect(rows.length, `${name}: fixture has too few rows to permute`).to.be.greaterThan(3);
      const [baselineLabel, baseline] = PERMUTATIONS[0];
      const expected = JSON.stringify(build({
        opportunity, suggestions: baseline(rows), ...extra,
      }));
      PERMUTATIONS.slice(1).forEach(([label, permute]) => {
        const actual = JSON.stringify(build({
          opportunity, suggestions: permute(rows), ...extra,
        }));
        expect(actual, `${name}: ${label} differs from ${baselineLabel}`).to.equal(expected);
      });
    });
  });
});

/*
 * The comparators above are only half of it. A projection can also depend on arrival order by
 * SELECTING a row: "the suggestion that opened this group", "the earlier of two rows with the same
 * timestamp", "the first row carrying a fix". Those cases are invisible to the suite above,
 * because the production fixtures happen to contain no two rows that collide on a grouping key.
 *
 * So each case below takes a real fixture row and adds a deliberate collision: a second row with
 * the same key, a different id, and a different value in a field the projection reads. If the
 * winner is chosen by arrival order, permuting the feed changes the bytes.
 */
const collide = (row, changes) => ({
  ...row, data: { ...row.data, ...changes.data }, ...changes.row,
});

const COLLISIONS = [
  [
    /*
     * Same group key (`page <url>`), different `productInfo`. Commerce is the right type here:
     * `group.data` is read for `productLink` and the commerce content fields, so which member
     * supplies it is observable. (On a type that reads none of them the collision is invisible,
     * which is how the first version of this case passed against the bug.)
     */
    'page suggestions: two suggestions in one group',
    buildPageSuggestionsView,
    pageCommerceOpportunities,
    () => {
      const first = pageCommerceSuggestions[0];
      return [first, collide(first, {
        row: { id: 'ff000000-0000-4000-8000-000000000001' },
        data: {
          productInfo: { name: 'A different product', sku: 'SKU-COLLIDE' },
          productLinkUrl: 'https://www.example.test/collide',
        },
      })];
    },
    { query: {}, site },
  ],
  [
    /*
     * Same dedup key (`class:url`) AND the same timestamp, so only the id can decide which row's
     * fields survive. The row has to carry an ACTIVE status, or it is dropped before the dedup
     * and there is no collision to see.
     */
    'prerender: two rows with the same url and timestamp',
    buildPrerenderView,
    prerenderOpportunities,
    () => {
      const first = prerenderSuggestions.find((row) => row.data?.url && row.status === 'NEW');
      return [first, collide(first, {
        row: { id: 'ff000000-0000-4000-8000-000000000002' },
        data: { wordCountBefore: 11, wordCountAfter: 999, aiSummary: 'A different summary' },
      })];
    },
    { query: {}, site, ...prerenderSources },
  ],
  [
    /*
     * Same canonical pathname, so `mergeByPath` has to pick a primary whose category and country
     * win. It collides against the WHOLE feed, and against a row that actually reaches the output:
     * a pair on its own projects nothing, and a row filtered out by the retained-period window
     * takes its collision with it, so either shortcut makes this case vacuous.
     */
    'agentic errors: two rows merging on one pathname',
    buildAgenticErrorsView,
    agenticOpportunities,
    () => {
      const target = agenticSuggestions.find((row) => row.data?.url === '/');
      return [...agenticSuggestions, collide(target, {
        row: { id: 'ff000000-0000-4000-8000-000000000003' },
        data: { category: 'a-different-category', countryCode: 'ZZ' },
      })];
    },
    {},
  ],
];

describe('Opportunity-view projection does not pick a winner by feed order', () => {
  COLLISIONS.forEach(([name, build, opportunities, makeRows, extra]) => {
    it(`${name} projects identical bytes however the feed is ordered`, () => {
      const opportunity = dto(opportunities[0]);
      const rows = feed(makeRows());
      expect(rows.length, `${name}: needs at least a colliding pair`).to.be.greaterThan(1);
      const render = (ordered) => JSON.stringify(build({
        opportunity, suggestions: ordered, ...extra,
      }));
      // The same permutations as the comparator suite, not just a reversal: for a two-row case
      // reverse is the only permutation there is, but the agentic case collides against the whole
      // feed, where a rotation moves the colliding pair past other rows as well.
      const [baselineLabel, baseline] = PERMUTATIONS[0];
      const expected = render(baseline(rows));
      PERMUTATIONS.slice(1).forEach(([label, permute]) => {
        expect(render(permute(rows)), `${name}: ${label} differs from ${baselineLabel}`)
          .to.equal(expected);
      });
    });
  });
});
