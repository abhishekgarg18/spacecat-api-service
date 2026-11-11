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
import { parse } from 'yaml';
import { create } from '@bufbuild/protobuf';
import { BrandService } from '@quazar/ai-seo-ts/v2/brand/service_pb.js';
import { TopicService } from '@quazar/ai-seo-ts/v2/topic/service_pb.js';
import { PromptService } from '@quazar/ai-seo-ts/v2/prompt/service_pb.js';
import { SourceService } from '@quazar/ai-seo-ts/v2/source/service_pb.js';
import { CompetitorService } from '@quazar/ai-seo-ts/v2/competitor/service_pb.js';
import { CompetitorsMetrics, Meta } from '@quazar/ai-seo-ts/ai-cr/service_pb.js';
import { Sources } from '@quazar/ai-seo-ts/ai-vo/service_pb.js';
import { Relations } from '@quazar/ai-seo-ts/ai-pr/service_pb.js';
import {
  getGrpcClients, resetGrpcClients,
} from '../../../../src/support/ai-visibility/grpc-transport.js';
import {
  SCOPED_ROUTES as SUPPORTED_POLICY_ROUTES,
  UNSUPPORTED_SITE_ONLY_ROUTES,
} from '../../../../src/support/ai-visibility/query-scope.js';

const PREFIX = '/llmo/ai-visibility';
const API = parse(readFileSync(new URL('../../../../docs/openapi/api.yaml', import.meta.url), 'utf8'));
const OPERATIONS = parse(readFileSync(new URL('../../../../docs/openapi/ai-visibility-api.yaml', import.meta.url), 'utf8'), { merge: true });
const DOCUMENTED_ROUTES = Object.entries(API.paths)
  .filter(([path]) => path.startsWith(`${PREFIX}/`))
  .map(([path, item]) => ({
    path,
    operation: OPERATIONS[item.$ref.split('#/')[1]].get,
  }));
const SCOPED_ROUTES = DOCUMENTED_ROUTES.filter(({ operation }) => (
  operation.parameters?.some((parameter) => parameter.name === 'scope')
));
const UNSUPPORTED_MESSAGE = 'This endpoint does not support scope=site-only.';

