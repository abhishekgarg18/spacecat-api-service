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
 * Final all-family integration for GET /sites/:siteId/opportunity-views/:opportunityId.
 *
 * Scope: the controller's dispatch, per-family suggestion-status reads, native source wiring and
 * source-state -> HTTP mapping across every lean view family. The narrative and competitor families
 * are owned by opportunity-view.test.js / opportunity-view-competitor.test.js and the installed
 * FACS route golden is owned there too; this file does not duplicate them.
 *
 * Mocks ONLY the impure boundaries: sources.js (loadViewSources / loadAgenticHits) and native
 * access control. The pure builders run for
 * real so every 200 body is validated against the frozen LeanOpportunity* schemas, and no body may
 * leak a private input field.
 */

import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { expect } from 'chai';
import sinon from 'sinon';
import esmock from 'esmock';
import yaml from 'js-yaml';

const SITE_ID = '33333333-3333-4333-b333-333333333333';
const OPPORTUNITY_ID = 'a6111111-1111-4111-b111-111111111111';
const OTHER_ID = 'a6222222-2222-4222-a222-222222222222';

const STATUS_FIELDS = ['id', 'siteId', 'auditId', 'runbook', 'type', 'data', 'origin', 'title',
  'description', 'guidance', 'tags', 'status', 'createdAt', 'updatedAt', 'updatedBy', 'lastAuditedAt'];

function opportunityEntity(record) {
  return Object.fromEntries(STATUS_FIELDS
    .map((key) => [`get${key[0].toUpperCase()}${key.slice(1)}`, () => record[key]]));
}

