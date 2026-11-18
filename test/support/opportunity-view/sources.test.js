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
import sinon from 'sinon';
import esmock from 'esmock';
import nock from 'nock';
import { queryLlmoFiles } from '../../../src/controllers/llmo/llmo-query-handler.js';
import { SOURCE_STATES } from '../../../src/support/opportunity-view/sources.js';
import { buildPageSuggestionsView } from '../../../src/support/opportunity-view/page-suggestions.js';
import {
  HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS,
  isHlxSheetDataBlocked,
} from '../../../src/support/hlx-pg-migration.js';
import { bareHost, normalizeSourceUrl } from '../../../src/support/opportunity-view/utils.js';
import { UnauthorizedProductError } from '../../../src/support/errors.js';
import { EntitlementDenialError } from '../../../src/support/entitlement-denial-error.js';

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const BASE_URL = 'https://www.example.com';
const MODULE = '../../../src/support/opportunity-view/sources.js';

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

/* -------------------------------------------------------------------------------------------- */
/* Seeded citations fixture for the golden-output characterization test.                       */
/* -------------------------------------------------------------------------------------------- */

const GOLDEN_SEED = 20261007;
// Monday of ISO week 1 of 2026; with `now` = 2026-10-07 the window is weeks 37-40.
const GOLDEN_WEEK_ONE = Date.UTC(2025, 11, 29);
const GOLDEN_WEEKS = [37, 38, 39, 40];
const GOLDEN_OWNED_URLS = [
  'https://www.example.com/a',
  'https://www.example.com/a/',
  'https://www.example.com/a?utm_source=x',
  'https://example.com/b',
  'https://help.example.com/c?x=1',
  'https://blog.example.com/d#section',
  'https://EXAMPLE.com/E',
  'https://www.example.com/f?b=2&a=1',
  'https://shop.example.com/g/',
  'https://example.com/',
];
// A long tail of rarely repeated pages, so category and region filters have URLs to separate.
const GOLDEN_TAIL_URLS = Array.from({ length: 120 }, (_, i) => (
  `https://${i % 7 === 0 ? 'help' : 'www'}.example.com/p/${i}${i % 11 === 0 ? '/' : ''}`
));
const GOLDEN_FOREIGN_URLS = [
  'https://publisher.example/a',
  'https://www.other.org/x',
  'https://news.test/story?id=7',
  'https://example.org/lookalike',
];
const GOLDEN_MALFORMED_URLS = [
  'not a url', '/relative/path', 'ftp://example.com/z', 'http://', 'mailto:a@example.com',
];
const GOLDEN_CATEGORIES = ['Travel', 'Finance', 'Health'];
const GOLDEN_REGIONS = ['US', 'CA', 'DE', 'US,CA', 'CA, DE'];
const GOLDEN_SCENARIOS = [
  { name: 'unfiltered', query: {} },
  { name: 'category', query: { category: 'travel' } },
  { name: 'region', query: { region: 'CA' } },
  { name: 'category-and-region', query: { category: 'Finance', region: 'DE' } },
  { name: 'channel-owned', query: { channel: 'owned' } },
  { name: 'channel-not-owned', query: { channel: 'social' } },
  { name: 'category-region-owned', query: { category: 'Health', region: 'US', channel: 'Owned' } },
];

/** mulberry32: a tiny deterministic PRNG, so the fixture is identical on every run and machine. */
function seededRandom(seed) {
  let state = seed;
  /* eslint-disable no-bitwise */
  return () => {
    state = (state + 0x6D2B79F5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /* eslint-enable no-bitwise */
}

/**
 * Four weeks of seven daily brand-presence files of about 40 rows each, plus the index that lists
 * them (shuffled, with weekly aggregates, another platform, an out-of-window week and an unrelated
 * data plane beside them). Rows cover the shapes the citations source has to survive: empty,
 * non-string and multi-URL `Sources`, `Topic` against `Category`, comma-separated `Region`,
 * duplicate URLs across rows and files, unowned and malformed hosts, and one `noData` day.
 */
function goldenCitationFiles() {
  const random = seededRandom(GOLDEN_SEED);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const pickUrl = () => {
    const roll = random();
    if (roll < 0.2) {
      return pick(GOLDEN_OWNED_URLS);
    }
    if (roll < 0.65) {
      return pick(GOLDEN_TAIL_URLS);
    }
    return roll < 0.9 ? pick(GOLDEN_FOREIGN_URLS) : pick(GOLDEN_MALFORMED_URLS);
  };
  const sources = () => {
    const roll = random();
    if (roll < 0.1) {
      return ['Sources', ''];
    }
    if (roll < 0.2) {
      return ['Sources', pick([null, 42, ['https://www.example.com/a'], {}])];
    }
    if (roll < 0.45) {
      return ['Sources', pickUrl()];
    }
    const urls = Array.from({ length: 2 + Math.floor(random() * 3) }, pickUrl);
    if (roll < 0.7) {
      return ['Sources', urls.join(';')];
    }
    if (roll < 0.85) {
      return ['Sources', urls.join(random() < 0.5 ? '\n' : '\r\n')];
    }
    // The lowercase key is read too, but only when `Sources` is absent.
    return ['sources', urls.join(' ; ')];
  };
  const row = () => {
    const [key, value] = sources();
    const result = { [key]: value };
    const roll = random();
    if (roll < 0.45) {
      result.Topic = pick(GOLDEN_CATEGORIES);
    } else if (roll < 0.85) {
      result.Category = pick(GOLDEN_CATEGORIES);
    } else if (roll < 0.9) {
      result.Topic = pick(GOLDEN_CATEGORIES);
      result.Category = pick(GOLDEN_CATEGORIES);
    }
    if (random() < 0.9) {
      result.Region = pick(GOLDEN_REGIONS);
    }
    result.Prompt = `prompt ${Math.floor(random() * 1000)}`;
    return result;
  };

  const sheets = new Map();
  const indexPaths = [];
  GOLDEN_WEEKS.forEach((week) => {
    for (let day = 0; day < 7; day += 1) {
      const date = new Date(GOLDEN_WEEK_ONE + ((week - 1) * 7 + day) * 24 * 60 * 60 * 1000);
      const stamp = [date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCFullYear() % 100]
        .map((part) => String(part).padStart(2, '0')).join('');
      const file = `brandpresence-all-w${week}-2026-${stamp}.json`;
      const rows = Array.from({ length: 34 + Math.floor(random() * 13) }, row);
      let payload;
      if (week === 38 && day === 3) {
        payload = { noData: true };
      } else if ((week + day) % 9 === 0) {
        payload = { data: { ':type': 'sheet', data: rows } };
      } else {
        payload = {
          data: {
            ':type': 'multi-sheet', all: { data: rows }, brand_vs_competitors: { data: [] },
          },
        };
      }
      sheets.set(`w${week}/${file}`, payload);
      indexPaths.push(`/synthetic/brand-presence/w${week}/${file}`);
    }
    indexPaths.push(`/synthetic/brand-presence/brandpresence-all-w${week}-2026.json`);
  });
  indexPaths.push(
    '/synthetic/brand-presence/brandpresence-chatgpt-w40-2026.json',
    '/synthetic/brand-presence/brandpresence-all-w41-2026.json',
    '/synthetic/agentic-traffic/agentictraffic-w40-2026.json',
  );
  // Fisher-Yates with the seeded generator: index order decides read order and map order.
  for (let i = indexPaths.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [indexPaths[i], indexPaths[j]] = [indexPaths[j], indexPaths[i]];
  }
  return {
    dailyFiles: sheets.size,
    read: async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return { data: { data: indexPaths.map((path) => ({ path })) } };
      }
      return sheets.get(`${scope.params.week}/${scope.params.dataSource}`);
    },
  };
}

const flush = () => new Promise((resolve) => {
  setImmediate(resolve);
});