export default function aiVisibilityTests(getClient) {
  describe('AI Visibility HTTP query scope', () => {
    let sandbox;
    let clients;
    let stubs;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      resetGrpcClients();
      clients = getGrpcClients(process.env);
      stubs = [
        ['brandClient', BrandService],
        ['topicClient', TopicService],
        ['promptClient', PromptService],
        ['sourceClient', SourceService],
        ['competitorClient', CompetitorService],
        ['voSourcesClient', Sources],
        ['crMetricsClient', CompetitorsMetrics],
        ['crMetaClient', Meta],
        ['prRelationsClient', Relations],
      ].flatMap(([key, service]) => Object.entries(service.method)
        .map(([method, descriptor]) => sandbox.stub(clients[key], method)
          .resolves(create(descriptor.output))));
    });

    afterEach(() => {
      sandbox.restore();
      resetGrpcClients();
    });

    const request = (path, params = {}) => getClient().admin.get(
      `${path}?${new URLSearchParams({
        domain: 'www.optum.com', country: 'US', startDate: '2026-10', endDate: '2026-10', ...params,
      })}`,
    );
    const requests = () => stubs.flatMap((stub) => stub.getCalls()
      .map((call) => call.args[0].request || call.args[0]));
    const expectNoRpc = () => expect(requests()).to.deep.equal([]);

    it('keeps the approved OpenAPI scope inventory at 35 registered GET routes', () => {
      expect(SCOPED_ROUTES).to.have.lengthOf(35);
      const policyRoutes = [...SUPPORTED_POLICY_ROUTES, ...UNSUPPORTED_SITE_ONLY_ROUTES];
      expect(SCOPED_ROUTES.map(({ path }) => path).sort())
        .to.deep.equal(policyRoutes.map((path) => `${PREFIX}${path}`).sort());
      const routes = readFileSync(new URL('../../../../src/routes/index.js', import.meta.url), 'utf8');
      const controller = readFileSync(new URL('../../../../src/controllers/ai-visibility.js', import.meta.url), 'utf8');
      const controllerPaths = [...controller.matchAll(/\['(\/[^']+)',/g)].map((match) => match[1]);
      for (const path of policyRoutes) {
        expect(routes).to.include(`'GET ${PREFIX}${path}':`);
        expect(controllerPaths).to.include(path);
      }
    });

    it('documents legacy 400 errors alongside scope errors', () => {
      const responses = parse(readFileSync(new URL('../../../../docs/openapi/responses.yaml', import.meta.url), 'utf8'), { merge: true });
      const examples = parse(readFileSync(new URL('../../../../docs/openapi/examples.yaml', import.meta.url), 'utf8'));
      for (const name of ['AiVisibilityQueryError', 'AiVisibilityUnsupportedScope', 'AiVisibilityUnscopedQueryError']) {
        const documented = Object.values(responses[name].content['application/json'].examples)
          .map(({ $ref }) => examples[$ref.split('#/')[1]].value);
        expect(documented).to.deep.include({ error: 'missing_domain', message: 'domain is required' });
        expect(documented).to.deep.include({ error: 'invalid_request', message: 'domain is required' });
        expect(documented).to.deep.include({
          error: 'invalid_request', message: 'Invalid upstream request', grpcCode: 3,
        });
      }
      const unsupported = responses.AiVisibilityUnsupportedScope.content['application/json'].examples;
      expect(examples[unsupported.unsupportedPath.$ref.split('#/')[1]].value).to.deep.equal({
        error: 'unsupported_target', message: 'cited sources do not support subfolder (path) targets',
      });
      const unscoped = responses.AiVisibilityUnscopedQueryError.content['application/json'].examples;
      expect(examples[unscoped.missingTopicId.$ref.split('#/')[1]].value).to.deep.equal({
        error: 'missing_topic_id', message: 'topicId is required',
      });
    });

    for (const [domain, apex] of [
      ['www.com', 'www.com'],
      ['www.co.uk', 'www.co.uk'],
      ['www.www.co.uk', 'www.co.uk'],
      ['www.optum.com', 'optum.com'],
    ]) {
      for (const scope of ['domain', 'site-only']) {
        for (const route of ['stats', 'top-brands', 'source-opportunities']) {
          it(`${route}: preserves the registrable www label for ${domain} with ${scope} over HTTP`, async () => {
            const response = await request(`${PREFIX}/brands/${route}`, { domain, scope });
            expect(response.status).to.equal(200);
            expect(requests()).not.to.be.empty;
            for (const rpc of requests()) {
              expect(rpc.searchType).to.equal(scope === 'site-only' ? 3 : 1);
              if (rpc.target) {
                const expected = scope === 'site-only' ? apex : domain;
                expect(rpc.target).to.include({ domain: expected, name: expected });
              } else {
                expect(rpc.brandDomain).to.equal(apex);
              }
            }
          });
        }
      }
    }

    for (const { path, operation } of SCOPED_ROUTES) {
      const unsupported = operation.responses[400].$ref.endsWith('/AiVisibilityUnsupportedScope');
      it(`${path}: honors the documented site-only contract over HTTP`, async () => {
        const response = await request(path, { scope: 'site-only' });
        if (unsupported) {
          expect(response.status).to.equal(400);
          expect(response.body).to.deep.equal({
            error: 'unsupported_target', message: UNSUPPORTED_MESSAGE,
          });
          expectNoRpc();
        } else {
          expect(response.status).to.equal(200);
          expect(requests()).not.to.be.empty;
          for (const rpc of requests()) {
            expect(rpc.searchType).to.equal(3);
            if (rpc.target) {
              expect(rpc.target).to.include({ domain: 'optum.com', name: 'optum.com' });
            } else {
              expect(rpc.brandDomain).to.equal('optum.com');
            }
          }
        }
      });
    }

    const invalidQueries = [
      ['unknown scope', { scope: 'invalid' }, 'scope must be one of: domain, site-only'],
      ...['domain', 'site-only'].flatMap((scope) => [
        ['optum.com.', 'business.optum.com', 'optum.com/path', '127.0.0.1', 'localhost'].map((domain) => [
          `${scope} on ${domain}`, { scope, domain },
          'explicit scope requires an apex domain or its www alias without a path',
        ]),
      ]).flat(),
    ];
    for (const [label, params, message] of invalidQueries) {
      it(`rejects ${label} before any RPC`, async () => {
        const response = await request(`${PREFIX}/brands/stats`, params);
        expect(response.status).to.equal(400);
        expect(response.body).to.deep.equal({ error: 'invalid_request', message });
        expectNoRpc();
      });
    }

    it('rejects duplicate scope over HTTP', async () => {
      const query = new URLSearchParams({ domain: 'optum.com' });
      query.append('scope', 'site-only');
      query.append('scope', 'domain');
      const response = await getClient().admin.get(`${PREFIX}/brands/stats?${query}`);
      expect(response.status).to.equal(400);
      expect(response.body).to.deep.equal({
        error: 'invalid_request',
        message: 'scope must be supplied at most once',
      });
      expectNoRpc();
    });

    for (const { path } of DOCUMENTED_ROUTES.filter(({ operation }) => (
      !operation.parameters?.some((parameter) => parameter.name === 'scope')
    ))) {
      it(`${path}: rejects unsupported scope`, async () => {
        const response = await request(path, { scope: 'site-only' });
        expect(response.status).to.equal(400);
        expect(response.body).to.deep.equal({
          error: 'invalid_request',
          message: 'scope is not supported on this endpoint.',
        });
        expectNoRpc();
      });
    }

    it('preserves inferred trailing-dot targets without an explicit scope', async () => {
      const response = await request(`${PREFIX}/brands/stats`, { domain: 'optum.com.' });
      expect(response.status).to.equal(200);
      expect(requests()[0].searchType).to.equal(1);
      expect(requests()[0].target.domain).to.equal('optum.com.');
    });

    it('sends the domain as the upstream target name', async () => {
      const response = await request(`${PREFIX}/brands/stats`, { scope: 'site-only' });
      expect(response.status).to.equal(200);
      expect(requests()[0].target).to.include({ domain: 'optum.com', name: 'optum.com' });
    });

    it('rejects unauthenticated requests before any RPC', async () => {
      const response = await getClient().admin.get(`${PREFIX}/brands/stats?domain=optum.com&scope=site-only`, { Authorization: null });
      expect(response.status).to.equal(401);
      expectNoRpc();
    });
  });
}