function suggestionEntity({
  id, opportunityId = OPPORTUNITY_ID, status = 'NEW', data = {}, updatedAt = '2026-10-05T14:40:12.000Z',
  rank = 0, createdAt = '2026-10-05T14:40:12.000Z',
}) {
  return {
    getId: () => id,
    getOpportunityId: () => opportunityId,
    getStatus: () => status,
    getData: () => data,
    getUpdatedAt: () => updatedAt,
    /*
     * `rank` is a required Suggestion attribute and `createdAt` comes from the base schema, so
     * the real entity always answers both. Two families project them per row, and the controller
     * reads them for every family, so a stub that omits them fails closed with a 503 instead of
     * reporting the missing getter.
     */
    getRank: () => rank,
    getCreatedAt: () => createdAt,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Per-family fixtures: a minimal stored opportunity + suggestions + native source return that */
/* the REAL builder projects into a schema-valid body. Not 200 stubs - each exercises its      */
/* builder. Validated independently against the lean schemas in the fixture-soundness block.   */
/* ------------------------------------------------------------------------------------------ */

const AGENTIC_TYPES = ['llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx'];
const CITED_TYPES = ['reddit-analysis', 'youtube-analysis', 'cited-analysis'];
const PAGE_DEFAULT_TYPES = ['faq', 'headings', 'missing-structured-data',
  'semantic-value-visibility', 'multimedia-video', 'generic-autofix-edge', 'toc', 'readability'];
const PAGE_IN_PROGRESS_TYPES = ['meta-tags', 'content-freshness'];

/*
 * Restated as a literal on purpose, so widening the production set is a visible change here rather
 * than a silent one. PENDING_VALIDATION sits beside NEW: it is an open suggestion awaiting
 * validation, which the client counts as current.
 */
const DEFAULT_STATUSES = ['NEW', 'PENDING_VALIDATION', 'SKIPPED', 'FIXED'];

const citedDashboard = () => ({
  version: '1',
  date: { start: '2026-09-01', end: '2026-09-30' },
  configuration: { brand: { name: 'Acme', domain: 'acme.example' }, telemetry: 'PRIVATE' },
  analytics: {
    performance: {
      processing: { content: { itemsAnalyzed: 1 }, comments: { itemsAnalyzed: 1 } },
      mentions: {},
      sentiment: {},
      insights: {},
    },
  },
});

const wikipediaAnalysis = () => ({
  company: 'Acme',
  companyWebsite: 'https://acme.test',
  wikipediaUrl: 'https://en.wikipedia.org/wiki/Acme',
  citationCount: 30,
  sectionCount: 8,
  contentLengthWords: 4000,
  suggestions: [],
  telemetry: 'PRIVATE',
});

/**
 * Family descriptor:
 *   types        - opportunity types dispatched to this builder
 *   schema       - family LeanOpportunity*View schema name
 *   alsoRoot     - also validate against LeanOpportunityView (false only for Agentic)
 *   read         - 'all' (allByOpportunityId once) | 'statuses' (per-status reads) | 'none'
 *   statuses     - the status set read when read === 'statuses'
 *   usesHits     - loadAgenticHits is invoked (page + prerender traffic collectors)
 *   extras       - loadViewSources `values` (and matching 'ok' states) the family consumes
 *   data()       - stored opportunity.data
 *   suggestions()- raw visible suggestions (NEW unless noted)
 */
const FAMILIES = {
  agentic: {
    types: AGENTIC_TYPES,
    schema: 'LeanOpportunityAgenticView',
    alsoRoot: false,
    read: 'all',
    usesHits: false,
    extras: null,
    data: () => ({ privatePrompt: 'PRIVATE' }),
    suggestions: () => [{
      id: 's-agentic',
      status: 'NEW',
      data: {
        url: 'https://example.test/a', category: 'homepage', countryCode: 'GLOBAL', history: [],
      },
    }],
  },
  cited: {
    types: CITED_TYPES,
    schema: 'LeanOpportunityCitedView',
    alsoRoot: true,
    read: 'statuses',
    statuses: DEFAULT_STATUSES,
    usesHits: false,
    extras: null,
    data: () => ({ dashboard: citedDashboard() }),
    suggestions: () => [],
  },
  wikipedia: {
    types: ['wikipedia-analysis'],
    schema: 'LeanOpportunityWikipediaView',
    alsoRoot: true,
    read: 'statuses',
    statuses: DEFAULT_STATUSES,
    usesHits: false,
    extras: null,
    data: () => ({ fullAnalysis: wikipediaAnalysis(), i18n: 'PRIVATE' }),
    suggestions: () => [],
  },
  robots: {
    types: ['llm-blocked'],
    schema: 'LeanOpportunityRobotsView',
    alsoRoot: true,
    read: 'all',
    usesHits: false,
    extras: null,
    data: () => ({ fullRobots: 'User-agent: *\nDisallow: /x', numProcessedUrls: 200, privatePrompt: 'PRIVATE' }),
    suggestions: () => [{
      id: 's-robots',
      status: 'NEW',
      data: { lineNumber: 6, affectedUserAgents: ['GPTBot/1.0'], items: [{ url: 'https://ex.com/a', agent: 'GPTBot/1.0' }] },
    }],
  },
  prerender: {
    types: ['prerender'],
    schema: 'LeanOpportunityPrerenderView',
    alsoRoot: true,
    read: 'all',
    usesHits: true,
    extras: () => ({
      edgeDeployedUrls: new Map(), deployedPrerenderUrls: new Map(), prerenderStatus: { pages: [] },
    }),
    data: () => ({ scrapeForbidden: false, privatePrompt: 'PRIVATE' }),
    suggestions: () => [],
  },
  infoGain: {
    types: ['info-gain'],
    schema: 'LeanOpportunityInfoGainView',
    alsoRoot: true,
    read: 'none',
    usesHits: false,
    extras: null,
    data: () => ({ suggestions: [], brandOverview: {}, privatePrompt: 'PRIVATE' }),
    suggestions: () => [],
  },
  page: {
    types: PAGE_DEFAULT_TYPES,
    schema: 'LeanOpportunityPageView',
    alsoRoot: true,
    read: 'statuses',
    statuses: DEFAULT_STATUSES,
    usesHits: true,
    extras: null,
    data: () => ({ privatePrompt: 'PRIVATE' }),
    suggestions: () => [],
  },
  pageInProgress: {
    types: PAGE_IN_PROGRESS_TYPES,
    schema: 'LeanOpportunityPageView',
    alsoRoot: true,
    read: 'statuses',
    statuses: [...DEFAULT_STATUSES, 'IN_PROGRESS'],
    usesHits: true,
    extras: null,
    data: () => ({ privatePrompt: 'PRIVATE' }),
    suggestions: () => [],
  },
  summarization: {
    types: ['summarization'],
    schema: 'LeanOpportunityPageView',
    alsoRoot: true,
    read: 'statuses',
    statuses: DEFAULT_STATUSES,
    usesHits: true,
    extras: () => ({
      // Exactly what `loadViewSources` delivers for this source: the citations map, and its facet
      // options as a SIBLING input rather than a property of the map.
      citationsSheet: new Map(),
      citationsOptions: {
        platform: [{ value: 'openai' }],
        category: [{ value: 'product' }],
        region: [{ value: 'us' }],
        channel: [{ value: 'web' }],
      },
      geoExperiments: {
        isGAExperience: false,
        inProgressSuggestionIds: [],
        completedSuggestionIds: [],
        failedOrCancelledSuggestionIds: [],
      },
    }),
    data: () => ({ privatePrompt: 'PRIVATE' }),
    suggestions: () => [],
  },
  commercePage: {
    types: ['commerce-product-page-enrichment'],
    schema: 'LeanOpportunityPageView',
    alsoRoot: true,
    read: 'statuses',
    statuses: [...DEFAULT_STATUSES, 'OUTDATED'],
    usesHits: true,
    extras: () => ({ commerceConfig: {} }),
    data: () => ({ privatePrompt: 'PRIVATE' }),
    suggestions: () => [],
  },
  commerceCatalog: {
    types: ['commerce-product-catalog-enrichment'],
    schema: 'LeanOpportunityPageView',
    alsoRoot: true,
    read: 'statuses',
    statuses: [...DEFAULT_STATUSES, 'IN_PROGRESS', 'OUTDATED'],
    usesHits: true,
    extras: () => ({ commerceConfig: {} }),
    data: () => ({ privatePrompt: 'PRIVATE' }),
    suggestions: () => [],
  },
};

const FAMILY_BY_TYPE = new Map();
Object.values(FAMILIES).forEach((family) => family.types
  .forEach((type) => FAMILY_BY_TYPE.set(type, family)));
const ALL_TYPES = [...FAMILY_BY_TYPE.keys()];

describe('Opportunities Controller: lean view family dispatch', function () {
  this.timeout(60000);
  let Controller;
  let validators;
  let rootValidator;
  let sandbox;
  let context;
  let record;
  let acl;
  let suggestionScope;
  let loadViewSources;
  let loadAgenticHits;
  let controller;

  before(async () => {
    const schemas = yaml.load(readFileSync(new URL('../../docs/openapi/schemas.yaml', import.meta.url), 'utf8'));
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats(ajv);
    ajv.addSchema(Object.fromEntries(Object.entries(schemas)
      .filter(([name]) => name.startsWith('Lean'))), 'lean');
    rootValidator = ajv.compile({ $ref: 'lean#/LeanOpportunityView' });
    validators = new Map();
    Object.values(FAMILIES).forEach((family) => {
      if (!validators.has(family.schema)) {
        validators.set(family.schema, ajv.compile({ $ref: `lean#/${family.schema}` }));
      }
    });

    Controller = (await esmock('../../src/controllers/opportunity-view.js', {
      '../../src/support/access-control-util.js': { default: { fromContext: () => acl } },
      '../../src/support/opportunity-view/sources.js': {
        loadViewSources: (...args) => loadViewSources(...args),
        loadAgenticHits: (...args) => loadAgenticHits(...args),
        assertSuggestionFeedScope: (...args) => suggestionScope(...args),
        SOURCE_STATES: Object.freeze({ OK: 'ok', UNAVAILABLE: 'unavailable', NOT_AUTHORIZED: 'not-authorized' }),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    acl = {
      hasAccess: sandbox.stub().resolves(true), hasAdminAccess: sandbox.stub().returns(false),
    };
    suggestionScope = sandbox.stub().resolves();
    loadViewSources = sandbox.stub().resolves({ values: {}, states: {} });
    loadAgenticHits = sandbox.stub().resolves({ value: new Map(), state: 'ok' });
    record = {
      id: OPPORTUNITY_ID,
      siteId: SITE_ID,
      type: 'faq',
      data: {},
      title: 'Stored title',
      description: 'Stored description',
      guidance: { recommendation: 'Original', privatePrompt: 'PRIVATE' },
      tags: ['content'],
      updatedBy: 'PRIVATE',
      runbook: 'PRIVATE',
      status: 'NEW',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
    };
    const opportunity = opportunityEntity(record);
    opportunity.save = sandbox.stub().resolves();
    context = {
      params: { siteId: SITE_ID, opportunityId: OPPORTUNITY_ID },
      data: {},
      pathInfo: {
        method: 'GET',
        suffix: `/sites/${SITE_ID}/opportunity-views/${OPPORTUNITY_ID}`,
        headers: { 'x-product': 'LLMO', 'x-client-type': 'llmo-ui' },
      },
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      dataAccess: {
        Site: { findById: sandbox.stub().resolves({ getOrganizationId: () => 'org-1' }) },
        Opportunity: { findById: sandbox.stub().resolves(opportunity), create: sandbox.stub() },
        Suggestion: {
          allByOpportunityId: sandbox.stub().resolves([]),
          allByOpportunityIdAndStatus: sandbox.stub().resolves([]),
          create: sandbox.stub(),
        },
      },
    };
    controller = Controller(context);
  });

  afterEach(() => {
    expect(context.dataAccess.Opportunity.create.called).to.equal(false);
    expect(context.dataAccess.Suggestion.create.called).to.equal(false);
    sandbox.restore();
  });

  const get = () => controller.getView(context);

  /** Stored stubs for `type`: opportunity data, visible suggestions and native source return. */
  function arrangeFamily(type, { suggestions, extras } = {}) {
    const family = FAMILY_BY_TYPE.get(type);
    record.type = type;
    record.data = family.data();
    const rows = (suggestions ?? family.suggestions())
      .map((row) => suggestionEntity({ opportunityId: OPPORTUNITY_ID, ...row }));
    if (family.read === 'all') {
      context.dataAccess.Suggestion.allByOpportunityId.resolves(rows);
    } else if (family.read === 'statuses') {
      family.statuses.forEach((status) => context.dataAccess.Suggestion.allByOpportunityIdAndStatus
        .withArgs(OPPORTUNITY_ID, status).resolves(rows.filter((s) => s.getStatus() === status)));
    }
    const values = (extras ?? family.extras?.()) ?? {};
    loadViewSources.resolves({
      values,
      states: Object.fromEntries(Object.keys(values).map((id) => [id, 'ok'])),
    });
    return family;
  }

  function validateBody(family, body) {
    const familyValidator = validators.get(family.schema);
    expect(familyValidator(body), JSON.stringify(familyValidator.errors)).to.equal(true);
    if (family.alsoRoot) {
      expect(rootValidator(body), JSON.stringify(rootValidator.errors)).to.equal(true);
    }
    expect(JSON.stringify(body)).to.not.include('PRIVATE');
  }

  describe('every family type dispatches to a schema-valid 200 body', () => {
    ALL_TYPES.forEach((type) => {
      it(`dispatches ${type}`, async () => {
        const family = arrangeFamily(type);
        const response = await get();
        expect(response.status, type).to.equal(200);
        expect(response.headers.get('cache-control')).to.equal('no-store');
        const body = await response.json();
        expect(body.type).to.equal(type === 'llm-blocked' ? 'llm-blocked' : type);
        expect(body.opportunityId).to.equal(OPPORTUNITY_ID);
        validateBody(family, body);
      });
    });
  });

  describe('per-family suggestion-status reads', () => {
    const readLabel = (family) => {
      if (family.read === 'all') {
        return 'all statuses once';
      }
      return family.read === 'none' ? 'no suggestions' : family.statuses.join('/');
    };
    ALL_TYPES.forEach((type) => {
      const family = FAMILY_BY_TYPE.get(type);
      it(`${type} reads ${readLabel(family)}`, async () => {
        arrangeFamily(type);
        await get();
        const { allByOpportunityId, allByOpportunityIdAndStatus } = context.dataAccess.Suggestion;
        if (family.read === 'all') {
          expect(allByOpportunityId.calledOnceWithExactly(OPPORTUNITY_ID)).to.equal(true);
          expect(allByOpportunityIdAndStatus.called).to.equal(false);
        } else if (family.read === 'none') {
          expect(allByOpportunityId.called).to.equal(false);
          expect(allByOpportunityIdAndStatus.called).to.equal(false);
        } else {
          expect(allByOpportunityId.called).to.equal(false);
          expect(allByOpportunityIdAndStatus.args.map(([, status]) => status))
            .to.have.members(family.statuses);
          expect(allByOpportunityIdAndStatus.args).to.have.lengthOf(family.statuses.length);
        }
      });
    });
  });

  describe('info-gain is report-only', () => {
    it('reads no suggestions and no sources', async () => {
      arrangeFamily('info-gain');
      const response = await get();
      expect(response.status).to.equal(200);
      expect(context.dataAccess.Suggestion.allByOpportunityId.called).to.equal(false);
      expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
      expect(loadViewSources.called).to.equal(false);
      expect(loadAgenticHits.called).to.equal(false);
      // It projects no suggestion rows, so it stays on `opportunity:read` alone: asserting the
      // suggestions route here would deny a caller a report it is entitled to.
      expect(suggestionScope.called).to.equal(false);
    });
  });

  describe('native source loaders run only after the feed is read', () => {
    it('prerender loads extras and traffic hits after the authorized suggestion set is known', async () => {
      const rows = [suggestionEntity({
        id: 's-pre',
        status: 'NEW',
        data: {
          url: 'https://www.example.com/p', wordCountBefore: 100, wordCountAfter: 500, contentGainRatio: 5,
        },
      })];
      context.dataAccess.Suggestion.allByOpportunityId.resolves(rows);
      arrangeFamily('prerender', {
        suggestions: [{
          id: 's-pre',
          status: 'NEW',
          data: {
            url: 'https://www.example.com/p', wordCountBefore: 100, wordCountAfter: 500, contentGainRatio: 5,
          },
        }],
      });
      context.dataAccess.Suggestion.allByOpportunityId.resolves(rows);
      const response = await get();
      expect(response.status).to.equal(200);
      expect(context.dataAccess.Suggestion.allByOpportunityId
        .calledBefore(loadViewSources)).to.equal(true);
      expect(loadViewSources.calledBefore(loadAgenticHits)).to.equal(true);
    });
  });

  describe('source-state to HTTP mapping', () => {
    /*
     * A stored-source OUTAGE degrades the view rather than failing it: the builder nulls the
     * fields that source fed and names it in `warnings`. Fail-closing on an outage made every
     * code the builders emit, and the published schema documents, unreachable.
     */
    it('a stored-source outage degrades the view to a partial 200 with its warning code', async () => {
      arrangeFamily('prerender');
      loadViewSources.resolves({
        values: {
          edgeDeployedUrls: null, deployedPrerenderUrls: new Map(), prerenderStatus: { pages: [] },
        },
        states: { edgeDeployedUrls: 'unavailable', deployedPrerenderUrls: 'ok', prerenderStatus: 'ok' },
      });
      const response = await get();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.warnings).to.deep.equal(['edge-deployment-unavailable']);
      // The dependent classification is unknown, never a guessed "not deployed".
      expect(body.summary.buckets.current).to.equal(null);
      expect(body.summary.buckets.fixed).to.equal(null);
      expect(context.log.error.called).to.equal(false);
    });

    /*
     * Summarization's and commerce's codes were unreachable for the same reason, so each is
     * exercised here: these are the codes a client generated from the published schema builds
     * its partial-render path for.
     */
    [
      ['summarization', 'citationsSheet', 'citations-unavailable'],
      ['summarization', 'geoExperiments', 'experiments-unavailable'],
      ['commerce-product-page-enrichment', 'commerceConfig', 'store-views-unavailable'],
    ].forEach(([type, source, code]) => {
      it(`${type}: a ${source} outage degrades to a partial 200 with ${code}`, async () => {
        const family = arrangeFamily(type);
        const values = (family.extras?.() ?? {});
        loadViewSources.resolves({
          values: { ...values, [source]: null },
          states: {
            ...Object.fromEntries(Object.keys(values).map((id) => [id, 'ok'])),
            [source]: 'unavailable',
          },
        });
        const response = await get();
        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.warnings, JSON.stringify(body)).to.include(code);
        validateBody(family, body);
      });
    });

    /*
     * `loadViewSources` is stubbed in this suite, so this pins the BUILDER against the loader's
     * shape rather than binding the two ends: the fixture mirrors what the loader writes, and
     * `sources.test.js` pins that the loader really writes it. What makes the drift impossible is
     * neither test but the shared `CITATIONS_OPTIONS_INPUT` key both sides now use; this case is
     * here because an omitted `facets` is schema-legal, so without it a regression is silent.
     */
    it('emits the summarization selector facets from the loader-delivered shape', async () => {
      const family = arrangeFamily('summarization');
      const response = await get();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.facets, JSON.stringify(body)).to.deep.equal({
        platform: [{ value: 'openai' }],
        category: [{ value: 'product' }],
        region: [{ value: 'us' }],
        channel: [{ value: 'web' }],
      });
      validateBody(family, body);
    });

    /*
     * The one case an outage cannot degrade. `storeView` selects which rows exist, out of the
     * commerce config, so with that config down the requested row set cannot be computed at all.
     * Degrading returned `rows: []` with `urls: 0`, `items: 0` and zeroed buckets, which reads as
     * "nothing to fix" while being derived entirely from the failed source.
     */
    /*
     * The handler's half of the same contract. This suite stubs the loader, so it cannot see
     * whether the flag resolves; what it can pin is that the input the loader receives carries the
     * organization id, which is what was missing.
     */
    it('passes the site organization id to the source loader', async () => {
      arrangeFamily('summarization');
      const response = await get();
      expect(response.status).to.equal(200);
      expect(loadViewSources.calledOnce).to.equal(true);
      const [, loaderInput] = loadViewSources.firstCall.args;
      expect(loaderInput.site.organizationId).to.equal('org-1');
    });

    it('fails closed when the source that scopes the row set is unavailable', async () => {
      arrangeFamily('commerce-product-page-enrichment');
      context.data = { storeView: 'https://store.example.test' };
      loadViewSources.resolves({
        values: { commerceConfig: null },
        states: { commerceConfig: 'unavailable' },
      });
      const response = await get();
      expect(response.status).to.equal(503);
      expect(await response.text()).to.equal('');
      // Bodyless, but distinguishable: a client can tell this from a feed outage, which wants a
      // plain retry, without reading server logs. The header names a class, never a source.
      expect(response.headers.get('x-opportunity-view-failure')).to.equal('scope-unavailable');
      const [, detail] = context.log.error.firstCall.args;
      expect(detail.message).to.contain('commerceConfig');
    });

    it('reports an input outage as a different 503 class', async () => {
      arrangeFamily('llm-blocked');
      context.dataAccess.Suggestion.allByOpportunityId.rejects(new Error('private feed failure'));
      const response = await get();
      expect(response.status).to.equal(503);
      expect(await response.text()).to.equal('');
      expect(response.headers.get('x-opportunity-view-failure')).to.equal('input-unavailable');
    });

    it('still degrades the same outage when no scope was requested', async () => {
      const family = arrangeFamily('commerce-product-page-enrichment');
      loadViewSources.resolves({
        values: { commerceConfig: null },
        states: { commerceConfig: 'unavailable' },
      });
      const response = await get();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.warnings).to.include('store-views-unavailable');
      validateBody(family, body);
    });

    /*
     * The `read: 'all'` families take the feed in one call, so they have their own malformed-feed
     * guard. The covered one was the per-status read's; this one was reachable and untested.
     */
    [
      ['a non-array feed', (stub) => stub.resolves({ data: [] })],
      ['a null feed', (stub) => stub.resolves(null)],
    ].forEach(([name, arrange]) => {
      it(`fails closed on ${name} from a single-read family`, async () => {
        arrangeFamily('llm-blocked');
        arrange(context.dataAccess.Suggestion.allByOpportunityId);
        const response = await get();
        expect(response.status).to.equal(503);
        expect(await response.text()).to.equal('');
      });
    });

    it('a source denial still fails the whole view closed with 403', async () => {
      arrangeFamily('prerender');
      loadViewSources.resolves({
        values: {
          edgeDeployedUrls: null, deployedPrerenderUrls: new Map(), prerenderStatus: { pages: [] },
        },
        states: { edgeDeployedUrls: 'not-authorized', deployedPrerenderUrls: 'ok', prerenderStatus: 'ok' },
      });
      const response = await get();
      expect(response.status).to.equal(403);
    });

    it('agentic-hits denial degrades the traffic column to warnings, not a failure', async () => {
      arrangeFamily('prerender');
      loadAgenticHits.resolves({ value: null, state: 'not-authorized' });
      const response = await get();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.warnings, JSON.stringify(body)).to.be.an('array').that.is.not.empty;
    });

    it('a native query rejection (status 400) is a 400, not a 503', async () => {
      arrangeFamily('commerce-product-page-enrichment');
      context.data = { storeView: 'unknown' };
      // Shaped the way `invalidQuery` shapes it: the `parameter` is what marks the rejection as
      // this module's own and therefore safe to echo.
      const invalid = new Error('Invalid source query parameter: storeView');
      invalid.status = 400;
      invalid.parameter = 'storeView';
      loadViewSources.rejects(invalid);
      const response = await get();
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('Invalid source query parameter: storeView');
    });

    /*
     * An upstream client that throws its own `status: 400` is not this module's validator, and
     * echoing its message would forward whatever internal detail it carries. It is a source
     * failure like any other.
     */
    it('a foreign error carrying status 400 is not echoed to the caller', async () => {
      arrangeFamily('commerce-product-page-enrichment');
      const foreign = new Error('private upstream detail');
      foreign.status = 400;
      loadViewSources.rejects(foreign);
      const response = await get();
      expect(response.status).to.equal(503);
      expect(await response.text()).to.equal('');
    });
  });

  describe('agentic error families take the agentic query list', () => {
    /*
     * The builder validates type-specific query VALUES that the generic parameter layer cannot:
     * it knows a period id's spelling. That is the caller's 400, not a projection bug, and it
     * regressed to a bodyless 500 when the projection was given its own catch.
     */
    [
      ['a malformed period value', { period: '2026-W99' }, 'Invalid period'],
      ['a malformed period spelling', { period: 'last-week' }, 'Invalid period'],
    ].forEach(([name, data, message]) => {
      it(`answers 400 for ${name}, not a bodyless 500`, async () => {
        arrangeFamily('llm-error-pages-404');
        context.data = data;
        const response = await get();
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal(message);
        expect(context.log.error.called).to.equal(false);
      });
    });

    it('accepts period/agentType/userAgent/category/country as string lists', async () => {
      arrangeFamily('llm-error-pages-404');
      context.data = {
        period: '2026-W40',
        agentType: ['Chatbots', 'Crawlers'],
        userAgent: 'ChatGPT-User',
        category: 'homepage',
        country: ['US', 'GB'],
      };
      const response = await get();
      expect(response.status).to.equal(200);
    });

    // `openai` is a valid platform value for the citation families, so this is rejected for being
    // the wrong parameter FOR THIS TYPE, which is only knowable after the opportunity is read -
    // and the opportunity is read after the site, so site access is never bypassed to answer a
    // query question. What must still hold is that no source is touched. A value that could never
    // be valid for any family (`platform: 'not-a-platform'`) is rejected with no read at all; that
    // is the case below.
    it('rejects a citation-only parameter for an agentic type before any source read', async () => {
      arrangeFamily('llm-error-pages-404');
      context.data = { platform: 'openai' };
      const response = await get();
      expect(response.status).to.equal(400);
      expect(loadViewSources.called).to.equal(false);
      expect(loadAgenticHits.called).to.equal(false);
      expect(context.dataAccess.Suggestion.allByOpportunityId.called).to.equal(false);
    });
  });

  describe('commerce and summarization scalar query parameters', () => {
    it('commerce takes storeView as a scalar and rejects a repeated value', async () => {
      arrangeFamily('commerce-product-page-enrichment');
      context.data = { storeView: ['a', 'b'] };
      const response = await get();
      expect(response.status).to.equal(400);
    });

    it('summarization rejects a citationWindow other than last-4-weeks', async () => {
      arrangeFamily('summarization');
      context.data = { citationWindow: 'last-8-weeks' };
      const response = await get();
      expect(response.status).to.equal(400);
    });

    it('summarization rejects an unknown platform before any source read', async () => {
      arrangeFamily('summarization');
      context.data = { platform: 'not-a-platform' };
      const response = await get();
      expect(response.status).to.equal(400);
      expect(context.dataAccess.Site.findById.called).to.equal(false);
    });
  });

  describe('wikipedia falls back to the stored report on an empty feed', () => {
    it('serves the report-embedded recommendations when no suggestion is persisted', async () => {
      const family = arrangeFamily('wikipedia-analysis');
      record.data.fullAnalysis.suggestions = [{
        id: 'r-1', priority: 'high', title: 'Add a references section',
      }];
      const response = await get();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.report.recommendationSource).to.equal('embedded');
      expect(body.rows.map((row) => row.id)).to.deep.equal(['embedded-0']);
      expect(body.rows[0].suggestionId).to.equal(null);
      validateBody(family, body);
    });
  });

  describe('shared query and identity validation (every family)', () => {
    [
      ['unknown parameter', { bucket: '1' }],
      ['sort', { sort: 'rank:desc' }],
      ['limit', { limit: '25' }],
      ['cursor', { cursor: 'abc' }],
      ['type echo', { type: 'faq' }],
      ['malformed locale', { locale: 'INVALID' }],
      ['array query', []],
    ].forEach(([name, query]) => {
      it(`rejects ${name} with 400 before any read`, async () => {
        arrangeFamily('faq');
        context.data = query;
        const response = await get();
        expect(response.status).to.equal(400);
        expect(context.dataAccess.Site.findById.called).to.equal(false);
      });
    });

    ['siteId', 'opportunityId'].forEach((key) => {
      it(`rejects a malformed ${key} before any read`, async () => {
        arrangeFamily('faq');
        context.params[key] = 'not-a-uuid';
        expect((await get()).status).to.equal(400);
        expect(context.dataAccess.Site.findById.called).to.equal(false);
      });
    });

    it('returns 404 for an unregistered opportunity type without reading suggestions', async () => {
      record.type = 'not-a-view-type';
      const response = await get();
      expect(response.status).to.equal(404);
      expect(context.dataAccess.Suggestion.allByOpportunityId.called).to.equal(false);
      expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
    });

    it('returns 404 for a missing site', async () => {
      arrangeFamily('faq');
      context.dataAccess.Site.findById.resolves(null);
      expect((await get()).status).to.equal(404);
      expect(context.dataAccess.Opportunity.findById.called).to.equal(false);
    });

    it('returns 403 for a site-access denial before reading the opportunity', async () => {
      arrangeFamily('faq');
      acl.hasAccess.resolves(false);
      expect((await get()).status).to.equal(403);
      expect(context.dataAccess.Opportunity.findById.called).to.equal(false);
    });

    it('returns 404 for an opportunity owned by another site', async () => {
      arrangeFamily('faq');
      record.siteId = OTHER_ID;
      expect((await get()).status).to.equal(404);
      expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
    });
  });

  describe('the owned set is deduplicated before any provider', () => {
    it('drops foreign-owner and duplicate suggestions before the native sources', async () => {
      const rows = [
        suggestionEntity({ id: 's-robots', status: 'NEW', data: { lineNumber: 6, affectedUserAgents: ['GPTBot/1.0'], items: [{ url: 'https://ex.com/a', agent: 'GPTBot/1.0' }] } }),
        suggestionEntity({
          id: 'foreign', opportunityId: OTHER_ID, status: 'NEW', data: {},
        }),
        suggestionEntity({ id: 's-robots', status: 'NEW', data: {} }),
      ];
      record.type = 'llm-blocked';
      record.data = FAMILIES.robots.data();
      context.dataAccess.Suggestion.allByOpportunityId.resolves(rows);
      const response = await get();
      expect(response.status).to.equal(200);
      const body = await response.json();
      // One row for the single owned id: the duplicate collapses and the foreign owner never
      // reaches the projection.
      expect(body.rows).to.have.lengthOf(1);
      expect(JSON.stringify(body)).to.not.include('foreign');
      // "before any provider" is the claim in the title, so assert the set the provider was
      // HANDED, not just the set that came back: the body alone would look identical if the
      // sources had been given all three and the builder dropped two afterwards.
      expect(loadViewSources.firstCall.args[1].suggestions.map((s) => s.id))
        .to.deep.equal(['s-robots']);
    });
  });

  describe('freshness and DTO hygiene', () => {
    it('tracks the latest suggestion timestamp in asOf, over the whole owned feed', async () => {
      record.type = 'llm-blocked';
      record.data = FAMILIES.robots.data();
      const rows = [
        suggestionEntity({
          id: 'older', status: 'NEW', updatedAt: '2026-01-03T00:00:00.000Z', data: { lineNumber: 6, affectedUserAgents: ['GPTBot/1.0'], items: [{ url: 'https://ex.com/a', agent: 'GPTBot/1.0' }] },
        }),
        suggestionEntity({
          id: 'newer', status: 'NEW', updatedAt: '2099-01-01T00:00:00.000Z', data: { lineNumber: 2, affectedUserAgents: ['ClaudeBot/1.0'], items: [{ url: 'https://ex.com/b', agent: 'ClaudeBot/1.0' }] },
        }),
      ];
      context.dataAccess.Suggestion.allByOpportunityId.resolves(rows);
      const body = await (await get()).json();
      // Both rows are projected and the later one sets asOf. This pair used to be named
      // visible/hidden and asserted the timestamp alone, which left the row set unexamined: with
      // no tier filter left to hide anything, the assertion worth making is that NOTHING is
      // dropped, so a filter reintroduced here fails rather than passes.
      expect(body.rows.map((row) => row.suggestionId)).to.have.members(['older', 'newer']);
      expect(body.asOf).to.equal('2099-01-01T00:00:00.000Z');
    });

    it('never emits raw wire fields (updatedBy, runbook, private guidance) on any family', async () => {
      arrangeFamily('faq');
      const body = await (await get()).json();
      const serialized = JSON.stringify(body);
      ['updatedBy', 'runbook', 'lastAuditedAt'].forEach((key) => expect(serialized).to.not.include(`"${key}"`));
    });
  });
});
