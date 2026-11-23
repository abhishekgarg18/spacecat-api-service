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

import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';

import { CARD_FLAGS } from '../../../src/support/opportunity-view/index-builder.js';

const MODULE = '../../../src/support/geo-experiment-report/content-visibility.js';
const SOURCES = '../../../src/support/opportunity-view/sources.js';
const URL_A = 'https://example.com/A/';
const URL_B = 'https://example.com/b';

function suggestion(url = URL_A, data = {}, extra = {}) {
  return {
    status: 'NEW',
    data: {
      url, wordCountBefore: 1, wordCountAfter: 3, ...data,
    },
    ...extra,
  };
}

describe('geo experiment report content visibility', () => {
  let computeContentVisibility;
  let scorePath;
  let calculateChangePercent;
  let calculateRelativeGrowthPercent;
  let calculateHybridMetricChange;
  let loadContentVisibilityInputs;
  let CONTENT_VISIBILITY_FLAG_KEYS;
  let sandbox;
  let scope;
  let sources;
  let context;
  let input;
  let entity;
  let feedEntity;
  let values;

  before(async () => {
    ({
      computeContentVisibility,
      scorePath,
      calculateChangePercent,
      calculateRelativeGrowthPercent,
      calculateHybridMetricChange,
      loadContentVisibilityInputs,
      CONTENT_VISIBILITY_FLAG_KEYS,
    } = await esmock(MODULE, {
      [SOURCES]: {
        assertSuggestionFeedScope: (...args) => scope(...args),
        loadViewSources: (...args) => sources(...args),
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    scope = sandbox.stub().resolves();
    values = {
      prerenderStatus: null,
      deployedPrerenderUrls: new Map(),
      edgeDeployedUrls: new Map(),
      geoExperiments: {},
    };
    sources = sandbox.stub().resolves({
      values,
      states: {
        prerenderStatus: 'ok',
        deployedPrerenderUrls: 'ok',
        edgeDeployedUrls: 'ok',
        geoExperiments: 'ok',
      },
    });
    entity = {
      getId: () => 'first',
      getSiteId: () => 'site',
      getType: () => 'prerender',
      getStatus: () => 'NEW',
    };
    feedEntity = {
      getId: () => 'suggestion',
      getOpportunityId: () => 'first',
      getStatus: () => 'NEW',
      getData: () => ({ url: URL_A, wordCountBefore: '1', wordCountAfter: '3' }),
      getUpdatedAt: () => '2026-11-16',
      getCreatedAt: () => '2026-11-15',
    };
    context = {
      dataAccess: {
        Opportunity: { allBySiteId: sandbox.stub().resolves([entity]) },
        Suggestion: { allByOpportunityId: sandbox.stub().resolves([feedEntity]) },
      },
    };
    input = { siteEntity: {}, site: { id: 'site' } };
  });

  afterEach(() => sandbox.restore());

  it('uses path-only lowercase keys, drops one trailing slash, and preserves invalid input', () => {
    expect(scorePath('https://www.other.com/A/?q=1#x')).to.equal('/a');
    expect(scorePath('https://example.com')).to.equal('/');
    expect(scorePath('/A/')).to.equal('/a/');
    expect(scorePath('relative/PATH')).to.equal('relative/path');
  });

  it('returns null scores and an empty baseline map without data', () => {
    expect(computeContentVisibility()).to.deep.equal({
      baseline: null, after: null, change: null, baselineByUrlPath: new Map(),
    });
    const result = computeContentVisibility({ suggestions: [suggestion()] });
    expect(result.baseline).to.equal(null);
    expect(result.after).to.equal(null);
    expect(result.baselineByUrlPath.get('/a')).to.equal(33);
  });

  it('parses counts like the UI, rounds individual scores before averaging, and dedupes paths', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { wordCountBefore: '1 words', wordCountAfter: '3' }),
        suggestion(URL_B, { wordCountBefore: 2, wordCountAfter: 3 }),
        suggestion('https://example.com/c', { wordCountBefore: 0, wordCountAfter: 20 }),
      ],
      measuredUrls: ['https://www.other.com/a', URL_A, URL_B, 'https://example.com/c'],
    });
    expect(result).to.deep.equal({
      baseline: 33,
      after: 33,
      change: 0,
      baselineByUrlPath: new Map([['/a', 33], ['/b', 67], ['/c', 0]]),
    });
  });

  it('caps at 100 but does not clamp negative scores', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { wordCountBefore: 4, wordCountAfter: 3 }),
        suggestion(URL_B, { wordCountBefore: -1, wordCountAfter: 3 }),
      ],
      measuredUrls: [URL_A, URL_B],
    });
    expect([...result.baselineByUrlPath.values()]).to.deep.equal([100, -33]);
    expect(result.baseline).to.equal(34);
    expect(result.after).to.equal(34);
  });

  it('ignores inactive and URL-less rows, missing counts, and non-matching measured URLs', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, {}, { status: 'OUTDATED' }),
        suggestion(''),
        suggestion(URL_B, { wordCountBefore: undefined, wordCountAfter: undefined }),
        suggestion('https://example.com/c', { wordCountAfter: 'broken' }),
      ],
      measuredUrls: [URL_A, URL_B],
    });
    expect(result.baseline).to.equal(null);
    expect(result.after).to.equal(null);
    expect(result.change).to.equal(null);
    expect(result.baselineByUrlPath.size).to.equal(0);
    expect(computeContentVisibility({
      suggestions: [suggestion()], measuredUrls: [URL_B],
    }).after).to.equal(null);
  });

  it('retains all six active statuses', () => {
    const statuses = ['NEW', 'PENDING_VALIDATION', 'APPROVED', 'IN_PROGRESS', 'FIXED', 'SKIPPED'];
    const urls = statuses.map((status) => `https://example.com/${status}`);
    const result = computeContentVisibility({
      suggestions: statuses.map((status, i) => suggestion(urls[i], {}, { status })),
      measuredUrls: urls,
    });
    expect(result.baselineByUrlPath.size).to.equal(6);
    expect(result.baseline).to.equal(33);
    expect(result.after).to.equal(44);
    expect(result.change).to.equal(33);
  });

  it('keeps the first canonical row on an exact timestamp tie (not the smallest id)', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { wordCountBefore: 1 }, { id: 'z', updatedAt: '2026-11-16' }),
        suggestion(URL_A, { wordCountBefore: 2 }, { id: 'a', updatedAt: '2026-11-16' }),
      ],
      measuredUrls: [URL_A],
    });
    expect(result.baseline).to.equal(33);
  });

  it('prefers edge-deployed duplicates over newer non-deployed rows, before enrichment', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { wordCountBefore: 1 }, { updatedAt: '2026-11-16' }),
        suggestion(URL_A, { wordCountBefore: 2, edgeDeployed: 1 }, { createdAt: '2026-10-01' }),
        suggestion(URL_A, { wordCountBefore: 3 }, { status: 'FIXED', updatedAt: '2026-11-17' }),
      ],
      measuredUrls: [URL_A],
    });
    expect(result.baseline).to.equal(67);
    expect(result.after).to.equal(100);
    expect(result.change).to.equal(49);
  });

  it('uses newest timestamps with createdAt fallback, and preserves first on invalid dates', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { wordCountBefore: 1 }, { createdAt: '2026-10-01' }),
        suggestion(URL_A, { wordCountBefore: 2 }, { updatedAt: '2026-11-01' }),
        suggestion(URL_B, { wordCountBefore: 1 }, { updatedAt: 'invalid' }),
        suggestion(URL_B, { wordCountBefore: 2 }, { updatedAt: 123, createdAt: 123 }),
      ],
      measuredUrls: [URL_A, URL_B],
    });
    expect(result.baselineByUrlPath).to.deep.equal(new Map([['/a', 67], ['/b', 33]]));
  });

  it('falls back to flattened suggestions when data is missing', () => {
    const result = computeContentVisibility({
      suggestions: [{
        status: 'NEW', url: URL_A, wordCountBefore: '0', wordCountAfter: '10',
      }],
      measuredUrls: [URL_A],
    });
    expect(result.baseline).to.equal(0);
    expect(result.after).to.equal(0);
    expect(result.change).to.equal(0);
  });

  it('does not trust stored isDeployed, and lets the last different-URL path key win', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { isDeployed: true, wordCountBefore: 1 }),
        suggestion('https://www.example.com/a', { wordCountBefore: 2 }),
      ],
      measuredUrls: [URL_A],
    });
    expect(result.baseline).to.equal(67);
    expect(result.after).to.equal(67);
  });

  it('joins raw URL overlay keys supplied by OV and scores deployed rows without word counts', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A),
        suggestion(URL_B, { wordCountAfter: 0 }),
      ],
      deployedPrerenderUrls: new Map([[URL_A, '2026-11-16']]),
      edgeDeployedUrls: new Map([[URL_B, { sources: ['meta-tags'] }]]),
      measuredUrls: [URL_A, URL_B],
    });
    expect(result.baseline).to.equal(33);
    expect(result.after).to.equal(100);
    expect(result.change).to.equal(203);
  });

  it('preserves OV inclusion of all three browser-flag-gated edge deployment types', () => {
    const types = ['meta-tags', 'content-freshness', 'offsite-competitor-analysis'];
    types.forEach((type) => {
      const result = computeContentVisibility({
        suggestions: [suggestion()],
        edgeDeployedUrls: new Map([[URL_A, { sources: [type] }]]),
        measuredUrls: [URL_A],
      });
      expect(result.after).to.equal(100);
    });
  });

  ['meta-tags', 'content-freshness'].forEach((type, index) => {
    it(`applies the tenant flag to ${type} edge deployments`, () => {
      const edgeDeployedUrls = new Map([[URL_A, { sources: [type] }]]);
      const args = {
        suggestions: [suggestion()],
        edgeDeployedUrls,
        measuredUrls: [URL_A],
      };
      const flagKey = CONTENT_VISIBILITY_FLAG_KEYS[index];
      const flags = Object.fromEntries(CONTENT_VISIBILITY_FLAG_KEYS.map((key) => [key, true]));
      const disabled = computeContentVisibility({ ...args, flags: { ...flags, [flagKey]: false } });
      expect(disabled.baseline).to.equal(33);
      expect(disabled.after).to.equal(33);
      expect(disabled.change).to.equal(0);
      const enabled = computeContentVisibility({ ...args, flags });
      expect(enabled.after).to.equal(100);
      expect(enabled.change).to.equal(203);
      expect(computeContentVisibility({ ...args, flags: {} }).after).to.equal(33);
      expect(edgeDeployedUrls.get(URL_A).sources).to.deep.equal([type]);
    });
  });

  it('evaluates only flags that card mode also evaluates', () => {
    // Card mode reads the UI placeholder as a constant off; the report must not ask for it either.
    expect(Object.values(CARD_FLAGS)).to.include.members(CONTENT_VISIBILITY_FLAG_KEYS);
  });

  it('always hides offsite-competitor-analysis edge deployments when flags are supplied', () => {
    const args = {
      suggestions: [suggestion()],
      edgeDeployedUrls: new Map([[URL_A, { sources: ['offsite-competitor-analysis'] }]]),
      measuredUrls: [URL_A],
    };
    const allOn = Object.fromEntries(CONTENT_VISIBILITY_FLAG_KEYS.map((key) => [key, true]));
    // The UI placeholder key, even if a caller supplied it.
    [{}, allOn, { ...allOn, 'FT_LLMO-COMPETITOR-ANALYSIS': true }].forEach((flags) => {
      const result = computeContentVisibility({ ...args, flags });
      expect(result.after, JSON.stringify(flags)).to.equal(33);
      expect(result.change, JSON.stringify(flags)).to.equal(0);
    });
    // Another source on the same URL still counts.
    const mixed = new Map([[URL_A, { sources: ['offsite-competitor-analysis', 'headings'] }]]);
    expect(computeContentVisibility({ ...args, edgeDeployedUrls: mixed, flags: {} }).after)
      .to.equal(100);
  });

  it('keeps mixed-source URLs when any source survives, including unknown types', () => {
    const args = {
      suggestions: [suggestion()],
      measuredUrls: [URL_A],
      flags: {},
    };
    const mixed = new Map([[URL_A, { sources: ['meta-tags', 'headings', 'content-freshness'] }]]);
    expect(computeContentVisibility({ ...args, edgeDeployedUrls: mixed }).after).to.equal(100);
    const gated = new Map([[URL_A, { sources: ['meta-tags', 'content-freshness'] }]]);
    expect(computeContentVisibility({ ...args, edgeDeployedUrls: gated }).after).to.equal(33);
    [new Map(), new Map([[URL_A, {}]]), new Map([[URL_A, { sources: [] }]])].forEach((map) => {
      expect(computeContentVisibility({ ...args, edgeDeployedUrls: map }).after).to.equal(33);
    });
    expect(computeContentVisibility({
      ...args,
      edgeDeployedUrls: gated,
      flags: { 'FT_LLMO-4911': true },
    }).after).to.equal(100);
    expect(mixed.get(URL_A).sources).to.deep.equal(['meta-tags', 'headings', 'content-freshness']);
  });

  it('does not suppress own deployment facts when all other-opportunity flags are off', () => {
    const result = computeContentVisibility({
      suggestions: [suggestion(URL_A, { edgeDeployed: 1 }), suggestion(URL_B)],
      measuredUrls: [URL_A, URL_B],
      deployedPrerenderUrls: new Map([[URL_B, 'date']]),
      flags: {},
    });
    expect(result.after).to.equal(100);
  });

  it('treats stored coverage markers as truthy, including the string false', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { coveredByDomainWide: 'false' }),
        suggestion(URL_B, { coveredByPattern: 'true', wordCountAfter: 0 }),
      ],
      measuredUrls: [URL_A, URL_B],
    });
    expect(result.baseline).to.equal(33);
    expect(result.after).to.equal(100);
  });

  it('fixed wildcard domains cover pages, exclude domain rows, and hide non-deployed patterns', () => {
    const pattern = 'https://example.com/blog/*';
    const result = computeContentVisibility({
      suggestions: [
        suggestion('https://example.com/*', { isDomainWide: true, allowedRegexPatterns: ['/*'] }, { status: 'FIXED' }),
        suggestion(URL_A),
        suggestion(pattern, { allowedRegexPatterns: ['/blog/*'] }),
        suggestion(URL_B, { allowedRegexPatterns: ['/b/*'], edgeDeployed: 1 }),
      ],
      edgeDeployedUrls: new Map([[pattern, { sources: ['headings'] }]]),
      measuredUrls: [URL_A, pattern, URL_B],
    });
    expect(result.baselineByUrlPath).to.deep.equal(new Map([['/a', 33], ['/b', 33]]));
    expect(result.after).to.equal(100);
  });

  it('does not auto-cover pages for sheet-only or edgeDeployed-only domain deployments', () => {
    [false, true].forEach((edgeDeployed) => {
      const domain = 'https://example.com/*';
      const result = computeContentVisibility({
        suggestions: [
          suggestion(domain, { isDomainWide: true, allowedRegexPatterns: ['/*'], edgeDeployed }),
          suggestion(URL_A),
          suggestion(URL_B, { allowedRegexPatterns: ['/b/*'] }),
        ],
        deployedPrerenderUrls: new Map([[domain, 'date']]),
        measuredUrls: [URL_A, URL_B],
      });
      expect(result.after).to.equal(33);
      expect(result.baselineByUrlPath.has('/b')).to.equal(false);
    });
  });

  it('requires the literal /* rule for automatic domain-wide coverage', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion('https://example.com/*', { isDomainWide: true }, { status: 'FIXED' }),
        suggestion(URL_A),
      ],
      measuredUrls: [URL_A],
    });
    expect(result.after).to.equal(33);
  });

  it('includes path rows without treating their patterns as coverage of other pages', () => {
    const pattern = 'https://example.com/blog/*';
    const result = computeContentVisibility({
      suggestions: [
        suggestion(pattern, { allowedRegexPatterns: ['/blog/*'], edgeDeployed: 1 }),
        suggestion('https://example.com/blog/page'),
      ],
      measuredUrls: [pattern, 'https://example.com/blog/page'],
    });
    expect(result.baselineByUrlPath.size).to.equal(2);
    expect(result.after).to.equal(67);
  });

  it('keeps domain, path and page dedupe buckets separate before path-map overwrites', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { isDomainWide: true, wordCountBefore: 3 }),
        suggestion(URL_A, { allowedRegexPatterns: [], wordCountBefore: 2 }),
        suggestion(URL_A, { wordCountBefore: 1 }),
      ],
      measuredUrls: [URL_A],
    });
    expect(result.baseline).to.equal(33);
    expect(result.after).to.equal(33);
  });

  it('folds status.json edge pages into existing suggestions only with exact boolean flags', () => {
    const urls = [URL_A, URL_B, 'https://example.com/c', 'https://example.com/d'];
    const result = computeContentVisibility({
      suggestions: urls.map((url) => suggestion(url)),
      prerenderStatus: {
        lastAuditSuccess: false,
        scrapingErrorRate: 100,
        pages: [
          { url: 'https://www.example.com/a', isDeployedAtEdge: true, needsPrerender: true },
          { url: URL_B, isDeployedAtEdge: true, needsPrerender: false },
          { url: urls[2], isDeployedAtEdge: 1, needsPrerender: true },
          { url: urls[3], isDeployedAtEdge: true, needsPrerender: 'true' },
          { url: 'https://example.com/absent', isDeployedAtEdge: true, needsPrerender: true },
        ],
      },
      measuredUrls: [...urls, 'https://example.com/absent'],
    });
    expect(result.baseline).to.equal(33);
    expect(result.after).to.equal(50);
  });

  it('adds successful non-prerender pages at 100, overriding suggestions without double counting', () => {
    const result = computeContentVisibility({
      suggestions: [suggestion()],
      prerenderStatus: {
        pages: [
          { url: URL_A, needsPrerender: false, scrapingStatus: 'success' },
          { url: URL_A, needsPrerender: false, scrapingStatus: 'success' },
          { url: URL_B, needsPrerender: false, scrapingStatus: 'success' },
          { url: 'https://example.com/failed', needsPrerender: false, scrapingStatus: 'failed' },
          { url: '', needsPrerender: false, scrapingStatus: 'success' },
        ],
      },
      measuredUrls: [URL_A, URL_B, 'https://example.com/failed'],
    });
    expect(result.baseline).to.equal(33);
    expect(result.after).to.equal(100);
    const onlyStatus = computeContentVisibility({
      prerenderStatus: { pages: [{ url: URL_B, needsPrerender: false, scrapingStatus: 'success' }] },
      measuredUrls: [URL_B],
    });
    expect(onlyStatus.baseline).to.equal(null);
    expect(onlyStatus.after).to.equal(100);
    expect(onlyStatus.change).to.equal(null);
  });

  it('skips URLs that are not strings instead of throwing', () => {
    const result = computeContentVisibility({
      suggestions: [suggestion(), suggestion(42)],
      prerenderStatus: {
        pages: [
          { isDeployedAtEdge: true, needsPrerender: true },
          { url: 7, needsPrerender: false, scrapingStatus: 'success' },
        ],
      },
      measuredUrls: [URL_A, null, { href: URL_B }],
    });
    expect(result).to.deep.equal({
      baseline: 33, after: 33, change: 0, baselineByUrlPath: new Map([['/a', 33]]),
    });
  });

  it('rejects non-finite count scores but includes valid-after rows in the effective denominator', () => {
    const result = computeContentVisibility({
      suggestions: [
        suggestion(URL_A, { wordCountBefore: '9'.repeat(400) }),
        suggestion(URL_B, { wordCountAfter: '9'.repeat(400) }),
      ],
      measuredUrls: [URL_A, URL_B],
    });
    expect(result.baseline).to.equal(null);
    expect(result.after).to.equal(0);
    expect(result.change).to.equal(null);
  });

  it('calculates absolute and relative change with UI rounding and zero-baseline behavior', () => {
    expect(calculateChangePercent(10.2, 12.8)).to.equal(3);
    expect(calculateRelativeGrowthPercent(0, 0)).to.equal(0);
    expect(calculateRelativeGrowthPercent(0, 10)).to.equal(null);
    expect(calculateRelativeGrowthPercent(30, 40)).to.equal(33);
    expect(calculateHybridMetricChange(30, 40)).to.equal(33);
    expect(calculateHybridMetricChange(0, 40)).to.equal(40);
    expect(calculateHybridMetricChange(-10, 40)).to.equal(50);
    const result = computeContentVisibility({
      suggestions: [suggestion(URL_A, { wordCountBefore: 0, edgeDeployed: 1 })],
      measuredUrls: [URL_A],
    });
    expect(result.change).to.equal(100);
  });

  it('loads the first owned prerender opportunity in a valid status, checking scope before reads', async () => {
    context.dataAccess.Opportunity.allBySiteId.resolves([
      { ...entity, getSiteId: () => 'other' },
      { ...entity, getType: () => 'headings' },
      { ...entity, getStatus: () => 'FIXED' },
      { ...entity, getStatus: () => 'IN_PROGRESS' },
      { ...entity, getId: () => 'second' },
    ]);
    context.dataAccess.Suggestion.allByOpportunityId.resolves([
      feedEntity, { ...feedEntity, getOpportunityId: () => 'other' },
    ]);
    const result = await loadContentVisibilityInputs(context, input);
    expect(result.state).to.equal('ok');
    expect(result.inputs).to.deep.equal({
      suggestions: [{
        id: 'suggestion',
        status: 'NEW',
        data: feedEntity.getData(),
        updatedAt: '2026-11-16',
        createdAt: '2026-11-15',
      }],
      prerenderStatus: null,
      deployedPrerenderUrls: values.deployedPrerenderUrls,
      edgeDeployedUrls: values.edgeDeployedUrls,
    });
    sinon.assert.calledOnceWithExactly(context.dataAccess.Opportunity.allBySiteId, 'site');
    sinon.assert.calledOnceWithExactly(scope, context, { siteId: 'site', opportunityId: 'first' });
    sinon.assert.calledOnceWithExactly(context.dataAccess.Suggestion.allByOpportunityId, 'first');
    sinon.assert.callOrder(scope, context.dataAccess.Suggestion.allByOpportunityId, sources);
    sinon.assert.calledOnceWithExactly(sources, context, {
      ...input,
      opportunity: { id: 'first', type: 'prerender' },
      suggestions: result.inputs.suggestions,
    });
    const report = computeContentVisibility({ ...result.inputs, measuredUrls: [URL_A] });
    expect(report.baseline).to.equal(33);
  });

  it('returns no_opportunity without reading suggestions or overlays', async () => {
    context.dataAccess.Opportunity.allBySiteId.resolves([]);
    expect(await loadContentVisibilityInputs(context, input)).to.deep.equal({
      state: 'no_opportunity', inputs: null,
    });
    sinon.assert.notCalled(scope);
    sinon.assert.notCalled(context.dataAccess.Suggestion.allByOpportunityId);
    sinon.assert.notCalled(sources);
  });

  it('returns unavailable for malformed native opportunity and suggestion feeds', async () => {
    context.dataAccess.Opportunity.allBySiteId.resolves(null);
    expect((await loadContentVisibilityInputs(context, input)).state).to.equal('unavailable');
    context.dataAccess.Opportunity.allBySiteId.resolves([entity]);
    context.dataAccess.Suggestion.allByOpportunityId.resolves({});
    expect((await loadContentVisibilityInputs(context, input)).state).to.equal('unavailable');
    sinon.assert.notCalled(sources);
  });

  it('returns unavailable for failed opportunity, suggestion, and overlay reads', async () => {
    context.dataAccess.Opportunity.allBySiteId.rejects(new Error('offline'));
    expect((await loadContentVisibilityInputs(context, input)).state).to.equal('unavailable');
    context.dataAccess.Opportunity.allBySiteId.resolves([entity]);
    context.dataAccess.Suggestion.allByOpportunityId.rejects(new Error('offline'));
    expect((await loadContentVisibilityInputs(context, input)).state).to.equal('unavailable');
    context.dataAccess.Suggestion.allByOpportunityId.resolves([]);
    sources.rejects(new Error('offline'));
    expect((await loadContentVisibilityInputs(context, input)).state).to.equal('unavailable');
  });

  it('fails closed on suggestion-route denial and does not start the feed', async () => {
    scope.rejects(Object.assign(new Error('denied'), { sourceState: 'not-authorized' }));
    expect(await loadContentVisibilityInputs(context, input)).to.deep.equal({
      state: 'not_authorized', inputs: null,
    });
    sinon.assert.notCalled(context.dataAccess.Suggestion.allByOpportunityId);
    sinon.assert.notCalled(sources);
  });

  ['UnauthorizedProductError', 'EntitlementDenialError'].forEach((name) => {
    it(`recognizes a typed ${name} without relying on its message`, async () => {
      scope.rejects(Object.assign(new Error('anything'), { name }));
      expect((await loadContentVisibilityInputs(context, input)).state).to.equal('not_authorized');
    });
  });

  it('ignores the experiments overlay, which content visibility does not read', async () => {
    sources.resolves({ values, states: { geoExperiments: 'not-authorized' } });
    expect((await loadContentVisibilityInputs(context, input)).state).to.equal('ok');
  });

  ['edgeDeployedUrls', 'deployedPrerenderUrls', 'prerenderStatus'].forEach((id) => {
    it(`surfaces ${id} denial and unavailability, with denial taking precedence`, async () => {
      sources.resolves({ values, states: { [id]: 'unavailable' } });
      expect(await loadContentVisibilityInputs(context, input)).to.deep.equal({
        state: 'unavailable', inputs: null,
      });
      sources.resolves({ values, states: { [id]: 'not-authorized', another: 'unavailable' } });
      expect(await loadContentVisibilityInputs(context, input)).to.deep.equal({
        state: 'not_authorized', inputs: null,
      });
    });
  });
});