describe('lean Opportunity view native sources', () => {
  let sandbox;
  let context;
  let siteEntity;
  let input;
  let loadViewSources;
  let loadAgenticHits;
  let startEdgeDeployedScan;
  let assertSuggestionFeedScope;
  let authorizeViewSources;
  let hasAccess;
  let flag;
  let bindings;
  let query;
  let readConfig;
  let commerce;
  let llmo;
  let modulePromise;
  let useNativeQuery;
  let normalizeUrl;
  let hostOf;
  let gaFlag;
  let hasS2SCapability;

  const ldClient = {
    createFrom: () => ({
      init: async () => {},
      variation: (...args) => gaFlag(...args),
      isFlagEnabledForIMSOrg: (...args) => flag(...args),
    }),
  };

  async function provider(nativeQuery = false) {
    useNativeQuery = nativeQuery;
    modulePromise ??= esmock(MODULE, {
      '../../../src/support/access-control-util.js': {
        default: { fromContext: () => ({ hasAccess, hasS2SCapability }) },
      },
      '../../../src/controllers/llmo/llmo-query-handler.js': {
        queryLlmoFiles: (...args) => (useNativeQuery ? queryLlmoFiles(...args) : query(...args)),
      },
      '@adobe-aem-sites/spacecat-shared-launchdarkly-client': { LaunchDarklyClient: ldClient },
      // Delegates to the real helpers; the spies only count how often the source calls them.
      '../../../src/support/opportunity-view/utils.js': {
        normalizeSourceUrl: (...args) => normalizeUrl(...args),
        bareHost: (...args) => hostOf(...args),
      },
      // The global mocks below make esmock load the whole import graph afresh, which would give
      // this module its own copy of the Set. Delegating to the instance the tests import keeps one
      // Set under test, so a synthetic id added here is the id the source consults.
      '../../../src/support/hlx-pg-migration.js': {
        isHlxSheetDataBlocked: (...args) => isHlxSheetDataBlocked(...args),
      },
    }, {
      // http-utils shares api-service's LD client package, so one mock serves both: the
      // source's GA flag reads `variation`, http-utils' FACS gate reads `isFlagEnabledForIMSOrg`.
      '@adobe-aem-sites/spacecat-shared-launchdarkly-client': { LaunchDarklyClient: ldClient },
      '../../../src/support/state-access-mapping-utils.js': {
        listFacsAccessMappings: (...args) => bindings(...args),
      },
      '@adobe-aem-sites/spacecat-shared-utils': { llmoConfig: { readConfig: (...args) => readConfig(...args) } },
    });
    const module = await modulePromise;
    loadViewSources = module.loadViewSources;
    loadAgenticHits = module.loadAgenticHits;
    startEdgeDeployedScan = module.startEdgeDeployedScan;
    assertSuggestionFeedScope = module.assertSuggestionFeedScope;
    authorizeViewSources = module.authorizeViewSources;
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
    normalizeUrl = sandbox.spy(normalizeSourceUrl);
    hostOf = sandbox.spy(bareHost);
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

  it('merges the sources of www and non-www aliases of one page', async () => {
    asType('prerender', 'aso');
    llmo = {};
    context.dataAccess.Opportunity.allBySiteId.resolves([
      opportunity('h', 'headings'), opportunity('m', 'meta-tags'),
    ]);
    context.dataAccess.Suggestion.all.resolves([
      suggestion('h', { url: 'https://example.com/a', edgeDeployed: true }),
      suggestion('m', { url: 'https://www.example.com/a', edgeDeployed: true }),
    ]);
    input.suggestions = [{ id: 'v-a', data: { url: 'https://example.com/a' } }];
    const result = await loadViewSources(context, input);
    expect([...result.values.edgeDeployedUrls]).to.deep.equal([
      ['https://example.com/a', { sources: ['headings', 'meta-tags'] }],
    ]);
  });

  /* ---- Pre-started edge-deployed scan ------------------------------------------------------- */

  describe('a pre-started edge-deployed scan', () => {
    const arrangeEdgeData = () => {
      asType('prerender', 'aso');
      llmo = {};
      context.dataAccess.Opportunity.allBySiteId.resolves([
        opportunity('h', 'headings'), opportunity('f', 'faq'), opportunity('p', 'prerender'),
      ]);
      context.dataAccess.Suggestion.all.resolves([
        suggestion('h', { url: `${BASE_URL}/a`, edgeDeployed: true }),
        suggestion('f', { url: `${BASE_URL}/a`, edgeDeployed: true }),
        suggestion('p', { url: `${BASE_URL}/hidden`, edgeDeployed: true }),
      ]);
    };
    const startScan = () => startEdgeDeployedScan(context, { siteEntity, site: { id: SITE_ID } });
    const edgeLines = (log) => log.getCalls()
      .filter(({ args }) => String(args[0]).includes('source degraded') && args[1]?.source === 'edgeDeployedUrls')
      .map(({ args }) => args);

    it('edgeDeployedUrls uses a pre-started scan and joins it to the visible rows', async () => {
      arrangeEdgeData();
      // The scan starts before the feed is read, so it knows no visible rows; the join happens
      // when the loader runs, against the rows known by then.
      const scan = startScan();
      input.suggestions = [{ id: 'v-a', data: { url: 'https://example.com/a/' } }];
      input.preStarted = { edgeDeployedScan: scan };
      const result = await loadViewSources(context, input);
      expect(result.states.edgeDeployedUrls).to.equal(SOURCE_STATES.OK);
      expect([...result.values.edgeDeployedUrls]).to.deep.equal([
        ['https://example.com/a/', { sources: ['headings', 'faq'] }],
      ]);
      // The scan ran once, and the loader did not run it again.
      expect(context.dataAccess.Opportunity.allBySiteId.calledOnce).to.equal(true);
      expect(context.dataAccess.Suggestion.all.calledOnce).to.equal(true);

      // The same answer as the loader scanning inline.
      delete input.preStarted;
      const inline = await loadViewSources(context, input);
      expect(inline.values.edgeDeployedUrls).to.deep.equal(result.values.edgeDeployedUrls);
      expect(context.dataAccess.Opportunity.allBySiteId.calledTwice).to.equal(true);
    });

    it('joins nothing when the pre-started scan found nothing deployed', async () => {
      asType('prerender', 'aso');
      llmo = {};
      const scan = startScan();
      input.suggestions = [{ id: 'v-a', data: { url: `${BASE_URL}/a` } }];
      input.preStarted = { edgeDeployedScan: scan };
      const result = await loadViewSources(context, input);
      expect(result.states.edgeDeployedUrls).to.equal(SOURCE_STATES.OK);
      expect(result.values.edgeDeployedUrls.size).to.equal(0);
      expect(context.dataAccess.Suggestion.all.called).to.equal(false);
    });

    it('a failed pre-started scan degrades the source exactly like an inline failure', async () => {
      const failures = [
        ['a thrown read', () => context.dataAccess.Opportunity.allBySiteId.rejects(new Error('private database address')), SOURCE_STATES.UNAVAILABLE],
        ['a malformed collection', () => context.dataAccess.Opportunity.allBySiteId.resolves({}), SOURCE_STATES.UNAVAILABLE],
        ['malformed suggestions', () => context.dataAccess.Suggestion.all.resolves({}), SOURCE_STATES.UNAVAILABLE],
        ['a site access denial', () => hasAccess.resolves(false), SOURCE_STATES.NOT_AUTHORIZED],
        ['an entitlement denial', () => hasAccess.rejects(new EntitlementDenialError('Missing entitlement')), SOURCE_STATES.NOT_AUTHORIZED],
        ['a failed route authorization', () => {
          context.attributes.authInfo.hasFacsPermission = () => false;
          bindings.rejects(new Error('private binding failure'));
        }, SOURCE_STATES.NOT_AUTHORIZED],
      ];
      for (const [name, fail, state] of failures) {
        arrangeEdgeData();
        fail();
        input.suggestions = [{ id: 'v-a', data: { url: `${BASE_URL}/a` } }];

        context.log.warn.resetHistory();
        // eslint-disable-next-line no-await-in-loop
        const inline = await loadViewSources(context, input);
        const inlineLines = edgeLines(context.log.warn);

        context.log.warn.resetHistory();
        input.preStarted = { edgeDeployedScan: startScan() };
        // eslint-disable-next-line no-await-in-loop
        const early = await loadViewSources(context, input);
        const earlyLines = edgeLines(context.log.warn);
        delete input.preStarted;

        expect(inline.states.edgeDeployedUrls, name).to.equal(state);
        expect(early.states.edgeDeployedUrls, name).to.equal(inline.states.edgeDeployedUrls);
        expect(early.values.edgeDeployedUrls, name).to.equal(null);
        // The same degraded-source line, with the same error detail.
        expect(earlyLines, name).to.have.lengthOf(1);
        expect(earlyLines, name).to.deep.equal(inlineLines);
        hasAccess.resolves(true);
        bindings.resolves([]);
        context.attributes.authInfo.hasFacsPermission = () => true;
      }
    });

    it('starts as a promise that never rejects', async () => {
      arrangeEdgeData();
      context.dataAccess.Opportunity.allBySiteId.rejects(new Error('private database address'));
      const outcome = await startScan();
      expect(outcome.ok).to.equal(false);
      expect(outcome.error.message).to.equal('private database address');
    });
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
    expect(flag.called).to.equal(true);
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

  function citationsFixture(onRead = () => {}) {
    query.callsFake(async (scope) => {
      onRead(scope);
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

  /*
   * The pre-change output of the citations source, recorded once from the unmodified code and
   * committed. It is what the later performance changes (memoized URL helpers, per-file
   * aggregation, bounded concurrency, a narrower sheet read) must reproduce byte for byte: the map
   * entries in iteration order, and the facet object. Never regenerate it to make a change pass.
   */
  it('citations output equals the golden output of the pre-change implementation', async () => {
    const golden = JSON.parse(readFileSync(new URL('../../fixtures/llmo/citations-golden-output.json', import.meta.url), 'utf8'));
    asType('summarization', 'llmo');
    readConfig.resolves({
      config: {
        categories: {
          travel: { name: 'Travel', region: ['US', 'CA'] },
          finance: { name: 'Finance', region: 'DE' },
          health: { name: 'Health', region: ['US'] },
        },
      },
    });
    const files = goldenCitationFiles();
    expect(files.dailyFiles).to.equal(GOLDEN_WEEKS.length * 7);
    query.callsFake(files.read);
    const actual = {};
    for (const scenario of GOLDEN_SCENARIOS) {
      input.query = scenario.query;
      query.resetHistory();
      // eslint-disable-next-line no-await-in-loop
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet, scenario.name).to.equal(SOURCE_STATES.OK);
      expect(result.states.citationsOptions, scenario.name).to.equal(SOURCE_STATES.OK);
      // The index plus every one of the 28 daily files, whatever the filters are.
      expect(query.callCount, scenario.name).to.equal(files.dailyFiles + 1);
      actual[scenario.name] = {
        citations: [...result.values.citationsSheet],
        facets: result.values.citationsOptions,
      };
    }
    expect(Object.keys(actual)).to.deep.equal(GOLDEN_SCENARIOS.map(({ name }) => name));
    expect(actual).to.deep.equal(golden);
  });

  /* ---- Request-scoped URL memo -------------------------------------------------------------- */

  /** One weekly file; `urlsPerRow` lists the `Sources` of each row. */
  function citationsRows(urlsPerRow) {
    query.callsFake(async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return { data: { data: [{ path: '/synthetic/brand-presence/brandpresence-all-w40-2026.json' }] } };
      }
      return {
        data: { all: { data: urlsPerRow.map((urls) => ({ Sources: urls.join(';'), Category: 'Travel', Region: 'US' })) } },
      };
    });
  }

  it('normalizes each distinct source URL once per request', async () => {
    asType('summarization', 'llmo');
    // Five distinct raw strings, ten occurrences; the two `/a?x=` forms share one normalized URL.
    const repeated = [
      ['https://example.com/a?x=1', 'https://example.com/a?x=2'],
      ['https://example.com/a', 'https://publisher.example/a'],
      ['https://help.example.com/b'],
    ];
    citationsRows([...repeated, ...repeated]);
    const result = await loadViewSources(context, input);
    expect([...result.values.citationsSheet]).to.deep.equal([
      [`${BASE_URL}/a`, 4], ['https://help.example.com/b', 2],
    ]);
    expect(normalizeUrl.args.map(([raw]) => raw).sort()).to.deep.equal([
      'https://example.com/a',
      'https://example.com/a?x=1',
      'https://example.com/a?x=2',
      'https://help.example.com/b',
      'https://publisher.example/a',
    ]);
    // Ownership: the site's own host once, then one check per distinct normalized URL.
    expect(hostOf.callCount).to.equal(1 + 3);
  });

  it('does not share the URL memo across requests', async () => {
    asType('summarization', 'llmo');
    citationsRows([['https://example.com/a', 'https://help.example.com/b'], ['https://example.com/a']]);
    await loadViewSources(context, input);
    expect(normalizeUrl.callCount).to.equal(2);
    expect(hostOf.callCount).to.equal(1 + 2);
    const second = await loadViewSources(context, input);
    expect(normalizeUrl.callCount).to.equal(4);
    expect(hostOf.callCount).to.equal(6);
    expect([...second.values.citationsSheet]).to.deep.equal([
      [`${BASE_URL}/a`, 2], ['https://help.example.com/b', 1],
    ]);
  });

  it('judges ownership against the site baseUrl spelling when baseURL is absent', async () => {
    asType('summarization', 'llmo');
    input.site = { id: SITE_ID, baseUrl: BASE_URL, organizationId: 'authorized-spacecat-org' };
    citationsRows([['https://example.com/a', 'https://publisher.example/a']]);
    const result = await loadViewSources(context, input);
    expect([...result.values.citationsSheet]).to.deep.equal([[`${BASE_URL}/a`, 1]]);
  });

  it('still answers correctly past the memo cap', async function pastTheMemoCap() {
    this.timeout(60000);
    asType('summarization', 'llmo');
    const distinct = 101000; // 1,000 beyond the 100,000-entry cap of each memo
    const urlAt = (i) => `https://example.com/p/${i}`;
    const rows = Array.from({ length: distinct / 1000 }, (_, row) => (
      Array.from({ length: 1000 }, (__, i) => urlAt(row * 1000 + i))
    ));
    // The first URL is memoized and the last is not: it is computed again, never stored.
    rows.push([urlAt(0), urlAt(distinct - 1)]);
    citationsRows(rows);
    const result = await loadViewSources(context, input);
    const counts = result.values.citationsSheet;
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
    expect(counts.size).to.equal(distinct);
    expect(counts.get(normalizeSourceUrl(urlAt(0)))).to.equal(2);
    expect(counts.get(normalizeSourceUrl(urlAt(50000)))).to.equal(1);
    expect(counts.get(normalizeSourceUrl(urlAt(distinct - 1)))).to.equal(2);
    expect(normalizeUrl.callCount).to.equal(distinct + 1);
  });

  /* ---- Per-file aggregation ----------------------------------------------------------------- */

  const daily = (week, stamp) => `w${week}/brandpresence-all-w${week}-2026-${stamp}.json`;
  const sheetOf = (rows) => ({
    data: { ':type': 'multi-sheet', all: { data: rows }, brand_vs_competitors: { data: [] } },
  });

  /** Serve the index (listing `files` in order) and each file's payload, keyed `w<week>/<name>`. */
  function citationFiles(files) {
    query.callsFake(async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return {
          data: { data: Object.keys(files).map((name) => ({ path: `/synthetic/brand-presence/${name}` })) },
        };
      }
      return files[`${scope.params.week}/${scope.params.dataSource}`];
    });
  }

  it('merges per-file aggregates into the week before filtering', async () => {
    asType('summarization', 'llmo');
    readConfig.resolves({ config: { categories: { synthetic: { name: 'Travel', region: ['US', 'CA'] } } } });
    // Neither file alone is a Travel row in the US; the week's one aggregate for the URL is both.
    citationFiles({
      [daily(40, '051026')]: sheetOf([{ Sources: `${BASE_URL}/a`, Category: 'Other', Region: 'US' }]),
      [daily(40, '061026')]: sheetOf([{ Sources: `${BASE_URL}/a`, Category: 'Travel', Region: 'CA' }]),
      [daily(39, '281026')]: sheetOf([{ Sources: `${BASE_URL}/b`, Category: 'Other', Region: 'US' }]),
    });
    input.query = { category: 'Travel', region: 'US' };
    const result = await loadViewSources(context, input);
    expect([...result.values.citationsSheet]).to.deep.equal([[`${BASE_URL}/a`, 2]]);
  });

  it('keeps a week entry for a noData day and reads the weeks around it unchanged', async () => {
    asType('summarization', 'llmo');
    citationFiles({
      [daily(38, '211026')]: { noData: true },
      [daily(39, '281026')]: { noData: true },
      [daily(39, '291026')]: sheetOf([{ Sources: `${BASE_URL}/a`, Category: 'Travel', Region: 'US' }]),
      [daily(40, '051026')]: sheetOf([{ Sources: `${BASE_URL}/a`, Category: 'Travel', Region: 'US' }]),
    });
    const result = await loadViewSources(context, input);
    expect(query.callCount).to.equal(5);
    expect([...result.values.citationsSheet]).to.deep.equal([[`${BASE_URL}/a`, 2]]);
    expect(result.values.citationsOptions.category).to.deep.equal([{ value: 'Travel', count: 2 }]);
    expect(result.values.citationsOptions.region).to.deep.equal([{ value: 'US', count: 2 }]);
  });

  it('counts facet categories and regions over unowned rows too', async () => {
    asType('summarization', 'llmo');
    citationFiles({
      [daily(40, '051026')]: sheetOf([
        { Sources: 'https://publisher.example/a', Topic: 'Travel', Region: 'US' },
        { Sources: 42, Category: 'Health', Region: 'CA' },
        { Sources: `${BASE_URL}/a`, Topic: 'Travel' },
        { Sources: '', Category: '', Region: '' },
      ]),
      [daily(40, '061026')]: sheetOf([{ Sources: 'https://publisher.example/b', Topic: 'Travel', Region: 'US' }]),
    });
    const result = await loadViewSources(context, input);
    expect([...result.values.citationsSheet]).to.deep.equal([[`${BASE_URL}/a`, 1]]);
    expect(result.values.citationsOptions.category).to.deep.equal([
      { value: 'Health', count: 1 }, { value: 'Travel', count: 3 },
    ]);
    expect(result.values.citationsOptions.region).to.deep.equal([
      { value: 'CA', count: 1 }, { value: 'US', count: 2 },
    ]);
    expect(result.values.citationsOptions.channel).to.deep.equal([{ value: 'owned' }]);
  });

  it('offers no channel facet when the sheets hold no rows', async () => {
    asType('summarization', 'llmo');
    citationFiles({ [daily(40, '051026')]: sheetOf([]) });
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
    expect(result.values.citationsSheet.size).to.equal(0);
    expect(result.values.citationsOptions.channel).to.deep.equal([]);
  });

  /* ---- Bounded concurrency of the daily reads ---------------------------------------------- */

  /**
   * Hold every daily read until the test releases it; the index is served at once. `serve(scope,
   * number)` answers (or throws for) the read that was the `number`th daily read to start.
   */
  function gatedReads(serve) {
    const gate = {
      waiting: [], started: 0, settled: 0, inFlight: 0, peak: 0,
    };
    query.callsFake(async (scope) => {
      if (scope.params.dataSource === 'query-index.json') {
        return serve(scope);
      }
      gate.started += 1;
      gate.inFlight += 1;
      gate.peak = Math.max(gate.peak, gate.inFlight);
      const number = gate.started;
      try {
        await new Promise((resolve) => {
          gate.waiting.push({ number, resolve });
        });
        return await serve(scope, number);
      } finally {
        gate.inFlight -= 1;
        gate.settled += 1;
      }
    });
    return gate;
  }

  /** Release the waiting reads wave by wave until `loading` settles; returns the wave sizes. */
  async function drain(gate, loading, arrange = (wave) => wave) {
    let done = false;
    const finish = () => {
      done = true;
    };
    loading.then(finish, finish);
    const waves = [];
    for (let round = 0; round < 100 && !done; round += 1) {
      // eslint-disable-next-line no-await-in-loop
      await flush();
      const wave = gate.waiting.splice(0);
      if (wave.length > 0) {
        waves.push(wave.length);
        arrange(wave).forEach(({ resolve }) => resolve());
      }
    }
    return waves;
  }

  it('reads daily files concurrently and never above 6', async () => {
    asType('summarization', 'llmo');
    const files = goldenCitationFiles();
    const gate = gatedReads(files.read);
    const loading = loadViewSources(context, input);
    const waves = await drain(gate, loading);
    const result = await loading;
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
    expect(gate.started).to.equal(files.dailyFiles);
    // 28 files in waves of at most 6, and 6 really were in flight at once.
    expect(waves).to.deep.equal([6, 6, 6, 6, 4]);
    expect(gate.peak).to.equal(6);
  });

  it('merges in index order when completion order is reversed', async () => {
    const golden = JSON.parse(readFileSync(new URL('../../fixtures/llmo/citations-golden-output.json', import.meta.url), 'utf8'));
    asType('summarization', 'llmo');
    readConfig.resolves({
      config: {
        categories: {
          travel: { name: 'Travel', region: ['US', 'CA'] },
          finance: { name: 'Finance', region: 'DE' },
          health: { name: 'Health', region: ['US'] },
        },
      },
    });
    const actual = {};
    for (const scenario of GOLDEN_SCENARIOS) {
      input.query = scenario.query;
      const gate = gatedReads(goldenCitationFiles().read);
      const loading = loadViewSources(context, input);
      // Within each wave the last-started read settles first.
      // eslint-disable-next-line no-await-in-loop
      await drain(gate, loading, (wave) => wave.reverse());
      // eslint-disable-next-line no-await-in-loop
      const result = await loading;
      expect(result.states.citationsSheet, scenario.name).to.equal(SOURCE_STATES.OK);
      actual[scenario.name] = {
        citations: [...result.values.citationsSheet],
        facets: result.values.citationsOptions,
      };
    }
    expect(actual).to.deep.equal(golden);
  });

  it('fails the source with the lowest-index file failure and leaves no read in flight', async () => {
    asType('summarization', 'llmo');
    const files = goldenCitationFiles();
    const gate = gatedReads(async (scope, number) => {
      if (number === 5 || number === 3) {
        throw new Error(`daily read ${number} failed`);
      }
      return files.read(scope);
    });
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    let result;
    try {
      const loading = loadViewSources(context, input);
      await flush();
      expect(gate.waiting).to.have.lengthOf(6);
      // The later failure (read 5) settles first; nothing may start after it.
      gate.waiting.splice(gate.waiting.findIndex(({ number }) => number === 5), 1)[0].resolve();
      await flush();
      gate.waiting.splice(0).forEach(({ resolve }) => resolve());
      result = await loading;
      await flush();
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).to.deep.equal([]);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.values.citationsSheet).to.equal(null);
    // The index and the first six daily reads only, all settled before the source answered.
    expect(query.callCount).to.equal(7);
    expect(gate.started).to.equal(6);
    expect(gate.settled).to.equal(6);
    expect(gate.inFlight).to.equal(0);
    // The error a serial loop would have hit: the lowest-index failure, not the first to settle.
    const degraded = context.log.warn.getCalls().find(({ args }) => args[0].includes('source=citationsSheet'));
    expect(degraded.args[1].message).to.equal('daily read 3 failed');
    // Every started read is timed, whether it settled or threw.
    const timing = context.log.info.getCalls().map(({ args }) => args[0])
      .find((message) => String(message).includes('source=citationsSheet'));
    expect(timing).to.match(/state=unavailable durationMs=\d+ fileReads=6 readMsMax=\d+ readMsSum=\d+$/);
  });

  it('a malformed sheet in any file fails the source', async () => {
    asType('summarization', 'llmo');
    citationFiles({
      [daily(40, '051026')]: sheetOf([{ Sources: `${BASE_URL}/a` }]),
      [daily(40, '061026')]: sheetOf(['not a row']),
      [daily(40, '071026')]: sheetOf([{ Sources: `${BASE_URL}/b` }]),
    });
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.values.citationsSheet).to.equal(null);
    expect(result.values.citationsOptions).to.equal(null);
    const degraded = context.log.warn.getCalls().find(({ args }) => args[0].includes('source=citationsSheet'));
    expect(degraded.args[1].message).to.equal('Malformed sheet');
  });

  it('an incomplete sheet (total > rows) fails the source', async () => {
    asType('summarization', 'llmo');
    citationFiles({
      [daily(40, '051026')]: sheetOf([{ Sources: `${BASE_URL}/a` }]),
      [daily(40, '061026')]: {
        data: { ':type': 'multi-sheet', all: { total: 3, data: [{ Sources: `${BASE_URL}/a` }] } },
      },
    });
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
    const degraded = context.log.warn.getCalls().find(({ args }) => args[0].includes('source=citationsSheet'));
    expect(degraded.args[1].message).to.equal('Incomplete sheet');
  });

  it('a file with no citations sheet fails the source', async () => {
    asType('summarization', 'llmo');
    citationFiles({
      [daily(40, '051026')]: sheetOf([{ Sources: `${BASE_URL}/a` }]),
      [daily(40, '061026')]: { data: { ':type': 'multi-sheet', brand_vs_competitors: { data: [] } } },
    });
    const result = await loadViewSources(context, input);
    expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
    const degraded = context.log.warn.getCalls().find(({ args }) => args[0].includes('source=citationsSheet'));
    expect(degraded.args[1].message).to.equal('Missing citations sheet');
  });

  /* ---- Authorization of the daily reads --------------------------------------------------- */

  /*
   * Whether the caller may read the sheet route is decided once per path shape and shared by the
   * daily reads. Only that decision is shared: every read still builds its own scope, because the
   * scope's params, path and data are what select the file the handler fetches.
   */
  describe('authorization of the daily reads', () => {
    const DAILY_FILES = {
      [daily(40, '051026')]: sheetOf([{ Sources: `${BASE_URL}/a`, Category: 'Travel', Region: 'US' }]),
      [daily(40, '061026')]: sheetOf([{ Sources: `${BASE_URL}/b`, Category: 'Travel', Region: 'US' }]),
      [daily(39, '281026')]: sheetOf([{ Sources: `${BASE_URL}/c`, Category: 'Travel', Region: 'US' }]),
    };
    const facsCalls = () => context.attributes.authInfo.hasFacsPermission.callCount;
    const citationWarnings = () => context.log.warn.getCalls()
      .filter(({ args }) => args[0].includes('source=citationsSheet'));

    /** Serve the index (listing `files`) and each file, recording what every read was given. */
    function recordedFiles(files) {
      const seen = [];
      query.callsFake(async (scope) => {
        seen.push({
          scope,
          dataSource: scope.params.dataSource,
          sheetType: scope.params.sheetType,
          week: scope.params.week,
          suffix: scope.pathInfo.suffix,
          data: scope.data,
        });
        if (scope.params.dataSource === 'query-index.json') {
          return {
            data: { data: Object.keys(files).map((name) => ({ path: `/synthetic/brand-presence/${name}` })) },
          };
        }
        return files[`${scope.params.week}/${scope.params.dataSource}`];
      });
      return seen;
    }

    beforeEach(() => {
      // The experiments source evaluates FACS and S2S capability too, with or without GA, and how
      // often depends on the test (denials, S2S, repeated requests). An unresolvable flag stops it
      // before any authorization, so the counts below are the sheet reads' alone.
      gaFlag.resolves(null);
      context.attributes.authInfo.hasFacsPermission = sandbox.stub().returns(true);
    });

    it('a four-segment path throws Unsupported sheet path before any authorization lookup', async () => {
      asType('summarization', 'llmo');
      query.callsFake(async (scope) => {
        if (scope.params.dataSource === 'query-index.json') {
          // Four segments below the data folder: it passes the index filter, fits no route shape.
          return {
            data: {
              data: [{ path: '/synthetic/brand-presence/brandpresence-all-x/w40/brandpresence-all-w40-2026-051026.json' }],
            },
          };
        }
        throw new Error('Must not read a file whose path fits no route shape');
      });
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(citationWarnings()[0].args[1].message).to.equal('Unsupported sheet path');
      // Only the index read was authorized, by one FACS evaluation; the bad path asked for none.
      expect(query.callCount).to.equal(1);
      expect(facsCalls()).to.equal(1);
      expect(hasS2SCapability.called).to.equal(false);

      // An S2S consumer is checked on its capability instead, and again only for the index.
      context.attributes.authInfo.isS2SConsumer = () => true;
      query.resetHistory();
      const s2s = await loadViewSources(context, input);
      expect(s2s.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(query.callCount).to.equal(1);
      expect(hasS2SCapability.callCount).to.equal(1);
    });

    it('fetches every daily file with its own params, path and data even though the decision is shared', async () => {
      asType('summarization', 'llmo');
      const seen = recordedFiles(DAILY_FILES);
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
      // A scope shared between the reads would fetch the first file three times.
      expect([...result.values.citationsSheet]).to.deep.equal([
        [`${BASE_URL}/a`, 1], [`${BASE_URL}/b`, 1], [`${BASE_URL}/c`, 1],
      ]);
      const reads = seen.filter(({ dataSource }) => dataSource !== 'query-index.json');
      const names = Object.keys(DAILY_FILES);
      expect(reads.map(({ dataSource }) => dataSource).sort())
        .to.deep.equal(names.map((name) => name.split('/')[1]).sort());
      expect(reads.map(({ suffix }) => suffix).sort()).to.deep.equal(names
        .map((name) => `/sites/${SITE_ID}/llmo/data/brand-presence/${name}`).sort());
      expect(reads.map(({ week }) => week).sort()).to.deep.equal(['w39', 'w40', 'w40']);
      reads.forEach(({ sheetType, data }) => {
        expect(sheetType).to.equal('brand-presence');
        expect(data).to.deep.equal({ limit: 10000000, offset: 0, sheets: 'all,brand_vs_competitors' });
      });
      // Three scopes, each with a data object of its own.
      expect(new Set(reads.map(({ scope }) => scope)).size).to.equal(3);
      expect(new Set(reads.map(({ data }) => data)).size).to.equal(3);
      // The one thing they share is the decision: the index and the daily shape, two evaluations.
      expect(facsCalls()).to.equal(2);
    });

    it('evaluates FACS once per route shape, not once per file', async () => {
      asType('summarization', 'llmo');
      const files = goldenCitationFiles();
      query.callsFake(files.read);
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
      expect(query.callCount).to.equal(files.dailyFiles + 1);
      // The index (one segment) and the 28 daily files (three segments).
      expect(facsCalls()).to.equal(2);
    });

    it('evaluates a further shape when a week has only its weekly aggregate', async () => {
      asType('summarization', 'llmo');
      query.callsFake(async (scope) => {
        if (scope.params.dataSource === 'query-index.json') {
          return {
            data: {
              data: [
                { path: `/synthetic/brand-presence/${daily(40, '051026')}` },
                { path: `/synthetic/brand-presence/${daily(40, '061026')}` },
                { path: '/synthetic/brand-presence/brandpresence-all-w39-2026.json' },
              ],
            },
          };
        }
        return sheetOf([{ Sources: `${BASE_URL}/${scope.params.dataSource}`, Category: 'Travel', Region: 'US' }]);
      });
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
      expect(query.callCount).to.equal(4);
      // Index (one segment), the two daily files (three) and the weekly aggregate (two).
      expect(facsCalls()).to.equal(3);

      context.attributes.authInfo.isS2SConsumer = () => true;
      query.resetHistory();
      await loadViewSources(context, input);
      expect(query.callCount).to.equal(4);
      expect(hasS2SCapability.callCount).to.equal(3);
    });

    it('a denied sheet route denies every file and reads none', async () => {
      asType('summarization', 'llmo');
      // The index is allowed by the JWT; the daily shape is not, so the LLMO secondary resolver
      // decides it, finds no grant, and denies.
      context.attributes.authInfo.hasFacsPermission = sandbox.stub().returns(false);
      context.attributes.authInfo.hasFacsPermission.onFirstCall().returns(true);
      const files = goldenCitationFiles();
      query.callsFake(files.read);
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(result.states.citationsOptions).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(result.values.citationsSheet).to.equal(null);
      // The index was read; none of the 28 files was, and the route was evaluated twice in all.
      expect(query.callCount).to.equal(1);
      expect(facsCalls()).to.equal(2);
    });

    it('does not carry a decision across requests', async () => {
      asType('summarization', 'llmo');
      citationFiles(DAILY_FILES);
      const first = await loadViewSources(context, input);
      expect(first.states.citationsSheet).to.equal(SOURCE_STATES.OK);
      expect(facsCalls()).to.equal(2);
      // The grant is gone by the next request: it is evaluated again, and denied.
      context.attributes.authInfo.hasFacsPermission.returns(false);
      context.attributes.authInfo.hasFacsPermission.onCall(2).returns(true);
      query.resetHistory();
      const second = await loadViewSources(context, input);
      expect(second.states.citationsSheet).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(facsCalls()).to.equal(4);
      expect(query.callCount).to.equal(1);
    });

    it('an S2S caller without the route capability is denied once for all files', async () => {
      asType('summarization', 'llmo');
      context.attributes.authInfo.isS2SConsumer = () => true;
      hasS2SCapability.resolves({ allowed: false, reason: 'missing-capability' });
      hasS2SCapability.onFirstCall().resolves({ allowed: true });
      const files = goldenCitationFiles();
      query.callsFake(files.read);
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(result.states.citationsOptions).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      // The index, then one lookup for the whole daily shape rather than one per file.
      expect(hasS2SCapability.callCount).to.equal(2);
      expect(hasS2SCapability.args.map(([capability]) => capability)).to.deep.equal(['site:read', 'site:read']);
      expect(query.callCount).to.equal(1);
      // The caller was denied, which is a warning-level answer about them.
      expect(citationWarnings()).to.have.lengthOf(1);
    });
  });

  /* ---- Per-source timing lines ------------------------------------------------------------ */

  describe('per-source timing lines', () => {
    const timingLines = (log) => log.getCalls().map(({ args }) => args[0])
      .filter((message) => String(message).startsWith('[opportunity-view] source='));
    let clock;

    beforeEach(() => {
      // Only Date is faked: promises and the esmock'd module graph keep running on real time.
      clock = sandbox.useFakeTimers({ now: 0, toFake: ['Date'] });
    });

    it('logs one info line per loader with its state and duration', async () => {
      asType('summarization', 'llmo');
      // The two daily reads overlap: one settles 12 ms after it starts, the other 30 ms after.
      const gates = {};
      query.callsFake(async (scope) => {
        const name = scope.params.dataSource;
        if (name === 'query-index.json') {
          clock.tick(5);
          return {
            data: {
              data: [
                { path: '/synthetic/brand-presence/brandpresence-all-w39-2026.json' },
                { path: '/synthetic/brand-presence/brandpresence-all-w40-2026.json' },
              ],
            },
          };
        }
        await new Promise((resolve) => {
          gates[name] = resolve;
        });
        return sheetOf([{ Sources: `${BASE_URL}/a`, Category: 'Travel', Region: 'US' }]);
      });
      const loading = loadViewSources(context, input);
      await flush();
      clock.tick(12);
      gates['brandpresence-all-w40-2026.json']();
      await flush();
      clock.tick(18);
      gates['brandpresence-all-w39-2026.json']();
      await loading;
      const lines = timingLines(context.log.info);
      expect(lines).to.have.lengthOf(2);
      // The citations line carries the daily reads, timed around each `readSheet` call: the
      // index read (5 ms) is not one of them. The reads overlap, so their sum (42 ms) exceeds the
      // source's wall time (35 ms).
      expect(lines).to.include('[opportunity-view] source=citationsSheet state=ok durationMs=35 fileReads=2 readMsMax=30 readMsSum=42');
      expect(lines.find((line) => line.includes('source=geoExperiments')))
        .to.match(/^\[opportunity-view\] source=geoExperiments state=ok durationMs=\d+$/);
    });

    it('logs a loader with no sheet reads without the read fields', async () => {
      asType('commerce-product-page-enrichment', 'llmo');
      await loadViewSources(context, input);
      expect(timingLines(context.log.info))
        .to.deep.equal(['[opportunity-view] source=commerceConfig state=ok durationMs=0']);
    });

    it('logs the final state and the reads made so far when a source degrades', async () => {
      asType('summarization', 'llmo');
      query.callsFake(async (scope) => {
        if (scope.params.dataSource === 'query-index.json') {
          clock.tick(5);
          return { data: { data: [{ path: '/synthetic/brand-presence/brandpresence-all-w40-2026.json' }] } };
        }
        clock.tick(20);
        throw new Error('private weekly failure');
      });
      await loadViewSources(context, input);
      expect(timingLines(context.log.info)).to.include('[opportunity-view] source=citationsSheet state=unavailable durationMs=25 fileReads=1 readMsMax=20 readMsSum=20');
    });

    describe('the edge-deployed scan', () => {
      const edgeTiming = (log) => timingLines(log).filter((line) => line.includes('source=edgeDeployedUrls'));
      const scanGate = () => {
        const gate = {};
        const opened = new Promise((resolve, reject) => {
          gate.open = resolve;
          gate.fail = reject;
        });
        context.dataAccess.Opportunity.allBySiteId.callsFake(() => opened);
        return gate;
      };
      const startScan = () => startEdgeDeployedScan(context, { siteEntity, site: { id: SITE_ID } });

      it('adds the wall time of the scan itself beside the wait of a pre-started scan', async () => {
        asType('prerender', 'aso');
        llmo = {};
        const gate = scanGate();
        // The scan starts at 0 ms and the loader at 15 ms, so the loader only waits for the 25 ms
        // that remain until the scan settles at 40 ms.
        const scan = startScan();
        clock.tick(15);
        input.preStarted = { edgeDeployedScan: scan };
        const loading = loadViewSources(context, input);
        await flush();
        clock.tick(25);
        gate.open([]);
        const result = await loading;
        expect(result.states.edgeDeployedUrls).to.equal(SOURCE_STATES.OK);
        expect(edgeTiming(context.log.info))
          .to.deep.equal(['[opportunity-view] source=edgeDeployedUrls state=ok durationMs=25 scanMs=40']);
        // The other prerender sources never carry it.
        expect(timingLines(context.log.info).filter((line) => line.includes('scanMs=')))
          .to.have.lengthOf(1);
      });

      it('times a pre-started scan that failed as well', async () => {
        asType('prerender', 'aso');
        llmo = {};
        const gate = scanGate();
        const scan = startScan();
        clock.tick(10);
        input.preStarted = { edgeDeployedScan: scan };
        const loading = loadViewSources(context, input);
        await flush();
        clock.tick(30);
        gate.fail(new Error('private database address'));
        const result = await loading;
        expect(result.states.edgeDeployedUrls).to.equal(SOURCE_STATES.UNAVAILABLE);
        expect(edgeTiming(context.log.info))
          .to.deep.equal(['[opportunity-view] source=edgeDeployedUrls state=unavailable durationMs=30 scanMs=40']);
      });

      it('carries no scanMs when the loader ran the scan itself', async () => {
        asType('prerender', 'aso');
        llmo = {};
        const gate = scanGate();
        const loading = loadViewSources(context, input);
        await flush();
        clock.tick(40);
        gate.open([]);
        await loading;
        expect(edgeTiming(context.log.info))
          .to.deep.equal(['[opportunity-view] source=edgeDeployedUrls state=ok durationMs=40']);
      });
    });

    it('logs no timing line for a query the source rejects with a 400', async () => {
      asType('summarization', 'llmo');
      readConfig.resolves({ config: { categories: { synthetic: { name: 'Travel', region: 'US' } } } });
      input.query = { category: 'foreign-category' };
      try {
        await loadViewSources(context, input);
        expect.fail('Expected invalid category');
      } catch (error) {
        expect(error.status).to.equal(400);
      }
      expect(timingLines(context.log.info).some((line) => line.includes('source=citationsSheet')))
        .to.equal(false);
    });
  });

  /* ---- Citations for PG-migrated sites ----------------------------------------------------- */

  /*
   * The LLMO data route answers 403 for the brand-presence sheets of these sites, because that
   * data is served from Postgres. The citations source asks the same shared predicate before any
   * read, so the view reports "unavailable" instead of stale Helix counts or a verified-looking
   * zero. Authorization and filter validation run first, so a denial is still a 403 and a bad
   * filter still a 400.
   */
  describe('citations source for PG-migrated sites', () => {
    const blockedIds = [...HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS];
    const asSite = (id) => {
      input.site = { ...input.site, id };
    };
    const degradedLines = (log, source = 'citationsSheet') => log.getCalls()
      .filter(({ args }) => String(args[0]).includes('source degraded') && args[1]?.source === source);

    blockedIds.forEach((blockedId) => {
      it(`degrades the citations source and reads nothing for ${blockedId}`, async () => {
        asType('summarization', 'llmo');
        asSite(blockedId);
        citationsFixture();
        const result = await loadViewSources(context, input);
        expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
        expect(result.states.citationsOptions).to.equal(SOURCE_STATES.UNAVAILABLE);
        expect(result.values.citationsSheet).to.equal(null);
        expect(result.values.citationsOptions).to.equal(null);
        expect(query.called).to.equal(false);
        expect(readConfig.called).to.equal(false);
        // Expected degradation is not an alert: info, never warn.
        expect(degradedLines(context.log.warn)).to.have.lengthOf(0);
        const lines = degradedLines(context.log.info);
        expect(lines).to.have.lengthOf(1);
        const [message, detail] = lines[0].args;
        expect(message).to.equal('[opportunity-view] source degraded source=citationsSheet state=unavailable');
        expect(detail.reason).to.equal('pg-migrated');
        expect(detail.state).to.equal(SOURCE_STATES.UNAVAILABLE);
        expect(detail.siteId).to.equal(blockedId);
      });
    });

    it('blocks a synthetic id added to the shared Set and reads again once it is removed', async () => {
      const syntheticId = '00000000-0000-4000-8000-000000000001';
      asType('summarization', 'llmo');
      asSite(syntheticId);
      citationsFixture();
      expect((await loadViewSources(context, input)).states.citationsSheet)
        .to.equal(SOURCE_STATES.OK);
      expect(query.callCount).to.equal(3);

      query.resetHistory();
      HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.add(syntheticId);
      try {
        const blocked = await loadViewSources(context, input);
        expect(blocked.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
        expect(query.called).to.equal(false);
      } finally {
        HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.delete(syntheticId);
      }

      const reopened = await loadViewSources(context, input);
      expect(reopened.states.citationsSheet).to.equal(SOURCE_STATES.OK);
      expect(query.callCount).to.equal(3);
    });

    it('still answers 400 for an invalid category on a PG-migrated site', async () => {
      asType('summarization', 'llmo');
      asSite(blockedIds[0]);
      readConfig.resolves({ config: { categories: { synthetic: { name: 'Travel', region: 'US' } } } });
      input.query = { category: 'foreign-category' };
      try {
        await loadViewSources(context, input);
        expect.fail('Expected invalid category');
      } catch (error) {
        expect(error.status).to.equal(400);
        expect(error.parameter).to.equal('category');
      }
      expect(query.called).to.equal(false);
    });

    it('still answers 400 for an invalid citationWindow on a PG-migrated site', async () => {
      asType('summarization', 'llmo');
      asSite(blockedIds[0]);
      input.query = { citationWindow: 'bogus' };
      try {
        await loadViewSources(context, input);
        expect.fail('Expected invalid citationWindow');
      } catch (error) {
        expect(error.status).to.equal(400);
        expect(error.parameter).to.equal('citationWindow');
      }
      expect(query.called).to.equal(false);
      expect(readConfig.called).to.equal(false);
    });

    it('validates a known category first and then degrades without reading', async () => {
      asType('summarization', 'llmo');
      asSite(blockedIds[0]);
      readConfig.resolves({ config: { categories: { synthetic: { name: 'Travel', region: 'US' } } } });
      input.query = { category: 'travel' };
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(readConfig.calledOnce).to.equal(true);
      expect(query.called).to.equal(false);
    });

    it('still denies a PG-migrated site without LLMO access', async () => {
      asType('summarization', 'llmo');
      asSite(blockedIds[0]);
      hasAccess.resolves(false);
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(result.values.citationsSheet).to.equal(null);
      expect(query.called).to.equal(false);
    });

    it('still denies a PG-migrated site when the sheet route capability is missing', async () => {
      asType('summarization', 'llmo');
      asSite(blockedIds[0]);
      context.attributes.authInfo.isS2SConsumer = () => true;
      hasS2SCapability.resolves({ allowed: false, reason: 'missing-capability' });
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(result.states.citationsOptions).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(hasS2SCapability.called).to.equal(true);
      expect(query.called).to.equal(false);
      // A denial is a warning-level answer about the caller, not the expected PG degradation.
      expect(degradedLines(context.log.info)).to.have.lengthOf(0);
      expect(degradedLines(context.log.warn)).to.have.lengthOf(1);
    });

    it('does not turn a PG-migrated site with no dataFolder into unavailable', async () => {
      asType('summarization', 'llmo');
      asSite(blockedIds[0]);
      llmo = {};
      const result = await loadViewSources(context, input);
      expect(result.states.citationsSheet).to.equal(SOURCE_STATES.OK);
      expect(result.values.citationsSheet).to.be.instanceOf(Map);
      expect(result.values.citationsSheet.size).to.equal(0);
      expect(query.called).to.equal(false);
      expect(degradedLines(context.log.info)).to.have.lengthOf(0);
    });

    it('still reads the non-blocked sheets and sources for a PG-migrated site', async () => {
      asSite(blockedIds[0]);
      asType('prerender', 'llmo');
      query.resolves({ noData: true });
      const prerender = await loadViewSources(context, input);
      expect(prerender.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.OK);
      expect(query.calledOnce).to.equal(true);
      expect(query.firstCall.args[0].params.dataSource)
        .to.equal('deployed-prerender-opportunity-urls.json');
      expect(query.firstCall.args[0].params.siteId).to.equal(blockedIds[0]);

      query.resetHistory();
      asType('summarization', 'llmo');
      const summarization = await loadViewSources(context, input);
      expect(summarization.states.geoExperiments).to.equal(SOURCE_STATES.OK);
      expect(summarization.states.citationsSheet).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(query.called).to.equal(false);
    });

    it('differs from a healthy empty view only in citations, facets and warnings', async () => {
      const suggestions = [{
        id: 's-1',
        status: 'NEW',
        data: {
          url: `${BASE_URL}/guide`, title: 'Overview', summarizationText: 'A concise overview.', depthLift: 0.4,
        },
      }, {
        id: 's-2',
        status: 'NEW',
        data: {
          url: `${BASE_URL}/faq`, title: 'FAQ', summarizationText: 'Answers.', depthLift: 0.1,
        },
      }];
      const viewFor = async (siteId) => {
        asType('summarization', 'llmo');
        asSite(siteId);
        query.resolves({ noData: true });
        const { values, states } = await loadViewSources(context, input);
        return buildPageSuggestionsView({
          opportunity: { id: 'opportunity-id', type: 'summarization', updatedAt: '2026-10-05T14:40:12.000Z' },
          site: { id: siteId, baseUrl: BASE_URL },
          suggestions,
          query: input.query,
          sourceInputs: { ...values, agenticHits: new Map([['/guide', 2400], ['/faq', 50]]) },
          sourceStates: { ...states, agenticHits: 'ok' },
        });
      };
      const healthy = await viewFor(SITE_ID);
      const blocked = await viewFor(blockedIds[0]);

      expect(healthy.rows.map((row) => row.citations)).to.deep.equal([0, 0]);
      expect(blocked.rows.map((row) => row.citations)).to.deep.equal([null, null]);
      expect(blocked.warnings).to.include('citations-unavailable');
      expect(blocked).to.not.have.property('facets');
      expect(healthy.rows.some((row) => row.highImpactScore !== null)).to.equal(true);

      const without = (object, dropped) => Object.fromEntries(
        Object.entries(object).filter(([key]) => !dropped.includes(key)),
      );
      const stripped = (view) => ({
        ...without(view, ['facets', 'warnings']),
        rows: view.rows.map((row) => without(row, ['citations'])),
      });
      expect(stripped(blocked)).to.deep.equal(stripped(healthy));
    });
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

  /*
   * Without GA the records still decide which suggestions are locked in a running experiment, so
   * the source reads them and marks them as not re-classifying (`isGAExperience: false`).
   */
  it('reads the experiment records when the GA flag is false, marked as not GA', async () => {
    summarizationExperiments();
    gaFlag.resolves(false);
    context.dataAccess.GeoExperiment.allBySiteId.resolves({
      data: [experiment('IN_PROGRESS', ['a']), experiment('COMPLETED', ['b'])],
    });
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(result.values.geoExperiments).to.deep.equal({
      isGAExperience: false,
      inProgressSuggestionIds: ['a'],
      completedSuggestionIds: ['b'],
      failedOrCancelledSuggestionIds: [],
    });
    expect(context.dataAccess.GeoExperiment.allBySiteId.firstCall.args).to.deep.equal([SITE_ID]);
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

  it('evaluates summarization flags in the synthetic test environment without a deployed alias', async () => {
    summarizationExperiments();
    context.env.AWS_ENV = 'test';
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(result.values.geoExperiments.isGAExperience).to.equal(true);
    expect(gaFlag.firstCall.args[1].environment).to.deep.equal({ key: 'test', name: 'test' });
    expect(context.dataAccess.GeoExperiment.allBySiteId.calledOnce).to.equal(true);
  });

  ['local', 'preview', 'TEST', null, undefined].forEach((environment) => {
    it(`refuses non-deploy flag environment ${String(environment)} without evaluating or reading experiments`, async () => {
      summarizationExperiments();
      context.env.AWS_ENV = environment;
      const result = await loadViewSources(context, input);
      expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
      expect(result.values.geoExperiments).to.equal(null);
      expect(gaFlag.called).to.equal(false);
      expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
    });
  });

  it('reads a non-terminal status such as GENERATING_BASELINE as in progress', async () => {
    summarizationExperiments();
    gaFlag.resolves(false);
    context.dataAccess.GeoExperiment.allBySiteId.resolves({
      data: [experiment('GENERATING_BASELINE', ['a']), experiment('CANCELLED', ['b'])],
    });
    const result = await loadViewSources(context, input);
    expect(result.values.geoExperiments).to.deep.include({
      inProgressSuggestionIds: ['a'],
      failedOrCancelledSuggestionIds: ['b'],
    });
  });

  it('without GA, a failed record read falls back to the stored markers and stays healthy', async () => {
    summarizationExperiments();
    gaFlag.resolves(false);
    context.dataAccess.GeoExperiment.allBySiteId.rejects(new Error('private experiment database failure'));
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(result.values.geoExperiments).to.deep.equal({
      isGAExperience: false,
      inProgressSuggestionIds: [],
      completedSuggestionIds: [],
      failedOrCancelledSuggestionIds: [],
      recordsUnavailable: true,
    });
    const lines = context.log.warn.getCalls()
      .filter(({ args }) => args[0].includes('source=geoExperiments'));
    expect(lines).to.have.lengthOf(1);
    expect(lines[0].args[0]).to.include('fallback=stored-markers');
    expect(lines[0].args[1]).to.include({
      source: 'geoExperiments', state: SOURCE_STATES.UNAVAILABLE, type: 'summarization', siteId: SITE_ID,
    });
    const timing = context.log.info.getCalls().map(({ args }) => args[0])
      .filter((message) => String(message).startsWith('[opportunity-view] source='));
    expect(timing.find((line) => line.includes('source=geoExperiments')))
      .to.include(`state=${SOURCE_STATES.OK}`).and.include('fallback=stored-markers');
    expect(timing.filter((line) => line.includes('fallback='))).to.have.lengthOf(1);
  });

  /*
   * Every UNAVAILABLE shape the record read can fail with takes the same fallback: a malformed
   * collection, malformed suggestion IDs, a malformed state, and a thrown plain error.
   */
  [
    ['a null collection', () => ({ data: null })],
    ['a malformed suggestion ID list', () => ({ data: [experiment('IN_PROGRESS', 'a')] })],
    ['a non-identifier suggestion ID', () => ({ data: [experiment('IN_PROGRESS', ['a', 42])] })],
    ['a malformed experiment state', () => ({ data: [experiment('', ['a'])] })],
  ].forEach(([shape, collection]) => {
    it(`without GA, ${shape} falls back to the stored markers`, async () => {
      summarizationExperiments();
      gaFlag.resolves(false);
      context.dataAccess.GeoExperiment.allBySiteId.resolves(collection());
      const result = await loadViewSources(context, input);
      expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
      expect(result.values.geoExperiments).to.include({
        isGAExperience: false, recordsUnavailable: true,
      });
      expect(result.values.geoExperiments.inProgressSuggestionIds).to.deep.equal([]);
      const lines = context.log.warn.getCalls()
        .filter(({ args }) => String(args[0]).includes('fallback=stored-markers'));
      expect(lines).to.have.lengthOf(1);
    });
  });

  it('without GA, a typed denial thrown by the record read is rethrown, not a fallback', async () => {
    summarizationExperiments();
    gaFlag.resolves(false);
    const denial = Object.assign(new Error('read denied'), { sourceState: SOURCE_STATES.NOT_AUTHORIZED });
    context.dataAccess.GeoExperiment.allBySiteId.rejects(denial);
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(result.values.geoExperiments).to.equal(null);
    expect(context.log.warn.getCalls().map(({ args }) => String(args[0])))
      .to.not.satisfy((lines) => lines.some((line) => line.includes('fallback=')));
  });

  [
    ['site access is denied', () => hasAccess.resolves(false)],
    ['an entitlement is missing', () => hasAccess.rejects(new EntitlementDenialError('Missing entitlement'))],
    ['native FACS denies the route', () => {
      context.attributes.authInfo.hasFacsPermission = () => false;
    }],
  ].forEach(([reason, deny]) => {
    it(`without GA, a denied record read still fails the source closed when ${reason}`, async () => {
      summarizationExperiments();
      gaFlag.resolves(false);
      deny();
      const result = await loadViewSources(context, input);
      expect(result.states.geoExperiments).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
      expect(result.values.geoExperiments).to.equal(null);
      expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
      expect(context.log.warn.getCalls().map(({ args }) => String(args[0])))
        .to.not.satisfy((lines) => lines.some((line) => line.includes('fallback=')));
    });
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

  /* ---- Prerender experiments source -------------------------------------------------------- */

  /*
   * Prerender reads the site's experiments with no feature flag: the app lists them for every
   * prerender opportunity and reconciles its rows against them. The GA flag belongs to
   * summarization alone, so a prerender read needs neither the flag nor a flag context.
   */
  function prerenderExperiments() {
    asType('prerender', 'llmo');
    llmo = {};
    input.suggestions = ['a', 'b', 'c', 'd'].map((id) => ({ id, status: 'NEW', data: { url: `${BASE_URL}/${id}` } }));
  }

  it('reads the experiments of a prerender opportunity without evaluating the GA flag', async () => {
    prerenderExperiments();
    gaFlag.resolves(false);
    context.dataAccess.GeoExperiment.allBySiteId.resolves({
      data: [
        experiment('IN_PROGRESS', ['a']),
        experiment('COMPLETED', ['b', 'b']),
        experiment('FAILED', ['c']),
        experiment('CANCELLED', ['d', 'not-in-feed']),
        experiment('IN_PROGRESS', ['foreign-id'], 'other-opportunity'),
      ],
    });
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(result.values.geoExperiments).to.deep.equal({
      isGAExperience: true,
      inProgressSuggestionIds: ['a'],
      completedSuggestionIds: ['b'],
      failedOrCancelledSuggestionIds: ['c', 'd'],
    });
    expect(gaFlag.called).to.equal(false);
    expect(context.dataAccess.GeoExperiment.allBySiteId.firstCall.args).to.deep.equal([SITE_ID]);
  });

  it('reads prerender experiments for a caller with no tenant, which summarization cannot flag-evaluate', async () => {
    // A service-to-service identity carries no tenant. The flag context summarization needs
    // requires exactly one, so it reports unavailable; prerender never builds that context.
    context.attributes.authInfo.isS2SConsumer = () => true;
    context.attributes.authInfo.getTenantIds = () => [];
    context.dataAccess.GeoExperiment.allBySiteId.resolves({ data: [experiment('IN_PROGRESS', ['a'])] });
    summarizationExperiments();
    expect((await loadViewSources(context, input)).states.geoExperiments)
      .to.equal(SOURCE_STATES.UNAVAILABLE);
    prerenderExperiments();
    const result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.OK);
    expect(result.values.geoExperiments.inProgressSuggestionIds).to.deep.equal(['a']);
    expect(gaFlag.called).to.equal(false);
  });

  it('fails a prerender experiments read failure open, and a denial closed', async () => {
    prerenderExperiments();
    const empty = {
      isGAExperience: true,
      inProgressSuggestionIds: [],
      completedSuggestionIds: [],
      failedOrCancelledSuggestionIds: [],
    };
    context.dataAccess.GeoExperiment.allBySiteId.rejects(new Error('private experiment database failure'));
    let result = await loadViewSources(context, input);
    // The state stays `unavailable`, so the view keeps its warning; the value is the empty input.
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.values.geoExperiments).to.deep.equal(empty);
    // The other stored sources are read on their own.
    expect(result.states.deployedPrerenderUrls).to.equal(SOURCE_STATES.OK);
    context.dataAccess.GeoExperiment.allBySiteId.resolves({ data: null });
    result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.UNAVAILABLE);
    expect(result.values.geoExperiments).to.deep.equal(empty);

    context.dataAccess.GeoExperiment.allBySiteId.resetHistory();
    hasAccess.resolves(false);
    result = await loadViewSources(context, input);
    expect(result.states.geoExperiments).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
    expect(result.values.geoExperiments).to.equal(null);
    expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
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
    expect(prerender.states.geoExperiments).to.equal(SOURCE_STATES.NOT_AUTHORIZED);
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
    ['a missing trial identity', () => new EntitlementDenialError('Missing trial identity for organization')],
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
  describe('authorizeViewSources (LLMO-8464)', () => {
    const { OK, NOT_AUTHORIZED, UNAVAILABLE } = SOURCE_STATES;
    const PRERENDER_SOURCES = [
      'deployedPrerenderUrls', 'edgeDeployedUrls', 'geoExperiments', 'prerenderStatus',
    ];
    const sorted = (states) => Object.fromEntries(Object.entries(states).sort());

    it('runs every prerender source\'s authorization and reads nothing', async () => {
      asType('prerender');
      const states = await authorizeViewSources(context, input);
      expect(sorted(states))
        .to.deep.equal(Object.fromEntries(PRERENDER_SOURCES.map((id) => [id, OK])));
      // Site access once per source, the sheet's with the LLMO entitlement.
      expect(hasAccess.callCount).to.equal(4);
      expect(hasAccess.getCalls().filter((call) => call.args[2] === 'LLMO')).to.have.length(1);
      expect(context.s3.s3Client.send.called).to.equal(false);
      expect(query.called).to.equal(false);
      expect(context.dataAccess.Opportunity.allBySiteId.called).to.equal(false);
      expect(context.dataAccess.GeoExperiment.allBySiteId.called).to.equal(false);
      expect(context.log.warn.called).to.equal(false);
    });

    it('reports a missing LLMO entitlement as a denial of the deployed-prerender sheet alone', async () => {
      asType('prerender');
      hasAccess.callsFake(async (_site, _scope, product) => {
        if (product === 'LLMO') {
          throw new EntitlementDenialError('Missing entitlement');
        }
        return true;
      });
      const states = await authorizeViewSources(context, input);
      expect(states.deployedPrerenderUrls).to.equal(NOT_AUTHORIZED);
      expect([states.edgeDeployedUrls, states.prerenderStatus, states.geoExperiments])
        .to.deep.equal([OK, OK, OK]);
      expect(context.log.warn.calledWithMatch(
        '[opportunity-view] source access check failed source=deployedPrerenderUrls state=not-authorized',
      )).to.equal(true);
    });

    it('denies every source on a site access or S2S capability denial, and reports a failed lookup as an outage', async () => {
      asType('prerender');
      hasAccess.resolves(false);
      expect(Object.values(await authorizeViewSources(context, input)))
        .to.deep.equal(Array(4).fill(NOT_AUTHORIZED));

      hasAccess.resolves(true);
      context.attributes.authInfo.isS2SConsumer = () => true;
      hasS2SCapability.resolves({ allowed: false });
      expect(Object.values(await authorizeViewSources(context, input)))
        .to.deep.equal(Array(4).fill(NOT_AUTHORIZED));

      delete context.attributes.authInfo.isS2SConsumer;
      hasAccess.callsFake(async (_site, _scope, product) => {
        if (product === 'LLMO') {
          throw new Error('Missing entitlement lookup failed: connection reset');
        }
        return true;
      });
      const outage = await authorizeViewSources(context, input);
      expect(outage.deployedPrerenderUrls).to.equal(UNAVAILABLE);
    });

    it('checks nothing for a type without stored sources and refuses a type it cannot check', async () => {
      asType('generic-opportunity');
      expect(await authorizeViewSources(context, input)).to.deep.equal({});
      expect(await authorizeViewSources(context)).to.deep.equal({});
      asType('summarization');
      await expect(authorizeViewSources(context, input))
        .to.be.rejectedWith('No access check for source: citationsSheet');
      expect(hasAccess.called).to.equal(false);
    });
  });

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
    // The prerender sources fail side by side (the scrape status read fails here too), and the
    // order of their lines is not a contract, so pick the one under test by its source.
    const [line, detail] = context.log.warn.getCalls().map((call) => call.args)
      .find(([message]) => String(message).includes('source degraded source=edgeDeployedUrls'));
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

  it('reads a null or absent RPC payload as no matching rows', async () => {
    for (const reply of [{ data: null }, {}]) {
      input.agentic = agentic(sandbox.stub().resolves(reply));
      // eslint-disable-next-line no-await-in-loop
      const result = await loadAgenticHits(context, input, [`${BASE_URL}/a`]);
      expect(result.state).to.equal(SOURCE_STATES.OK);
      expect(result.value.size).to.equal(0);
    }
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
  /* ---- Bounded concurrency of the hits batches --------------------------------------------- */

  /*
   * The lookup is one RPC per 2,000 URLs. Up to three run at once, and the outcome must be what a
   * one-at-a-time loop would have produced: the same value, the same row order, and, when batches
   * fail, the state of the FIRST failed batch in batch order (not of whichever failed first in
   * time), because that state picks the warning the view carries.
   */
  describe('agentic hits batches', () => {
    const BATCH = 2000;
    const OUTCOMES = ['ok', 'thrown', 'denied', 'error', 'malformed'];
    const batchRows = (batch) => [
      { url_path: '/dup', total_hits: (batch + 1) * 10 },
      { url_path: `/only${batch}`, total_hits: batch + 1 },
    ];
    /** `count` distinct URLs whose sorted position is their number, so batch k holds k*2000... */
    const urlsFor = (count) => Array.from({ length: count }, (_, i) => `${BASE_URL}/p${String(i).padStart(5, '0')}`);
    const batchOf = (args) => Math.floor(Number(args.p_urls[0].url_path.slice(2)) / BATCH);
    const respond = (outcome, batch) => {
      switch (outcome) {
        case 'ok':
          return { data: batchRows(batch) };
        case 'denied':
          return { error: { code: '42501' }, status: 403 };
        case 'error':
          return { error: { code: 'XX000' }, status: 500 };
        case 'unexpected': {
          // Reading the row throws: neither a failed RPC nor a malformed row, so not classified.
          const data = [];
          Object.defineProperty(data, 0, {
            enumerable: true,
            get: () => {
              throw new TypeError('private unexpected failure');
            },
          });
          return { data };
        }
        default:
          return { data: [{ url_path: '/x', total_hits: -1 }] };
      }
    };

    /**
     * An RPC whose every call waits for the test. `calls` maps a batch number to its gate; `peak`
     * is the most calls that were ever in flight together.
     */
    function gatedRpc() {
      const gate = {
        calls: new Map(), started: [], inFlight: 0, peak: 0,
      };
      gate.rpc = sandbox.stub().callsFake((name, args) => new Promise((resolve, reject) => {
        const batch = batchOf(args);
        gate.started.push(batch);
        gate.inFlight += 1;
        gate.peak = Math.max(gate.peak, gate.inFlight);
        gate.calls.set(batch, {
          settle: (outcome) => {
            gate.inFlight -= 1;
            if (outcome === 'thrown') {
              reject(new Error('private transport failure'));
            } else {
              resolve(respond(outcome, batch));
            }
          },
        });
      }));
      input.agentic = agentic(gate.rpc);
      return gate;
    }
    /** Wait until the lookup has started `count` batches (it authorizes before the first). */
    async function untilStarted(gate, count) {
      for (let i = 0; i < 2000 && gate.started.length < count; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await flush();
      }
      expect(gate.started).to.have.lengthOf(count);
    }
    const permutations = (list) => (list.length <= 1 ? [list] : list.flatMap((item, i) => (
      permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [item, ...rest])
    )));

    it('merges batches in batch order whatever the completion order (the last batch\'s row wins)', async () => {
      for (const order of [[0, 1, 2], [2, 1, 0], [1, 2, 0]]) {
        const gate = gatedRpc();
        const loading = loadAgenticHits(context, input, urlsFor(2 * BATCH + 500));
        // eslint-disable-next-line no-await-in-loop
        await untilStarted(gate, 3);
        order.forEach((batch) => gate.calls.get(batch).settle('ok'));
        // eslint-disable-next-line no-await-in-loop
        const result = await loading;
        expect(result.state, order.join()).to.equal(SOURCE_STATES.OK);
        // The same key from all three batches resolves to the last batch's count, and the map is
        // in batch order, as if the batches had been read one after the other.
        expect(result.value.get('/dup'), order.join()).to.equal(30);
        expect([...result.value], order.join()).to.deep.equal([
          ['/dup', 30], ['/only0', 1], ['/only1', 2], ['/only2', 3],
        ]);
      }
    });

    it('never runs more than 3 RPCs at once', async () => {
      const gate = gatedRpc();
      // Six batches: 5 full ones and a single URL.
      const loading = loadAgenticHits(context, input, urlsFor(5 * BATCH + 1));
      await untilStarted(gate, 3);
      expect(gate.inFlight).to.equal(3);
      // Each batch that finishes lets the next one start, so the width stays at three.
      const finished = new Set();
      while (finished.size < 6) {
        const batch = gate.started.find((candidate) => !finished.has(candidate));
        finished.add(batch);
        gate.calls.get(batch).settle('ok');
        // eslint-disable-next-line no-await-in-loop
        await flush();
        // eslint-disable-next-line no-await-in-loop
        await flush();
      }
      const result = await loading;
      expect(result.state).to.equal(SOURCE_STATES.OK);
      expect(gate.started).to.have.members([0, 1, 2, 3, 4, 5]);
      expect(gate.peak).to.equal(3);
    });

    it('stops starting batches after a failure', async () => {
      const gate = gatedRpc();
      const loading = loadAgenticHits(context, input, urlsFor(5 * BATCH + 1));
      await untilStarted(gate, 3);
      gate.calls.get(1).settle('error');
      await flush();
      await flush();
      gate.calls.get(0).settle('ok');
      gate.calls.get(2).settle('ok');
      const result = await loading;
      expect(result).to.deep.equal({ value: null, state: SOURCE_STATES.UNAVAILABLE });
      // Batches 3-5 never started, and the in-flight ones were allowed to finish.
      expect(gate.started).to.deep.equal([0, 1, 2]);
      expect(gate.inFlight).to.equal(0);
    });

    it('returns the first failed batch in batch order, not the first to fail', async () => {
      const arrangements = [
        // Batch 0 threw and batch 1 was denied: UNAVAILABLE in both orders of arrival.
        { outcomes: ['thrown', 'denied', 'ok'], order: [1, 0, 2], state: SOURCE_STATES.UNAVAILABLE },
        { outcomes: ['thrown', 'denied', 'ok'], order: [0, 1, 2], state: SOURCE_STATES.UNAVAILABLE },
        // Batch 0 ok, batch 1 denied, batch 2 threw (and settled first): NOT_AUTHORIZED.
        { outcomes: ['ok', 'denied', 'thrown'], order: [2, 1, 0], state: SOURCE_STATES.NOT_AUTHORIZED },
        { outcomes: ['ok', 'denied', 'thrown'], order: [0, 1, 2], state: SOURCE_STATES.NOT_AUTHORIZED },
      ];
      for (const { outcomes, order, state } of arrangements) {
        const gate = gatedRpc();
        const loading = loadAgenticHits(context, input, urlsFor(2 * BATCH + 1));
        // eslint-disable-next-line no-await-in-loop
        await untilStarted(gate, 3);
        order.forEach((batch) => gate.calls.get(batch).settle(outcomes[batch]));
        // eslint-disable-next-line no-await-in-loop
        const result = await loading;
        expect(result, `${outcomes} ${order}`).to.deep.equal({ value: null, state });
      }
    });

    it('lets an unexpected error escape unclassified, and only when no lower batch failed', async () => {
      const arrangements = [
        { outcomes: ['ok', 'unexpected', 'denied'], order: [2, 1, 0], escapes: true },
        { outcomes: ['ok', 'unexpected', 'ok'], order: [0, 1, 2], escapes: true },
        // A classified failure in a lower batch is what a one-at-a-time loop reached first.
        { outcomes: ['thrown', 'unexpected', 'ok'], order: [1, 0, 2], escapes: false },
      ];
      for (const { outcomes, order, escapes } of arrangements) {
        const gate = gatedRpc();
        const loading = loadAgenticHits(context, input, urlsFor(2 * BATCH + 1));
        // eslint-disable-next-line no-await-in-loop
        await untilStarted(gate, 3);
        order.forEach((batch) => gate.calls.get(batch).settle(outcomes[batch]));
        // eslint-disable-next-line no-await-in-loop
        const outcome = await loading.then((value) => ({ value }), (error) => ({ error }));
        if (escapes) {
          expect(outcome.error?.message, `${outcomes}`).to.equal('private unexpected failure');
        } else {
          expect(outcome.value, `${outcomes}`).to.deep.equal({ value: null, state: SOURCE_STATES.UNAVAILABLE });
        }
      }
    });

    it('matches the serial reference for every combination of batch outcomes and completion orders', async function exhaustive() {
      this.timeout(120000);
      /*
       * The loop this replaced, kept as the oracle: batches one at a time, the first failed batch
       * ends the lookup with its state, and later rows overwrite earlier ones.
       */
      const serialReference = (outcomes) => {
        const lookup = new Map();
        for (const [batch, outcome] of outcomes.entries()) {
          if (outcome === 'thrown' || outcome === 'error' || outcome === 'malformed') {
            return { value: null, state: SOURCE_STATES.UNAVAILABLE };
          }
          if (outcome === 'denied') {
            return { value: null, state: SOURCE_STATES.NOT_AUTHORIZED };
          }
          batchRows(batch).forEach((row) => lookup.set(row.url_path, row.total_hits));
        }
        return { value: [...lookup], state: SOURCE_STATES.OK };
      };
      const urls = urlsFor(2 * BATCH + 1);
      const orders = permutations([0, 1, 2]);
      let combinations = 0;
      for (const first of OUTCOMES) {
        for (const second of OUTCOMES) {
          for (const third of OUTCOMES) {
            const outcomes = [first, second, third];
            for (const order of orders) {
              const gate = gatedRpc();
              const loading = loadAgenticHits(context, input, urls);
              // eslint-disable-next-line no-await-in-loop
              await untilStarted(gate, 3);
              order.forEach((batch) => gate.calls.get(batch).settle(outcomes[batch]));
              // eslint-disable-next-line no-await-in-loop
              const result = await loading;
              const expected = serialReference(outcomes);
              const actual = { value: result.value && [...result.value], state: result.state };
              expect(actual, `${outcomes} settling ${order}`).to.deep.equal(expected);
              combinations += 1;
            }
          }
        }
      }
      expect(combinations).to.equal(OUTCOMES.length ** 3 * orders.length);
    });
  });
});
