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
import { create } from '@bufbuild/protobuf';
import { BrandService } from '@quazar/ai-seo-ts/v2/brand/service_pb.js';
import { TopicService } from '@quazar/ai-seo-ts/v2/topic/service_pb.js';
import { PromptService } from '@quazar/ai-seo-ts/v2/prompt/service_pb.js';
import { SourceService } from '@quazar/ai-seo-ts/v2/source/service_pb.js';
import { CompetitorService } from '@quazar/ai-seo-ts/v2/competitor/service_pb.js';
import { Sources } from '@quazar/ai-seo-ts/ai-vo/service_pb.js';
import { CompetitorsMetrics } from '@quazar/ai-seo-ts/ai-cr/service_pb.js';
import * as brands from '../../../src/support/ai-visibility/handlers/brands.js';
import { handleCompetitorsMetrics } from '../../../src/support/ai-visibility/handlers/competitors.js';
import { validateAiVisibilityQuery } from '../../../src/support/ai-visibility/query-scope.js';
import { brandTarget, resolveSearchType } from '../../../src/support/ai-visibility/grpc-utils.js';

const V1_HANDLERS = [
  ['brand/stats-by-llm', 'handleStatsByLLM'],
  ['brand/stats-by-country', 'handleStatsByCountry'],
  ['brand/top-brands', 'handleTopBrands'],
  ['topic/brand-topics', 'handleBrandTopics'],
  ['topic/brand-topics-totals', 'handleBrandTopicsTotals'],
  ['topic/brand-topics-export', 'handleBrandTopicsExport'],
  ['topic/gap-topics', 'handleGapTopics'],
  ['topic/gap-topics-totals', 'handleGapTopicsTotals'],
  ['topic/gap-topics-export', 'handleGapTopicsExport'],
  ['prompt/brand-prompts', 'handleBrandPrompts'],
  ['prompt/brand-prompts-export', 'handleBrandPromptsExport'],
  ['prompt/gap-prompts', 'handleGapPrompts'],
  ['prompt/gap-prompts-totals', 'handleGapPromptsTotals'],
  ['prompt/gap-prompts-export', 'handleGapPromptsExport'],
  ['source/cited-pages', 'handleCitedPages'],
  ['source/cited-pages-totals', 'handleCitedPagesTotals'],
  ['source/cited-pages-export', 'handleCitedPagesExport'],
  ['source/gap-source-domains', 'handleGapSourceDomains'],
  ['source/gap-source-domains-totals', 'handleGapSourceDomainsTotals'],
  ['source/gap-source-domains-export', 'handleGapSourceDomainsExport'],
];

const LEGACY_HANDLERS = [
  ['stats', brands.handleBrandStats],
  ['topics', brands.handleBrandTopics],
  ['prompts', brands.handleBrandPrompts],
  ['cited-pages', brands.handleBrandCitedPages],
  ['topic-opportunities', brands.handleBrandTopicOpportunities],
  ['top-brands', brands.handleBrandTopBrands],
  ['source-opportunities', brands.handleBrandSourceOpportunities],
];

const UNSUPPORTED_V1 = [
  ['brand/competitors', 'handleCompetitors'],
  ['brand/competitors-stats', 'handleCompetitorsStats'],
  ['source/cited-sources', 'handleCitedSources'],
  ['source/cited-sources-totals', 'handleCitedSourcesTotals'],
  ['source/cited-sources-export', 'handleCitedSourcesExport'],
];

const UNSUPPORTED_RESULT = {
  status: 400,
  body: {
    error: 'unsupported_target',
    message: 'This endpoint does not support scope=site-only.',
  },
};

function makeClients(sandbox) {
  return Object.fromEntries([
    ['brandClient', BrandService],
    ['topicClient', TopicService],
    ['promptClient', PromptService],
    ['sourceClient', SourceService],
    ['competitorClient', CompetitorService],
    ['voSourcesClient', Sources],
    ['crMetricsClient', CompetitorsMetrics],
  ].map(([key, service]) => [
    key,
    Object.fromEntries(Object.entries(service.method).map(([name, method]) => [
      name, sandbox.stub().resolves(create(method.output)),
    ])),
  ]));
}

