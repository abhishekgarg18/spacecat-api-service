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

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import {
  CARD_UI_PIN,
  PRERENDER_CARD_SUGGESTION_STATUSES,
  buildCardIndex,
} from '../../../src/support/opportunity-view/index-builder.js';
import { toCardFields } from '../../../src/support/opportunity-view/index-sources.js';

/*
 * The expected cards in the fixture were produced by running the UI's own code (project-elmo-ui,
 * the SHA recorded in the fixture) over these cases: the helpers, the list code of
 * `useNewOpportunities` and the page's legacy read path (`OpportunitiesDashboard` and
 * `opportunityListCards`). A divergence of card mode
 * from the page is a failing test. `generate-card-rules-vectors.mjs` regenerates them.
 */
const vectors = JSON.parse(readFileSync(new URL('../../fixtures/opportunity-view/card-rules-vectors.json', import.meta.url), 'utf8'));

const PRERENDER_STATUSES = new Set(PRERENDER_CARD_SUGGESTION_STATUSES);

/** What `loadCardFields` reads by JSON path, from the vector's stored record. */
function fieldsOf(feed) {
  return new Map(feed.map((record) => [record.id, toCardFields({
    id: record.id,
    recommendations: record.guidance?.recommendations,
    projectedTrafficLost: record.data?.projectedTrafficLost,
    projectedTrafficValue: record.data?.projectedTrafficValue,
    scrapeForbidden: record.data?.scrapeForbidden,
    totalTags: record.data?.total_tags,
    tagsWithFixes: record.data?.tags_with_fixes,
    thumbnail: record.data?.thumbnail,
  })]));
}

function build(vector) {
  const prerenderCounts = new Map(Object.entries(vector.prerenderSuggestions)
    .map(([id, suggestions]) => [id, suggestions
      .filter((suggestion) => PRERENDER_STATUSES.has(suggestion.status)).length]));
  return buildCardIndex({
    orgId: 'org',
    brandId: null,
    siteId: vector.siteId ?? null,
    brandSiteMatch: 'all-brands',
    sites: [],
    feed: vector.feed,
    hasView: () => true,
    counts: new Map(Object.entries(vector.activeCounts)),
    prerenderCounts,
    fields: fieldsOf(vector.feed),
    flags: vector.flags,
    trial: { tier: null, gatingSkipped: false },
  });
}

/** Approved deviation X1: a record in two lists is one card, the first one the page renders. */
function firstCardPerKey(cards) {
  const seen = new Set();
  return cards.filter((card) => !seen.has(card.key) && seen.add(card.key));
}

/**
 * The thumbnail rule (LLMO-8468): card mode returns the normalized href of an https URL without a
 * user part, a valid RFC 3986 URI of at most 2048 characters; else null. It is taken from the code
 * under test, so the vectors only check which cards carry a thumbnail and that built cards carry
 * none; the rule itself is tested in index-sources.test.js.
 */
const allowedThumbnail = (thumbnail) => toCardFields({ thumbnail }).thumbnail;

/**
 * The page's expected cards with the approved differences applied: X1 (one card per key), X5
 * (no prerender figures in the index, so a prerender card shows no metric here) and the thumbnail
 * rule (the page shows any stored `data.thumbnail`; card mode keeps only a safe https URL).
 */
const approved = (expected) => firstCardPerKey(expected)
  .map((card) => (card.type === 'prerender' ? { ...card, metrics: [] } : card))
  .map((card) => ({ ...card, thumbnail: allowedThumbnail(card.thumbnail) }));

/**
 * The figures a card shows, as the page labels and prints them (`formatContentOptimizationMetrics`
 * with the identity number formatter the vectors use): shown when truthy, the value as printed.
 */
const shownMetrics = ({ projectedTrafficLost, projectedTrafficValue }) => [
  ...(projectedTrafficLost
    ? [{ label: 'projectedTrafficLostLabel', value: String(projectedTrafficLost) }] : []),
  ...(projectedTrafficValue
    ? [{ label: 'projectedRevenueImpactLabel', value: `$${projectedTrafficValue}` }] : []),
];

