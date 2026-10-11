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
import nock from 'nock';
import { queryLlmoFiles } from '../../../src/controllers/llmo/llmo-query-handler.js';
import { SOURCE_STATES } from '../../../src/support/opportunity-view/sources.js';
import { normalizeSourceUrl } from '../../../src/support/opportunity-view/utils.js';
import { UnauthorizedProductError } from '../../../src/support/errors.js';
import { EntitlementDenialError } from '../../../src/support/entitlement-denial-error.js';

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const BASE_URL = 'https://www.example.com';
const MODULE = '../../../src/support/opportunity-view/sources.js';
const LD_MODULE = '../../../node_modules/@adobe/spacecat-shared-http-utils/'
  + 'node_modules/@adobe/spacecat-shared-launchdarkly-client/src/index.js';

function opportunity(id, type, tags = ['isElmo'], siteId = SITE_ID) {
  return {
    getId: () => id,
    getType: () => type,
    getTags: () => tags,
    getSiteId: () => siteId,
  };
}

function suggestion(opportunityId, data) {
  return { getOpportunityId: () => opportunityId, getData: () => data };
}

describe('lean Opportunity view native sources', () => {
  let sandbox;
  let context;
  let siteEntity;
  let input;
  let loadViewSources;
  let loadAgenticHits;
  let assertSuggestionFeedScope;
  let hasAccess;
  let flag;
  let bindings;
  let query;
  let readConfig;
  let commerce;
  let llmo;
  let modulePromise;
  let useNativeQuery;
  let gaFlag;
  let hasS2SCapability;

  async function provider(nativeQuery = false) {
    useNativeQuery = nativeQuery;
    modulePromise ??= esmock(MODULE, {
      '../../../src/support/access-control-util.js': {
        default: { fromContext: () => ({ hasAccess, hasS2SCapability }) },
      },
      '../../../src/controllers/llmo/llmo-query-handler.js': {
        queryLlmoFiles: (...args) => (useNativeQuery ? queryLlmoFiles(...args) : query(...args)),
      },
      '@adobe/spacecat-shared-launchdarkly-client': {
        LaunchDarklyClient: { createFrom: () => ({ variation: (...args) => gaFlag(...args) }) },
      },
    }, {
      // http-utils has a nested LD client, distinct from api-service's root package.
      [LD_MODULE]: {
        LaunchDarklyClient: { createFrom: () => ({ isFlagEnabledForIMSOrg: flag }) },
      },
      '../../../src/support/state-access-mapping-utils.js': {
        listFacsAccessMappings: (...args) => bindings(...args),
      },
      '@adobe/spacecat-shared-utils': { llmoConfig: { readConfig: (...args) => readConfig(...args) } },
    });
    const module = await modulePromise;
    loadViewSources = module.loadViewSources;
    loadAgenticHits = module.loadAgenticHits;
    assertSuggestionFeedScope = module.assertSuggestionFeedScope;
  }

  /** Drive which extras load by the raw opportunity type, and the FACS product header. */
  function asType(type, product = 'llmo') {
    input.opportunity.type = type;
    context.pathInfo.headers['x-product'] = product;
  }

  // Compiling the native wrapper is the expensive part of this file: the esmock dependency graph
  // is large and takes far longer than mocha's default budget. It is memoized, so it belongs in
  // `before` where it is paid once with a budget of its own. Leaving it in `beforeEach` charged
  // the whole compile to whichever case happened to run first, which is what timed out on CI.
  // The mock factories read the per-test stubs lazily, so compiling before they exist is safe.
  before(async function compileNativeWrapper() {
    this.timeout(180000);
    await provider();
  });

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    nock.disableNetConnect();
    hasAccess = sandbox.stub().resolves(true);
    hasS2SCapability = sandbox.stub().resolves({ allowed: true });
    gaFlag = sandbox.stub().resolves(true);
    flag = sandbox.stub().resolves(true);
    bindings = sandbox.stub().resolves([]);
    query = sandbox.stub().resolves({ data: { data: [] } });
    readConfig = sandbox.stub().resolves({ config: { categories: {} }, exists: false });
    llmo = { dataFolder: 'synthetic' };
    commerce = {};
    siteEntity = {
      getId: () => SITE_ID,
      getConfig: () => ({ getLlmoConfig: () => llmo, getCommerceLlmoConfig: () => commerce }),
    };
    context = {
      attributes: {
        authInfo: {
          getType: () => 'jwt',
          getTenantIds: () => ['tenant@AdobeOrg'],
          getProfile: () => ({ sub: 'reader@AdobeID' }),
          getFacsGroups: () => [],
          hasFacsPermission: () => true,
        },
      },
      pathInfo: {
        method: 'GET',
        suffix: `/sites/${SITE_ID}/opportunity-view/prerender/opportunity-id`,
        headers: { 'x-product': 'aso' },
      },
      params: { siteId: SITE_ID, opportunityId: 'opportunity-id' },
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: {
        AWS_ENV: 'dev', S3_SCRAPER_BUCKET: 'synthetic-scrapes', LLMO_HLX_API_KEY: 'synthetic-key',
      },
      s3: { s3Client: { send: sandbox.stub() }, s3Bucket: 'synthetic-config' },
      dataAccess: {
        Opportunity: { allBySiteId: sandbox.stub().resolves([]), findById: sandbox.stub() },
        Suggestion: { all: sandbox.stub().resolves([]) },
        GeoExperiment: { allBySiteId: sandbox.stub().resolves({ data: [] }) },
        services: { postgrestClient: { from: sandbox.stub() } },
      },
    };
    input = {
      siteEntity,
      site: { id: SITE_ID, baseURL: BASE_URL, organizationId: 'authorized-spacecat-org' },
      opportunity: { id: 'opportunity-id', type: 'prerender' },
      suggestions: [],
      query: {},
      now: new Date('2026-10-07T12:00:00Z'),
    };
    await provider();
  });

  afterEach(() => {
    sandbox.restore();
    nock.cleanAll();
    nock.enableNetConnect();
  });

  it('loads nothing for a raw type with no native extras', async () => {
    asType('generic-opportunity');
    siteEntity.getConfig = () => {
      throw new Error('Must not inspect config');
    };
    expect(await loadViewSources(context, input)).to.deep.equal({ values: {}, states: {} });
    expect(hasAccess.called).to.equal(false);
    expect(query.called).to.equal(false);
    expect(context.s3.s3Client.send.called).to.equal(false);
  });

  /* ---- Prerender overlay sources ---------------------------------------------------------- */

  it('returns healthy empty edge deployments without querying suggestions', async () => {
    asType('prerender', 'aso');
    llmo = {};
    const result = await loadViewSources(context, input);
    expect(result.states.edgeDeployedUrls, JSON.stringify(context.log.error.args))
      .to.equal(SOURCE_STATES.OK);
    expect(result.values.edgeDeployedUrls.size).to.equal(0);
    expect(context.dataAccess.Suggestion.all.called).to.equal(false);
  });

  it('matches native isElmo/non-prerender/raw-url aggregation and one IN query', async () => {
    asType('prerender', 'aso');
    llmo = {};
    context.dataAccess.Opportunity.allBySiteId.resolves([
      opportunity('h', 'headings'), opportunity('f', 'faq'), opportunity('p', 'prerender'),
      opportunity('n', 'toc', []), opportunity('foreign', 'toc', ['isElmo'], 'foreign-site'),
    ]);
    context.dataAccess.Suggestion.all.resolves([
      suggestion('h', { url: `${BASE_URL}/a`, edgeDeployed: true }),
      suggestion('f', { url: `${BASE_URL}/a`, edgeDeployed: true }),
      suggestion('h', { url: `${BASE_URL}/a`, edgeDeployed: true }),
      suggestion('p', { url: `${BASE_URL}/hidden`, edgeDeployed: true }),
      suggestion('n', { url: `${BASE_URL}/hidden`, edgeDeployed: true }),
      suggestion('f', { url: `${BASE_URL}/undeployed`, edgeDeployed: false }),
    ]);
    // The adapter joins the overlay to the visible rows and re-keys by the raw suggestion url.
    input.suggestions = [{ id: 'v-a', data: { url: 'https://example.com/a/' } }];
    const result = await loadViewSources(context, input);
    expect([...result.values.edgeDeployedUrls]).to.deep.equal([
      ['https://example.com/a/', { sources: ['headings', 'faq'] }],
    ]);
    const inFilter = sandbox.stub();
    context.dataAccess.Suggestion.all.firstCall.args[1].where({ opportunityId: 'column' }, { in: inFilter });
    expect(inFilter.firstCall.args).to.deep.equal(['column', ['h', 'f']]);
    expect(context.dataAccess.Suggestion.all.calledOnce).to.equal(true);
  });

  it('creates a fresh native ASO collection scope instead of trusting the null item getter', async () => {
    asType('prerender', 'aso');
    llmo = {};
    context.attributes.authInfo.hasFacsPermission = () => false;
    context.attributes.authInfo.getFacsGroups = () => ['123'];
    bindings.callsFake(async (_client, args) => (args.subjectType === 'group' ? [{
      composite_key_value_1: 'headings', granted_capabilities: ['aso/can_view'],
    }] : []));
    context.dataAccess.Opportunity.allBySiteId.resolves([
      opportunity('h', 'headings'), opportunity('f', 'faq'),
    ]);
    context.dataAccess.Suggestion.all.resolves([
      suggestion('h', { url: `${BASE_URL}/a`, edgeDeployed: true }),
      suggestion('f', { url: `${BASE_URL}/secret`, edgeDeployed: true }),
    ]);
    input.suggestions = [{ id: 'v-a', data: { url: `${BASE_URL}/a` } },
      { id: 'v-s', data: { url: `${BASE_URL}/secret` } }];
    const result = await loadViewSources(context, input);
    expect([...result.values.edgeDeployedUrls]).to.deep.equal([
      [`${BASE_URL}/a`, { sources: ['headings'] }],
    ]);
    expect(bindings.getCalls().map((call) => call.args[1].subjectType))
      .to.include.members(['org', 'user', 'group']);
    expect(context.attributes).to.have.keys(['authInfo']);
    expect(context.params.opportunityId).to.equal('opportunity-id');
    expect(context.dataAccess.Opportunity.findById.called).to.equal(false);
  });

  it('ignores an item/stale unrestricted marker and fails closed on collection resolver failure', async () => {
    asType('prerender', 'aso');
    llmo = {};
    context.attributes.facsComposite = { values: 'all' };
    context.attributes.authInfo.hasFacsPermission = () => false;
    bindings.rejects(new Error('private binding failure'));
    const result = await loadViewSources(context, input);
    expect(result.values.edgeDeployedUrls).to.equal(null);
    expect(result.states.edgeDeployedUrls).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(context.dataAccess.Opportunity.allBySiteId.called).to.equal(false);
    expect(context.attributes.facsComposite).to.deep.equal({ values: 'all' });
  });

  it('keeps JWT and disabled-feature native collection bypasses intact', async () => {
    asType('prerender', 'aso');
    llmo = {};
    await loadViewSources(context, input);
    expect(bindings.called).to.equal(false);
    context.attributes.authInfo.hasFacsPermission = () => false;
    flag.resolves(false);
    await loadViewSources(context, input);
    expect(bindings.called).to.equal(false);
    expect(context.dataAccess.Opportunity.allBySiteId.calledTwice).to.equal(true);
  });

  it('does not read tenant sources on native access or product-header denial', async () => {
    asType('prerender', 'aso');
    llmo = {};
    hasAccess.resolves(false);
    expect((await loadViewSources(context, input)).states.edgeDeployedUrls)
      .to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    hasAccess.resolves(true);
    context.pathInfo.headers['x-product'] = 'bogus';
    expect((await loadViewSources(context, input)).states.edgeDeployedUrls)
      .to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(context.dataAccess.Opportunity.allBySiteId.called).to.equal(false);
  });

  it('distinguishes malformed edges and transport errors from healthy empty', async () => {
    asType('prerender', 'aso');
    llmo = {};
    context.dataAccess.Opportunity.allBySiteId.resolves({});
    expect((await loadViewSources(context, input)).states.edgeDeployedUrls)
      .to.equal(SOURCE_STATES.UNAVAILABLE);
    context.dataAccess.Opportunity.allBySiteId.rejects(new Error('private database address'));
    const result = await loadViewSources(context, input);
    expect(result.states.edgeDeployedUrls).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.values.edgeDeployedUrls).to.equal(null);
  });

  it('reads own deployments with native folder/params/defaults and tolerant URL/date keys', async () => {
    asType('prerender', 'llmo');
    query.resolves({
      data: {
        data: [
          { URL: 'https://example.com/a/', 'Date Deployed': '2026-09-30' },
          { Url: `${BASE_URL}/b`, date_deployed: '2026-10-01' },
          { url: `${BASE_URL}/no-date` },
        ],
      },
    });
    input.suggestions = [{ id: 'v-a', data: { url: `${BASE_URL}/a` } },
      { id: 'v-b', data: { url: `${BASE_URL}/b` } }];
    const result = await loadViewSources(context, input);
    expect([...result.values.deployedPrerenderUrls]).to.deep.equal([
      [`${BASE_URL}/a`, '2026-09-30'], [`${BASE_URL}/b`, '2026-10-01'],
    ]);
    expect(query.firstCall.args[1]).to.deep.equal({ dataFolder: 'synthetic' });
    expect(query.firstCall.args[0].params).to.deep.equal({ siteId: SITE_ID, dataSource: 'deployed-prerender-opportunity-urls.json' });
    expect(query.firstCall.args[0].data).to.deep.equal({ limit: 10000000, offset: 0 });
    expect(hasAccess.getCalls().some((call) => call.args[2] === 'LLMO')).to.equal(true);
  });

  it('treats absent/empty own sheets and missing LLMO provisioning as healthy empty', async () => {
    asType('prerender', 'llmo');
    query.resolves({ noData: true });
    let result = await loadViewSources(context, input);
    expect(result.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.OK);
    expect(result.values.deployedPrerenderUrls.size).to.equal(0);
    llmo = {};
    query.resetHistory();
    result = await loadViewSources(context, input);
    expect(result.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.OK);
    expect(query.called).to.equal(false);
  });

  it('rejects malformed/incomplete sheets rather than inventing a healthy empty', async () => {
    asType('prerender', 'llmo');
    for (const payload of [{}, { data: [null] }, { total: 2, data: [{}] }]) {
      query.resolves({ data: payload });
      // eslint-disable-next-line no-await-in-loop
      expect((await loadViewSources(context, input)).states.deployedPrerenderUrls)
        .to.equal(SOURCE_STATES.UNAVAILABLE);
    }
  });

  it('uses real queryLlmoFiles/fetchLlmoSource with synthetic Nock responses only', async () => {
    asType('prerender', 'llmo');
    await provider(true);
    const upstream = nock('https://main--project-elmo-ui-data--adobe.aem.live')
      .get('/synthetic/deployed-prerender-opportunity-urls.json')
      .query({ limit: '10000000', offset: '0' })
      .matchHeader('Authorization', 'token synthetic-key')
      .reply(200, { data: [] });
    const result = await loadViewSources(context, input);
    expect(result.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.OK);
    expect(upstream.isDone()).to.equal(true);
  });

  it('reads scrape status only from the native bucket and authorized site key', async () => {
    asType('prerender', 'aso');
    llmo = {};
    const status = { pages: [{ url: `${BASE_URL}/a`, needsPrerender: false, scrapingStatus: 'success' }], scrapingErrorRate: 0 };
    context.s3.s3Client.send.resolves({
      Body: { transformToString: async () => JSON.stringify(status) },
      ETag: 'synthetic-etag',
    });
    const result = await loadViewSources(context, input);
    expect(context.s3.s3Client.send.firstCall.args[0].input).to.deep.equal({
      Bucket: 'synthetic-scrapes', Key: `prerender/scrapes/${SITE_ID}/status.json`,
    });
    expect(result.values.prerenderStatus).to.deep.equal(status);
    expect(result.states.prerenderStatus).to.equal(SOURCE_STATES.OK);
  });

  it('distinguishes a healthy missing scrape object from invalid JSON and missing body', async () => {
    asType('prerender', 'aso');
    llmo = {};
    context.s3.s3Client.send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));
    let result = await loadViewSources(context, input);
    expect(result.values.prerenderStatus).to.equal(null);
    expect(result.states.prerenderStatus).to.equal(SOURCE_STATES.OK);
    context.s3.s3Client.send.resolves({ Body: { transformToString: async () => '{' } });
    result = await loadViewSources(context, input);
    expect(result.states.prerenderStatus).to.equal(SOURCE_STATES.UNAVAILABLE);
    context.s3.s3Client.send.resolves({});
    expect((await loadViewSources(context, input)).states.prerenderStatus)
      .to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  it('keeps unrelated source values healthy when one source times out', async () => {
    asType('prerender', 'llmo');
    context.s3.s3Client.send.rejects(Object.assign(new Error('private timeout'), { name: 'TimeoutError' }));
    const result = await loadViewSources(context, input);
    expect(result.states.prerenderStatus).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.OK);
    expect(result.values.prerenderStatus).to.equal(null);
    expect(result.values.deployedPrerenderUrls.size).to.equal(0);
  });

  /* ---- Commerce configuration source ------------------------------------------------------ */

  it('returns copied authorized commerce configuration and validates source-bound storeView', async () => {
    asType('commerce-product-page-enrichment');
    commerce = {
      [`${BASE_URL}/fr`]: {
        environmentId: 'env', websiteCode: 'web', storeCode: 'store', storeViewCode: 'fr',
      },
    };
    input.query = { storeView: `${BASE_URL}/fr` };
    const result = await loadViewSources(context, input);
    expect(result.values.commerceConfig).to.deep.equal(commerce);
    expect(result.values.commerceConfig).not.to.equal(commerce);
    input.query.storeView = 'https://foreign.example/fr';
    try {
      await loadViewSources(context, input);
      expect.fail('Expected invalid storeView');
    } catch (error) {
      expect(error.status).to.equal(400);
      expect(error.parameter).to.equal('storeView');
    }
  });

  it('does not silently unfilter commerce when its config getter fails', async () => {
    asType('commerce-product-catalog-enrichment');
    siteEntity.getConfig = () => {
      throw new Error('config unavailable');
    };
    const result = await loadViewSources(context, input);
    expect(result.values.commerceConfig).to.equal(null);
    expect(result.states.commerceConfig).to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  /* ---- Summarization citations source ----------------------------------------------------- */

  function citationsFixture() {
    query.callsFake(async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return {
          data: {
            data: [
              { path: '/synthetic/brand-presence/brandpresence-all-w39-2026.json' },
              { path: '/synthetic/brand-presence/brandpresence-all-w40-2026.json' },
              { path: '/synthetic/brand-presence/brandpresence-chatgpt-w40-2026.json' },
              { path: '/synthetic/brand-presence/brandpresence-all-w41-2026.json' },
              { path: '/synthetic/agentic-traffic/agentictraffic-w40-2026.json' },
            ],
          },
        };
      }
      return {
        data: {
          ':type': 'multi-sheet',
          all: {
            data: [
              {
                Sources: 'https://example.com/a?x=1;https://example.com/a?x=2', Category: 'Travel', Region: 'US', 'Citations Count': 900,
              },
              { Sources: 'https://example.com/a;https://publisher.example/a', Category: 'Other', Region: 'CA' },
              { Sources: 'https://help.example.com/b', Category: 'Travel', Region: 'US' },
            ],
          },
          brand_vs_competitors: { data: [] },
        },
      };
    });
  }

  it('reads the last four completed weeks/openai and faithfully counts owned unique Sources', async () => {
    asType('summarization', 'llmo');
    citationsFixture();
    const result = await loadViewSources(context, input);
    expect([...result.values.citationsSheet]).to.deep.equal([
      [`${BASE_URL}/a`, 4], ['https://help.example.com/b', 2],
    ]);
    // A builder must NOT normalize the suggestion side: the raw URL misses this map.
    expect(result.values.citationsSheet.get('https://example.com/a') ?? 0).to.equal(0);
    expect(query.callCount).to.equal(3);
    expect(readConfig.called).to.equal(false);
    expect(query.secondCall.args[0].data.sheets).to.equal('all,brand_vs_competitors');
  });

  /*
   * Ownership decides which citation rows survive, and it is decided by comparing hosts. Both
   * sides now go through one `bareHost`, replacing a `startsWith('http')` test that sent an
   * uppercase scheme down the bare-domain path and resolved it to the hostname `http`.
   *
   * That defect is NOT reachable from here, which is worth recording rather than papering over
   * with a test that cannot fail: `normalizeSourceUrl` already case-folds the row URL before the
   * ownership check ever sees it, so the loader produces the same answer either way. The fix is
   * local correctness plus one spelling of the comparison, and it is pinned where it is reachable,
   * on `bareHost` in utils.test.js. What IS worth pinning here is the safety direction of the
   * guard: an unusable base URL must own nothing, never everything.
   */
  it('stays healthy and owns nothing when the base URL cannot be parsed', async () => {
    // Behaviour, not a pin on the `!hostname || !siteHost` guard: the guard is NOT reachable from
    // here. Tried twice -- an unparseable row source, then a path-only one -- and deleting the
    // guard changed nothing either time, because a row whose host does not resolve is dropped
    // before ownership is consulted. So the guard is defensive depth, and what this asserts is the
    // part that matters to a caller: an unusable base URL yields a healthy empty map rather than a
    // failed source or a map that owns everything.
    asType('summarization', 'llmo');
    citationsFixture();
    input.site = { ...input.site, baseURL: 'not a url' };
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
    expect([...result.values.citationsSheet]).to.deep.equal([]);
  });

  it('derives citation filter facets from the scoped index and sheet values with exact counts', async () => {
    asType('summarization', 'llmo');
    citationsFixture();
    const result = await loadViewSources(context, input);
    const options = result.values.citationsOptions;
    expect(result.states.citationsOptions).to.equal(SOURCE_STATES.OK);
    expect(options.category).to.deep.equal([
      { value: 'Other', count: 2 }, { value: 'Travel', count: 4 },
    ]);
    expect(options.region).to.deep.equal([
      { value: 'CA', count: 2 }, { value: 'US', count: 4 },
    ]);
    expect(options.channel).to.deep.equal([{ value: 'owned' }]);
    // Platforms come from the scoped index (no static catalog), sorted, values only.
    expect(options.platform).to.deep.include({ value: 'openai' });
    expect(options.platform.every((facet) => typeof facet.value === 'string'
      && !('count' in facet))).to.equal(true);
  });

  it('inherits citation source availability for the facet options on failure', async () => {
    asType('summarization', 'llmo');
    query.callsFake(async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return { data: { data: [{ path: '/synthetic/brand-presence/brandpresence-all-w40-2026.json' }] } };
      }
      throw new Error('private weekly failure');
    });
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.values.citationsOptions).to.equal(null);
    expect(result.states.citationsOptions).to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  it('validates category/region against authorized config and filters after URL/week aggregation', async () => {
    asType('summarization', 'llmo');
    citationsFixture();
    readConfig.resolves({ config: { categories: { synthetic: { name: 'Travel', region: ['US', 'CA'] } } }, version: 'config-1' });
    input.query = { category: 'travel', region: 'us', channel: 'owned' };
    const result = await loadViewSources(context, input);
    expect(result.values.citationsSheet.get(`${BASE_URL}/a`)).to.equal(4);
    expect(readConfig.firstCall.args).to.deep.equal([SITE_ID, context.s3.s3Client, { s3Bucket: 'synthetic-config' }]);
    input.query = { category: 'foreign-category' };
    query.resetHistory();
    try {
      await loadViewSources(context, input);
      expect.fail('Expected invalid category');
    } catch (error) {
      expect(error.status).to.equal(400);
      expect(error.parameter).to.equal('category');
    }
    expect(query.called).to.equal(false);
  });

  it('does not confuse citation healthy absence with a failed weekly read', async () => {
    asType('summarization', 'llmo');
    query.resolves({ noData: true });
    let result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
    expect(result.values.citationsSheet.size).to.equal(0);
    query.resetHistory();
    query.callsFake(async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return { data: { data: [{ path: '/synthetic/brand-presence/brandpresence-all-w40-2026.json' }] } };
      }
      throw new Error('private weekly failure');
    });
    result = await loadViewSources(context, input);
    expect(result.values.citationsSheet).to.equal(null);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  it('rejects query-index source paths outside the authorized folder before fetching them', async () => {
    asType('summarization', 'llmo');
    query.resolves({ data: { data: [{ path: '/foreign/brand-presence/brandpresence-all-w40-2026.json' }] } });
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(query.calledOnce).to.equal(true);
  });

  it('prefers daily files over a weekly aggregate and filters only after merging the week', async () => {
    asType('summarization', 'llmo');
    input.query = { category: 'Travel' };
    readConfig.resolves({ config: { categories: { synthetic: { name: 'Travel', region: 'US' } } } });
    query.callsFake(async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return {
          data: {
            data: [
              { path: '/synthetic/brand-presence/brandpresence-all-w40-2026.json' },
              { path: '/synthetic/brand-presence/w40/brandpresence-all-w40-2026-011026.json' },
              { path: '/synthetic/brand-presence/w40/brandpresence-all-w40-2026-021026.json' },
            ],
          },
        };
      }
      const category = scope.params.dataSource.includes('011026') ? 'Travel' : 'Other';
      return { data: { all: { data: [{ Sources: `${BASE_URL}/a`, Category: category, Region: 'US' }] } } };
    });
    const result = await loadViewSources(context, input);
    expect(result.values.citationsSheet.get(`${BASE_URL}/a`)).to.equal(2);
    expect(query.callCount).to.equal(3);
    expect(query.secondCall.args[0].params.week).to.equal('w40');
  });

  /* ---- Summarization GA experiments source ------------------------------------------------ */

  function summarizationExperiments() {
    asType('summarization', 'llmo');
    input.suggestions = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, status: 'NEW', data: {} }));
  }

  function experiment(status, ids, opportunityId = input.opportunity.id, phase = 'initiated') {
    return {
      getSiteId: () => SITE_ID,
      getOpportunityId: () => opportunityId,
      getStatus: () => status,
      getPhase: () => phase,
      getSuggestionIds: () => ids,
    };
  }

  it('skips the experiment model with a healthy known value when the GA flag is false', async () => {
    summarizationExperiments();
    gaFlag.resolves(false);
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(result.values.geoExperiments).to.deep.equal({
      isGAExperience: false,
      inProgressSuggestionIds: [],
      completedSuggestionIds: [],
      failedOrCancelledSuggestionIds: [],
    });
    expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
    expect(gaFlag.firstCall.args).to.deep.equal(['FT_LLMO-7079', {
      kind: 'multi',
      environment: { key: 'dev', name: 'dev' },
      organization: {
        key: 'authorized-spacecat-org',
        name: 'authorized-spacecat-org',
        identityProviderId: 'tenant@AdobeOrg',
      },
      site: { key: SITE_ID, name: BASE_URL, baseUrl: BASE_URL },
    }, null]);
  });

  it('reports unavailable flag evaluation honestly rather than permanently defaulting GA false', async () => {
    summarizationExperiments();
    for (const unavailable of [null, undefined, 'true']) {
      gaFlag.resolves(unavailable);
      // eslint-disable-next-line no-await-in-loop
      const result = await loadViewSources(context, input);
      expect(result.values.geoExperiments).to.equal(null);
      expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
    }
    gaFlag.rejects(new Error('private feature failure'));
    expect((await loadViewSources(context, input)).states.geoExperiments)
      .to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  it('treats missing flag context as unavailable, not a source authorization denial', async () => {
    summarizationExperiments();
    const mutations = [
      () => { context.attributes.authInfo.getTenantIds = () => []; },
      () => { context.attributes.authInfo.getTenantIds = () => ['first', 'second']; },
      () => { input.site.organizationId = null; },
      () => { context.env.AWS_ENV = 'unknown'; },
    ];
    for (const mutate of mutations) {
      context.attributes.authInfo.getTenantIds = () => ['tenant@AdobeOrg'];
      input.site.organizationId = 'authorized-spacecat-org';
      context.env.AWS_ENV = 'dev';
      mutate();
      // eslint-disable-next-line no-await-in-loop
      const result = await loadViewSources(context, input);
      expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(result.values.geoExperiments).to.equal(null);
    }
    expect(gaFlag.called).to.equal(false);
    expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
  });

  it('returns a healthy empty GA source when the authorized experiment collection is empty', async () => {
    summarizationExperiments();
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(result.values.geoExperiments).to.deep.equal({
      isGAExperience: true,
      inProgressSuggestionIds: [],
      completedSuggestionIds: [],
      failedOrCancelledSuggestionIds: [],
    });
    expect(context.dataAccess.GeoExperiment.allBySiteId.firstCall.args).to.deep.equal([SITE_ID]);
  });

  it('projects visible suggestion IDs for all nonterminal and exact terminal experiment states', async () => {
    summarizationExperiments();
    context.dataAccess.GeoExperiment.allBySiteId.resolves({
      data: [
        experiment('GENERATING_BASELINE', ['a', 'a', 'not-in-feed']),
        experiment('DEPLOYED', ['b']),
        experiment('COMPLETED', ['c']),
        experiment('FAILED', ['d']),
        experiment('CANCELLED', ['e']),
        experiment('IN_PROGRESS', ['foreign-id'], 'other-opportunity'),
      ],
    });
    const result = await loadViewSources(context, input);
    expect(result.values.geoExperiments).to.deep.equal({
      isGAExperience: true,
      inProgressSuggestionIds: ['a', 'b'],
      completedSuggestionIds: ['c'],
      failedOrCancelledSuggestionIds: ['d', 'e'],
    });
  });

  it('gives current in-progress experiments precedence over stale terminal records', async () => {
    summarizationExperiments();
    context.dataAccess.GeoExperiment.allBySiteId.resolves({
      data: [
        experiment('COMPLETED', ['a', 'b']),
        experiment('FAILED', ['a', 'c']),
        experiment('CANCELLED', ['a', 'd']),
        experiment('IN_PROGRESS', ['a']),
      ],
    });
    const result = await loadViewSources(context, input);
    expect(result.values.geoExperiments).to.deep.equal({
      isGAExperience: true,
      inProgressSuggestionIds: ['a'],
      completedSuggestionIds: ['b'],
      failedOrCancelledSuggestionIds: ['c', 'd'],
    });
  });

  it('filters foreign and off-feed experiments before reading their state getters', async () => {
    summarizationExperiments();
    const privateGetter = sandbox.stub().throws(new Error('Must not read private experiment state'));
    const foreign = experiment('IN_PROGRESS', ['a'], 'foreign-opportunity');
    foreign.getStatus = privateGetter;
    foreign.getPhase = privateGetter;
    foreign.getSuggestionIds = privateGetter;
    const hidden = experiment('COMPLETED', ['not-in-feed']);
    hidden.getStatus = privateGetter;
    hidden.getPhase = privateGetter;
    context.dataAccess.GeoExperiment.allBySiteId.resolves({ data: [foreign, hidden] });
    const result = await loadViewSources(context, input);
    expect(result.values.geoExperiments.inProgressSuggestionIds).to.deep.equal([]);
    expect(privateGetter.called).to.equal(false);
  });

  it('uses fresh native geo-experiment authorization with the caller group bindings', async () => {
    summarizationExperiments();
    // Short-circuit citations (unprovisioned LLMO) so only the geo source authorizes, under the
    // ASO composite that scopes capabilities by (site x opportunity-type).
    llmo = {};
    context.pathInfo.headers['x-product'] = 'aso';
    context.attributes.authInfo.hasFacsPermission = () => false;
    context.attributes.authInfo.getFacsGroups = () => ['123'];
    bindings.callsFake(async (_client, args) => (args.subjectType === 'group' ? [{
      composite_key_value_1: 'summarization', granted_capabilities: ['aso/can_view'],
    }] : []));
    context.dataAccess.GeoExperiment.allBySiteId.resolves({ data: [experiment('IN_PROGRESS', ['a'])] });
    const result = await loadViewSources(context, input);
    expect(result.values.geoExperiments.inProgressSuggestionIds).to.deep.equal(['a']);
    expect(bindings.getCalls().map((call) => call.args[1].subjectType))
      .to.deep.equal(['org', 'user', 'group']);
    expect(context.attributes).to.have.keys(['authInfo']);
  });

  it('performs zero experiment reads on source access or native FACS denial', async () => {
    summarizationExperiments();
    hasAccess.resolves(false);
    expect((await loadViewSources(context, input)).states.geoExperiments)
      .to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    hasAccess.resolves(true);
    context.attributes.authInfo.hasFacsPermission = () => false;
    expect((await loadViewSources(context, input)).states.geoExperiments)
      .to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
  });

  it('reports experiment fetch/parse failure without zeroing unrelated healthy sources', async () => {
    summarizationExperiments();
    context.dataAccess.GeoExperiment.allBySiteId.rejects(new Error('private experiment database failure'));
    let result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.values.geoExperiments).to.equal(null);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
    context.dataAccess.GeoExperiment.allBySiteId.resolves({ data: null });
    result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  /* ---- S2S capability enforcement --------------------------------------------------------- */

  it('requires the native source S2S capability rather than the outer detail capability', async () => {
    context.attributes.authInfo.isS2SConsumer = () => true;
    hasS2SCapability.resolves({ allowed: false, reason: 'missing-capability' });
    asType('prerender', 'llmo');
    const prerender = await loadViewSources(context, input);
    expect(prerender.states.edgeDeployedUrls).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(prerender.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(prerender.states.prerenderStatus).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    summarizationExperiments();
    expect((await loadViewSources(context, input)).states.geoExperiments)
      .to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(hasS2SCapability.args.map(([capability]) => capability))
      .to.include.members(['suggestion:read', 'site:read']);
    expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
    expect(context.dataAccess.Opportunity.allBySiteId.called).to.equal(false);
    expect(query.called).to.equal(false);
    expect(context.s3.s3Client.send.called).to.equal(false);
  });

  it('allows an authorized S2S geo source only after the fresh native capability check', async () => {
    summarizationExperiments();
    context.attributes.authInfo.isS2SConsumer = () => true;
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(hasS2SCapability.getCalls().some((call) => call.args[0] === 'site:read')).to.equal(true);
    expect(context.dataAccess.GeoExperiment.allBySiteId.calledOnce).to.equal(true);
  });

  /*
   * Classified by TYPE, not by message. `validateEntitlement` throws `EntitlementDenialError` for
   * all three of its non-tier denials, and the tier one ("Entitlement tier is not set for ...")
   * matched neither of the two messages this used to look for, so an org with no tier read a
   * degraded 200 instead of a 403. Every denial the entitlement check can report is covered here.
   */
  [
    ['an unauthorized tier', () => new UnauthorizedProductError('[Error] Unauthorized request')],
    ['a missing entitlement', () => new EntitlementDenialError('Missing entitlement for organization')],
    ['a missing enrollment', () => new EntitlementDenialError('Missing enrollment for site')],
    ['an unset entitlement tier', () => new EntitlementDenialError('[Error] Entitlement tier is not set for llmo')],
  ].forEach(([name, make]) => {
    it(`classifies ${name} as not-authorized, not transport unavailable`, async () => {
      asType('prerender', 'llmo');
      hasAccess.rejects(make());
      const result = await loadViewSources(context, input);
      expect(result.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(query.called).to.equal(false);
    });
  });

  /*
   * The service's own credentials failing is an outage, not an answer about the caller. Reporting
   * an upstream 401/403, an S3 AccessDenied or a Postgres 42501 from a service-credential read as
   * a denial made a revoked key or an IAM regression 403 the whole view, which is both the wrong
   * status and invisible to error alerting. The caller-denial paths tag `sourceState` themselves.
   */
  [
    ['an upstream 401', { status: 401 }],
    ['an upstream 403', { upstreamStatus: 403 }],
    ['an S3 AccessDenied', { name: 'AccessDenied' }],
    ['a service-credential 42501', { code: '42501' }],
  ].forEach(([name, shape]) => {
    it(`classifies ${name} on a service-credential read as unavailable, not a denial`, async () => {
      asType('prerender', 'llmo');
      hasAccess.resolves(true);
      context.dataAccess.Opportunity.allBySiteId
        .rejects(Object.assign(new Error('private upstream failure'), shape));
      const result = await loadViewSources(context, input);
      expect(result.states.edgeDeployedUrls).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(context.log.warn.calledWithMatch('[opportunity-view] source degraded')).to.equal(true);
    });
  });

  it('does not read a denial out of an untyped error that merely says entitlement', async () => {
    asType('prerender', 'llmo');
    // An outage. Matching this message would 403 a caller for an infrastructure failure, which is
    // the mirror image of the bug above, so the classification stays on the type.
    hasAccess.rejects(new Error('Missing entitlement lookup failed: connection reset'));
    const result = await loadViewSources(context, input);
    expect(result.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  /*
   * A site that has never been configured is a healthy "nothing configured", not a view-breaking
   * failure. Both config readers guard for it; neither guard was exercised.
   */
  it('reads a site with no config at all as a healthy empty commerce config', async () => {
    asType('commerce-product-page-enrichment', 'llmo');
    siteEntity.getConfig = () => undefined;
    const result = await loadViewSources(context, input);
    expect(result.states.commerceConfig).to.equal(SOURCE_STATES.OK);
    expect(result.values.commerceConfig).to.deep.equal({});
  });

  it('reads a site with no config at all as a healthy empty citations source', async () => {
    asType('summarization', 'llmo');
    siteEntity.getConfig = () => undefined;
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
    expect(result.values.citationsSheet).to.be.instanceOf(Map);
    expect(result.values.citationsSheet.size).to.equal(0);
  });

  /*
   * The experiment source resolves a per-organization feature flag, and it used to read the org id
   * off the plain `site` object the handler composes. The handler did not put one there, so the
   * flag context could never be built and EVERY summarization view reported
   * `experiments-unavailable` with memberships unevaluable. Neither layer's tests saw it: these
   * set `organizationId` on `site` by hand, and the controller suites stub the loader.
   *
   * So the source reads the id from the site ENTITY it already receives, and the first case here
   * is the production shape: a `site` with no org id at all.
   */
  it('resolves the experiment flag from the site entity, not from the handler-composed site', async () => {
    asType('summarization', 'llmo');
    delete input.site.organizationId;
    siteEntity.getOrganizationId = () => '77777777-7777-4777-a777-777777777777';
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments, JSON.stringify(result.states)).to.equal(SOURCE_STATES.OK);
    expect(gaFlag.calledOnce).to.equal(true);
    const [, ldContext] = gaFlag.firstCall.args;
    expect(ldContext.organization.key).to.equal('77777777-7777-4777-a777-777777777777');
  });

  it('reports the experiment source unavailable when no organization id exists anywhere', async () => {
    asType('summarization', 'llmo');
    delete input.site.organizationId;
    siteEntity.getOrganizationId = () => undefined;
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(gaFlag.called).to.equal(false);
  });

  /* ---- The suggestion feed's own authorization ------------------------------------------- */

  /*
   * The controller suites all mock this function, and the route-binding test only proves the
   * suggestions route maps to SOME capability. Neither would notice if this stopped resolving
   * `suggestion:read` in particular, which is the whole point of the check: a consumer holding
   * `opportunity:read` alone must not read rows through the view. So this drives the real
   * function and asserts the capability by name.
   */
  describe('assertSuggestionFeedScope', () => {
    const ids = { siteId: SITE_ID, opportunityId: 'opportunity-id' };

    beforeEach(() => {
      context.attributes.authInfo.isS2SConsumer = () => true;
    });

    it('resolves exactly suggestion:read for an S2S consumer', async () => {
      await assertSuggestionFeedScope(context, ids);
      const asked = hasS2SCapability.getCalls().map((call) => call.args[0]);
      expect(asked).to.deep.equal(['suggestion:read']);
    });

    it('denies the feed when suggestion:read is denied', async () => {
      hasS2SCapability.withArgs('suggestion:read').resolves({ allowed: false });
      await expect(assertSuggestionFeedScope(context, ids)).to.be.rejected.then((error) => {
        expect(error.sourceState).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      });
    });

    it('asks for no S2S capability when the caller is not an S2S consumer', async () => {
      context.attributes.authInfo.isS2SConsumer = () => false;
      await assertSuggestionFeedScope(context, ids);
      expect(hasS2SCapability.called).to.equal(false);
    });
  });

  it('keeps a signed URL out of the degraded-source log and names the ids', async () => {
    asType('prerender', 'llmo');
    context.dataAccess.Opportunity.allBySiteId.rejects(Object.assign(
      new Error('GET https://bucket.s3.amazonaws.com/o.json?X-Amz-Signature=deadbeef failed'),
      { name: 'TimeoutError' },
    ));
    await loadViewSources(context, input);
    const [line, detail] = context.log.warn.getCalls()
      .map((call) => call.args).find(([message]) => String(message).includes('source degraded'));
    expect(line).to.contain('source=edgeDeployedUrls');
    expect(line).to.contain('state=unavailable');
    expect(detail.siteId).to.equal(SITE_ID);
    expect(detail.opportunityId).to.equal(input.opportunity.id);
    expect(detail.name).to.equal('TimeoutError');
    expect(detail.message).to.not.contain('X-Amz-Signature');
    expect(detail.message).to.contain('?<redacted>');
  });

  it('preserves exact URL normalizations including fragments, paths and content queries', () => {
    expect(normalizeSourceUrl('https://example.com/a/?x=1#part')).to.equal(`${BASE_URL}/a/#part`);
    expect(normalizeSourceUrl('/a/?x=1')).to.equal('/a');
    expect(normalizeSourceUrl('/')).to.equal('/');
    expect(normalizeSourceUrl('https://www.youtube.com/watch?v=one')).to.equal('https://www.youtube.com/watch?v=one');
    expect(normalizeSourceUrl('https://help.example.com/a/')).to.equal('https://help.example.com/a');
  });

  /* ---- Agentic hits source ---------------------------------------------------------------- */

  function agentic(rpc) {
    // The hits-by-URLs route is governed under LLMO; the source re-authorizes before the query.
    context.pathInfo.headers['x-product'] = 'llmo';
    return { client: { rpc }, rotation: { shouldRotate: () => false } };
  }

  it('returns a healthy empty map for no collected URLs without calling the native RPC', async () => {
    const rpc = sandbox.stub();
    input.agentic = agentic(rpc);
    const result = await loadAgenticHits(context, input, []);
    expect(result.state).to.equal(SOURCE_STATES.OK);
    expect(result.value.size).to.equal(0);
    expect(rpc.called).to.equal(false);
  });

  it('reports an unavailable postgrest client as unavailable with a null value, never a zero map', async () => {
    input.agentic = { client: null, rotation: { shouldRotate: () => false } };
    const result = await loadAgenticHits(context, input, [`${BASE_URL}/a`]);
    expect(result.value).to.equal(null);
    expect(result.state).to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  it('re-authorizes the native hits-by-URLs route and does not query when site access is denied', async () => {
    const rpc = sandbox.stub();
    input.agentic = agentic(rpc);
    hasAccess.resolves(false);
    const result = await loadAgenticHits(context, input, [`${BASE_URL}/a`]);
    expect(result.value).to.equal(null);
    expect(result.state).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(rpc.called).to.equal(false);
  });

  it('batches the native RPC over the four-week window and keys hits by path and legacy path', async () => {
    const rpc = sandbox.stub().resolves({ data: [{ url_path: '/a', total_hits: '5' }, { url_path: '/b/', total_hits: 3 }] });
    input.agentic = agentic(rpc);
    const result = await loadAgenticHits(context, input, [`${BASE_URL}/b/`, `${BASE_URL}/a`, `${BASE_URL}/a`]);
    expect(result.state).to.equal(SOURCE_STATES.OK);
    expect(result.value.get('/a')).to.equal(5);
    expect(result.value.get('/b')).to.equal(3);
    expect(rpc.calledOnce).to.equal(true);
    const [fn, args] = rpc.firstCall.args;
    expect(fn).to.equal('rpc_agentic_hits_for_urls');
    expect(args.p_site_id).to.equal(SITE_ID);
    expect(args.p_start_date).to.equal('2026-09-07');
    expect(args.p_end_date).to.equal('2026-10-04');
    // Deduplicated, sorted hostpath pairs of the primary host.
    expect(args.p_urls).to.deep.equal([
      { host: 'www.example.com', url_path: '/a' },
      { host: 'www.example.com', url_path: '/b/' },
    ]);
  });

  it('returns a healthy empty map when the RPC succeeds with no matching rows', async () => {
    const rpc = sandbox.stub().resolves({ data: [] });
    input.agentic = agentic(rpc);
    const result = await loadAgenticHits(context, input, [`${BASE_URL}/a`]);
    expect(result.state).to.equal(SOURCE_STATES.OK);
    expect(result.value.size).to.equal(0);
  });

  it('treats malformed RPC rows and payloads as unavailable with a null value', async () => {
    const malformed = sandbox.stub().resolves({ data: [{ url_path: '/a', total_hits: -2 }] });
    input.agentic = agentic(malformed);
    expect((await loadAgenticHits(context, input, [`${BASE_URL}/a`])).value).to.equal(null);
    const notArray = sandbox.stub().resolves({ data: { nope: true } });
    input.agentic = agentic(notArray);
    const result = await loadAgenticHits(context, input, [`${BASE_URL}/a`]);
    expect(result.value).to.equal(null);
    expect(result.state).to.equal(SOURCE_STATES.UNAVAILABLE);
  });

  it('classifies an RLS/JWT RPC error as not-authorized and a thrown transport error as unavailable', async () => {
    for (const code of ['42501', 'PGRST301']) {
      const denied = sandbox.stub().resolves({ error: { code }, status: 403 });
      input.agentic = agentic(denied);
      // eslint-disable-next-line no-await-in-loop
      const result = await loadAgenticHits(context, input, [`${BASE_URL}/a`]);
      expect(result.value).to.equal(null);
      expect(result.state).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    }
    const threw = sandbox.stub().rejects(new Error('private transport failure'));
    input.agentic = agentic(threw);
    const result = await loadAgenticHits(context, input, [`${BASE_URL}/a`]);
    expect(result.value).to.equal(null);
    expect(result.state).to.equal(SOURCE_STATES.UNAVAILABLE);
  });
});