function requestsFrom(clients) {
  return Object.values(clients).flatMap((client) => Object.values(client)
    .flatMap((stub) => stub.getCalls().map((call) => call.args[0])));
}

function expectScopedRequests(clients, domain, searchType, brandDomain = domain) {
  const requests = requestsFrom(clients);
  expect(requests).not.to.be.empty;
  for (const outer of requests) {
    const request = outer.request || outer;
    expect(request.searchType).to.equal(searchType);
    if (request.target) {
      expect(request.target).to.include({ domain, name: domain });
    } else {
      expect(request).to.have.property('brandDomain');
      expect(request.brandDomain).to.equal(brandDomain);
    }
  }
}

describe('AI Visibility explicit query scope', () => {
  let sandbox;
  const clients = {};

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    Object.assign(clients, makeClients(sandbox));
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('preserves inference when scope is omitted, including array-map target builders', () => {
    for (const [domain, searchType] of [['optum.com', 1], ['www.optum.com', 1], ['business.optum.com', 2], ['optum.com/path', 3]]) {
      const sp = new URLSearchParams({ domain });
      expect(resolveSearchType(domain, sp)).to.equal(searchType);
      expect(brandTarget(domain, sp)).to.deep.equal({ domain, name: domain });
    }
    expect(['optum.com', 'other.com'].map(brandTarget)).to.deep.equal([
      { domain: 'optum.com', name: 'optum.com' },
      { domain: 'other.com', name: 'other.com' },
    ]);
  });

  it('resolves explicit domain and apex/www site-only targets', () => {
    const sp = new URLSearchParams({ scope: 'site-only' });
    expect(resolveSearchType('www.optum.com', sp)).to.equal(3);
    expect(brandTarget('www.optum.com', sp)).to.deep.equal({ domain: 'optum.com', name: 'optum.com' });
    sp.set('scope', 'domain');
    expect(resolveSearchType('optum.com', sp)).to.equal(1);
  });

  for (const [domain, apex] of [
    ['www.com', 'www.com'],
    ['www.co.uk', 'www.co.uk'],
    ['www.www.co.uk', 'www.co.uk'],
    ['www.optum.com', 'optum.com'],
  ]) {
    for (const [route, handler] of LEGACY_HANDLERS.filter(([path]) => (
      ['top-brands', 'source-opportunities'].includes(path)
    ))) {
      it(`${route}: preserves omitted-scope normalization for ${domain}`, async () => {
        expect((await handler(new URLSearchParams({ domain }), clients)).status).to.equal(200);
        const discovery = clients.brandClient.topBrandsByDomain.firstCall.args[0];
        expect(discovery.brandDomain).to.equal(domain.replace(/^www\./, ''));
        expect(discovery.searchType).to.equal(1);
      });
    }

    for (const scope of ['domain', 'site-only']) {
      it(`preserves the registrable www label for ${domain} with ${scope}`, () => {
        const sp = new URLSearchParams({ domain, scope });
        const expected = scope === 'site-only' ? apex : domain;
        expect(validateAiVisibilityQuery(sp, '/brands/stats')).to.equal(null);
        expect(brandTarget(domain, sp)).to.deep.equal({ domain: expected, name: expected });
        expect(resolveSearchType(domain, sp)).to.equal(scope === 'site-only' ? 3 : 1);
        expect(brandTarget(domain)).to.deep.equal({ domain, name: domain });
      });

      for (const [route, handler] of LEGACY_HANDLERS.filter(([path]) => (
        ['top-brands', 'source-opportunities'].includes(path)
      ))) {
        it(`${route}: sends the registrable host ${apex} for explicit ${scope} on ${domain}`, async () => {
          const sp = new URLSearchParams({ domain, scope });
          expect((await handler(sp, clients)).status).to.equal(200);
          const discovery = clients.brandClient.topBrandsByDomain.firstCall.args[0];
          expect(discovery.brandDomain).to.equal(apex);
          expect(discovery.searchType).to.equal(scope === 'site-only' ? 3 : 1);
        });
      }
    }
  }

  it('does not replace legacy validation when new parameters are absent', () => {
    expect(validateAiVisibilityQuery(new URLSearchParams(), '/brands/stats')).to.equal(null);
    expect(validateAiVisibilityQuery(new URLSearchParams(), '/meta')).to.equal(null);
  });

  for (const domain of ['optum.com', 'www.optum.com', 'https://OPTUM.COM/', 'example.co.uk', 'www.example.co.uk']) {
    for (const scope of ['domain', 'site-only']) {
      it(`accepts ${scope} on ${domain}`, () => {
        expect(validateAiVisibilityQuery(new URLSearchParams({ domain, scope }), '/brands/stats')).to.equal(null);
      });
    }
  }

  for (const domain of ['', 'optum.com/path', 'www.optum.com/path', 'business.optum.com', 'a.www.optum.com', 'localhost', '127.0.0.1']) {
    for (const scope of ['domain', 'site-only']) {
      it(`rejects explicit ${scope} on ${domain || 'empty target'}`, () => {
        expect(validateAiVisibilityQuery(new URLSearchParams({ domain, scope }), '/brands/stats')).to.deep.equal({
          status: 400,
          body: {
            error: 'invalid_request',
            message: 'explicit scope requires an apex domain or its www alias without a path',
          },
        });
      });
    }
  }

  for (const scope of ['', 'DOMAIN', 'subdomain', ' site-only ']) {
    it(`rejects invalid scope ${JSON.stringify(scope)}`, () => {
      expect(validateAiVisibilityQuery(new URLSearchParams({ domain: 'optum.com', scope }), '/brands/stats').body).to.deep.equal({
        error: 'invalid_request', message: 'scope must be one of: domain, site-only',
      });
    });
  }

  it('rejects duplicate scope and scope on other endpoints', () => {
    const sp = new URLSearchParams({ domain: 'optum.com', scope: 'domain' });
    sp.append('scope', 'domain');
    expect(validateAiVisibilityQuery(sp, '/brands/stats').body.message).to.equal('scope must be supplied at most once');
    expect(validateAiVisibilityQuery(new URLSearchParams({ scope: 'domain' }), '/meta').body.message)
      .to.equal('scope is not supported on this endpoint.');
  });

  it('rejects trailing-dot targets only when scope is explicit', () => {
    for (const domain of ['optum.com.', 'www.optum.com.', 'https://OPTUM.COM./']) {
      for (const scope of ['domain', 'site-only']) {
        expect(validateAiVisibilityQuery(new URLSearchParams({ domain, scope }), '/brands/stats').body.message)
          .to.equal('explicit scope requires an apex domain or its www alias without a path');
      }
      expect(validateAiVisibilityQuery(new URLSearchParams({ domain }), '/brands/stats')).to.equal(null);
    }
  });

  for (const scope of [undefined, 'domain', 'site-only']) {
    describe(`${scope || 'inferred'}`, () => {
      const params = {
        domain: 'www.optum.com',
        country: 'US',
        month: '2026-10',
        date: '2026-10',
        dateFrom: '2026-10',
        dateTo: '2026-10',
        ...(scope ? { scope } : {}),
      };
      const domain = scope === 'site-only' ? 'optum.com' : 'www.optum.com';
      const searchType = scope === 'site-only' ? 3 : 1;
      for (const [route, handler] of LEGACY_HANDLERS) {
        it(`propagates through /brands/${route} and its secondary calls`, async () => {
          const sp = new URLSearchParams(params);
          expect(validateAiVisibilityQuery(sp, `/brands/${route}`)).to.equal(null);
          const result = await handler(sp, clients);
          expect(result.status).to.equal(200);
          expectScopedRequests(clients, domain, searchType, domain.replace(/^www\./, ''));
        });
      }
      for (const [route, name] of V1_HANDLERS) {
        it(`propagates through /v1/${route}, including nested exports`, async () => {
          const module = await import(`../../../src/support/ai-visibility/handlers/v1/${route}.js`);
          const sp = new URLSearchParams(params);
          expect(validateAiVisibilityQuery(sp, `/v1/${route}`)).to.equal(null);
          const result = await module[name](sp, clients);
          expect(result.status, JSON.stringify(result.body)).to.equal(200);
          expectScopedRequests(clients, domain, searchType);
        });
      }
    });
  }

  for (const [route, name] of V1_HANDLERS.filter(([path]) => (
    path.startsWith('prompt/gap-prompts') || path.startsWith('source/gap-source-domains')
  ))) {
    for (const scope of [undefined, 'domain', 'site-only']) {
      for (const explicitCompetitors of [false, true]) {
        it(`${route}: preserves ${explicitCompetitors ? 'explicit competitors' : 'the synthetic self-target'} for ${scope || 'inferred scope'}`, async () => {
          const module = await import(`../../../src/support/ai-visibility/handlers/v1/${route}.js`);
          const sp = new URLSearchParams({
            domain: 'www.optum.com',
            ...(scope ? { scope } : {}),
            ...(explicitCompetitors ? { competitors: 'www.other.com,other.com' } : {}),
          });
          expect((await module[name](sp, clients)).status).to.equal(200);
          const requests = requestsFrom(clients);
          expect(requests).not.to.be.empty;
          for (const outer of requests) {
            const request = outer.request || outer;
            const expected = explicitCompetitors
              ? [brandTarget('other.com')]
              : [brandTarget('www.optum.com', sp)];
            expect(request.competitors.map(({ domain, name: competitorName }) => ({
              domain, name: competitorName,
            }))).to.deep.equal(expected);
          }
        });
      }
    }
  }

  for (const [route, name] of V1_HANDLERS.filter(([path]) => path.startsWith('topic/gap-topics'))) {
    for (const scope of [undefined, 'domain', 'site-only']) {
      it(`${route}: keeps independent competitors separate for ${scope || 'inferred scope'}`, async () => {
        const module = await import(`../../../src/support/ai-visibility/handlers/v1/${route}.js`);
        const sp = new URLSearchParams({
          domain: 'www.optum.com',
          competitors: 'www.clevelandclinic.org,clevelandclinic.org',
          ...(scope ? { scope } : {}),
        });
        expect((await module[name](sp, clients)).status).to.equal(200);
        expectScopedRequests(clients, scope === 'site-only' ? 'optum.com' : 'www.optum.com', scope === 'site-only' ? 3 : 1);
        for (const outer of requestsFrom(clients)) {
          const request = outer.request || outer;
          expect(request.competitors.map(({ domain, name: competitorName }) => ({
            domain, name: competitorName,
          }))).to.deep.equal([{ domain: 'clevelandclinic.org', name: 'clevelandclinic.org' }]);
        }
      });
    }
  }

  const unsupportedLegacy = [
    ['/brands/competitors', brands.handleBrandCompetitors],
    ['/brands/cited-sources', brands.handleBrandCitedSources],
    ['/competitors/metrics', handleCompetitorsMetrics],
  ];
  for (const scope of [undefined, 'domain']) {
    for (const [route, legacyHandler] of [
      ...unsupportedLegacy,
      ...UNSUPPORTED_V1.map(([path, name]) => [`/v1/${path}`, name]),
    ]) {
      it(`accepts ${route} with ${scope || 'inferred scope'}`, async () => {
        const handler = typeof legacyHandler === 'function' ? legacyHandler
          : (await import(`../../../src/support/ai-visibility/handlers${route}.js`))[legacyHandler];
        const sp = new URLSearchParams({
          domain: 'optum.com',
          competitors: 'other.com',
          country: 'US',
          ...(scope ? { scope } : {}),
        });
        expect(validateAiVisibilityQuery(sp, route)).to.equal(null);
        const result = await handler(sp, clients);
        expect(result.status, JSON.stringify(result.body)).to.equal(200);
        const requests = requestsFrom(clients);
        expect(requests).not.to.be.empty;
        for (const outer of requests) {
          const request = outer.request || outer;
          expect(request.target).to.include({ domain: 'optum.com', name: 'optum.com' });
          if ('searchType' in request) {
            expect(request.searchType).to.equal(1);
          }
          if ('competitors' in request) {
            expect(request.competitors).to.have.lengthOf(1);
            expect(request.competitors[0]).to.include({ domain: 'other.com', name: 'other.com' });
          }
        }
      });
    }
  }
  for (const [route, handler] of unsupportedLegacy) {
    it(`rejects ${route} site-only before accessing clients`, async () => {
      const sp = new URLSearchParams({ domain: 'optum.com', scope: 'site-only' });
      expect(validateAiVisibilityQuery(sp, route)).to.deep.equal(UNSUPPORTED_RESULT);
      expect(await handler(sp, {})).to.deep.equal(UNSUPPORTED_RESULT);
    });
  }
  for (const [route, name] of UNSUPPORTED_V1) {
    it(`rejects /v1/${route} site-only before accessing clients`, async () => {
      const module = await import(`../../../src/support/ai-visibility/handlers/v1/${route}.js`);
      const sp = new URLSearchParams({ domain: 'optum.com', scope: 'site-only' });
      expect(validateAiVisibilityQuery(sp, `/v1/${route}`)).to.deep.equal(UNSUPPORTED_RESULT);
      expect(await module[name](sp, {})).to.deep.equal(UNSUPPORTED_RESULT);
    });
  }

  it('keeps cited-page scope on date retry and skips unscopable totals on stats failure', async () => {
    clients.sourceClient.sources.onFirstCall().rejects(new Error('date unavailable'));
    clients.brandClient.statsByLLM.rejects(new Error('stats unavailable'));
    const sp = new URLSearchParams({
      domain: 'optum.com', scope: 'site-only', month: '2026-10',
    });
    const result = await brands.handleBrandCitedPages(sp, clients);
    expect(result.status).to.equal(200);
    expect(result.body.total).to.equal(0);
    expect(clients.sourceClient.sources.callCount).to.equal(2);
    expect(clients.sourceClient.sources.secondCall.args[0]).not.to.have.property('targetDate');
    expect(clients.voSourcesClient.sourcesTotals.called).to.equal(false);
    expectScopedRequests(clients, 'optum.com', 3);
  });

  it('keeps top-brand scope on per-engine fallback', async () => {
    clients.brandClient.topBrandsByDomain.onFirstCall().rejects(new Error('ALL unavailable'));
    await brands.handleBrandTopBrands(new URLSearchParams({
      domain: 'optum.com', scope: 'site-only',
    }), clients);
    expect(clients.brandClient.topBrandsByDomain.callCount).to.equal(5);
    expectScopedRequests(clients, 'optum.com', 3);
  });

  it('keeps opportunity scope through every engine, sort order, and page', async () => {
    clients.promptClient.prompts.callsFake(async (request) => ({
      prompts: request.range.offset === 0 ? Array.from({ length: 100 }, () => ({ prompt: 'example' })) : [],
    }));
    await brands.handleBrandTopicOpportunities(new URLSearchParams({
      domain: 'optum.com', scope: 'site-only',
    }), clients);
    expect(clients.promptClient.prompts.callCount).to.equal(16);
    expectScopedRequests(clients, 'optum.com', 3);
  });

  it('does not overwrite competitor identities when scoping the primary target', async () => {
    const module = await import('../../../src/support/ai-visibility/handlers/v1/source/gap-source-domains.js');
    await module.handleGapSourceDomains(new URLSearchParams({
      domain: 'optum.com', scope: 'site-only', competitors: 'other.com',
    }), clients);
    const request = clients.sourceClient.gapSourceDomains.firstCall.args[0];
    expect(request.target).to.include({ domain: 'optum.com', name: 'optum.com' });
    expect(request.competitors[0]).to.include({ domain: 'other.com', name: 'other.com' });
  });
});