const project = (rows) => rows.map((row) => ({
  section: row.card.section,
  key: row.card.key,
  type: row.card.displayType,
  tags: row.card.tags,
  category: row.card.category,
  synthetic: row.card.synthetic,
  issues: row.card.figures.issues,
  metrics: shownMetrics(row.card.figures),
  thumbnail: row.card.thumbnail,
}));

describe('opportunity index card mode: UI vectors', () => {
  it('records the UI revision card mode is pinned to', () => {
    expect(vectors.generatedFrom.repository).to.equal('Adobe-AEM-Sites/project-elmo-ui');
    expect(vectors.generatedFrom.sha).to.equal(CARD_UI_PIN);
    expect(vectors.cases.length).to.be.greaterThan(5);
  });

  // A one-site case (`siteId`) is parity on a feed that already holds one site's records, as the
  // controller reads it (LLMO-8677): the builder applies no site filter, so the cards match the
  // page's cards for a brand whose only site it is, and the scope names that site.
  vectors.cases.filter((vector) => !vector.knownEdge).forEach((vector) => {
    it(vector.name, () => {
      const body = build(vector);
      expect(project(body.rows)).to.deep.equal(approved(vector.expected));
      expect(body.scope.siteId).to.equal(vector.siteId ?? null);
    });
  });

  it('keeps the prerender card whose suggestions have no URL, the one known edge, and matches the page otherwise', () => {
    // The page drops suggestions without `data.url`; a status count cannot see that, so card mode
    // keeps the card (documented in CONTRACT.md; none in production on 2026-10-16).
    const vector = vectors.cases.find((c) => c.knownEdge === 'prerender-without-url');
    const kept = Object.keys(vector.prerenderSuggestions);
    const actual = project(build(vector).rows);
    expect(actual.filter((card) => kept.includes(card.key))).to.have.length(1);
    expect(actual.filter((card) => !kept.includes(card.key)))
      .to.deep.equal(approved(vector.expected));
  });

  it('differs from the page only where X1 applies: the page renders a record in two lists twice', () => {
    const twoLists = vectors.cases.find((vector) => vector.name.includes('(X1)'));
    expect(twoLists.expected.length).to.be.greaterThan(firstCardPerKey(twoLists.expected).length);
    vectors.cases.filter((vector) => vector !== twoLists).forEach((vector) => {
      expect(firstCardPerKey(vector.expected)).to.deep.equal(vector.expected);
    });
  });

  it('compares thumbnails for real: the page shows some, card mode keeps the safe ones and drops the rest', () => {
    const expected = vectors.cases.flatMap((vector) => vector.expected);
    const shown = expected.filter((card) => card.thumbnail !== null);
    expect(shown.some((card) => allowedThumbnail(card.thumbnail) !== null), 'a kept https thumbnail').to.equal(true);
    expect(shown.some((card) => allowedThumbnail(card.thumbnail) === null), 'a dropped unsafe thumbnail').to.equal(true);
    // Built cards: the page builds the Robots and prerender cards without `data`.
    expect(expected.filter((card) => card.synthetic === 'llm-blocked' || card.type === 'prerender')
      .every((card) => card.thumbnail === null)).to.equal(true);
  });

  it('exercises the approved X5 and the known edge, so neither exemption is vacuous', () => {
    const prerenderMetrics = vectors.cases.flatMap((vector) => vector.expected)
      .filter((card) => card.type === 'prerender' && card.metrics.length > 0);
    expect(prerenderMetrics.length).to.be.greaterThan(0);
    expect(vectors.cases.filter((vector) => vector.knownEdge === 'prerender-without-url'))
      .to.have.length(1);
    // Traffic figures are compared for real: shown on some cards, hidden on technical ones.
    const shown = vectors.cases.flatMap((vector) => vector.expected)
      .filter((card) => card.type !== 'prerender' && card.metrics.length > 0);
    expect(shown.length).to.be.greaterThan(1);
  });
});
