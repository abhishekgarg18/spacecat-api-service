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

/* eslint-disable max-len, no-await-in-loop -- Exact integration acceptance matrices */
import { expect } from 'chai';
import { createRequire } from 'node:module';
import sinon from 'sinon';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { ImsClient, ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import {
  ORG_1_ID, ORG_2_ID, BRAND_1_ID, SERENITY_MOCK_WORKSPACE_ID,
  SERENITY_MOCK_PROJECT_ID, SERENITY_ORG_PARENT_WS_ID,
} from '../seed-ids.js';
import { createFacsSubjectToken, createUserToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import { enterpriseTokenUrl, enterpriseTokenResponse } from '../enterprise-elements.js';
import { POSTGREST_WRITER_JWT } from '../postgrest-jwt.js';
import { loadBundledSpec } from '../../../openapi-contract/_lib/openapi-loader.js';
import { productAnalysisResponses } from '../../../support/elements/product-analysis-fixtures.js';
import {
  PRODUCT_ANALYSIS_FILTER_ELEMENTS as F, PRODUCT_ANALYSIS_TABLE_ELEMENTS as T,
  PRODUCT_ANALYSIS_MAIN_ELEMENTS as M,
  PRODUCT_ANALYSIS_DETAIL_ELEMENTS as D,
  PRODUCT_ANALYSIS_PROMPT_ELEMENTS as P,
} from '../../../../src/support/elements/definitions/product-analysis.js';
import { parseProductAnalysisQuery } from '../../../../src/support/elements/product-analysis-query.js';
import { clearBrandWorkspaceCache, clearWorkspaceCache } from '../../../../src/support/serenity/workspace-resolver.js';
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';
import { startSemrushRbacMock, trustSemrushRbacMock } from '../helpers/semrush-rbac-mock.js';

// FACS owns a separately pinned LD dependency. Stub its actual instance, not the root SDK.
const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client'));

const modes = [
  ['filters', '', Object.values(F)],
  ...Object.entries(F).map(([dimension, id]) => ['filters', `dimension=${dimension}`, [id]]),
  ['dashboard', '', [...Object.values(T), ...Object.values(M)]],
  ['dashboard', 'section=concepts', [T.conceptMentions]],
  ['dashboard', 'section=changes', [M.changes]],
  ['dashboard', 'section=leaderboard', [M.leaderboard]],
  ['dashboard', 'section=performance&view=date-range', [T.performanceDateRange]],
  ['dashboard', 'section=performance&view=start-end', [T.performanceStartEnd]],
  ...['date', 'week', 'month'].map((bucket) => ['dashboard', `section=trend&autoBucketing=${bucket}`, [M.historicalTrend]]),
  ['product-details', 'product=Sactional', Object.values(D)],
  ['product-details', 'product=Sactional&section=metrics', [D.shareOfVoice, D.mentions, D.visibility, D.averagePosition]],
  ['product-details', 'product=Sactional&section=rankings', [D.rankings]],
  ...['date', 'week', 'month'].map((bucket) => ['product-details', `product=Sactional&section=trend&autoBucketing=${bucket}`, [D.historicalTrend]]),
  ['prompt-details', 'prompt=P', [P.sourcesDateRange, P.queryFanout, P.responses, P.visibilityWeek, P.rankings]],
  ['prompt-details', 'prompt=P&section=sources&view=date-range', [P.sourcesDateRange]],
  ['prompt-details', 'prompt=P&section=sources&view=latest', [P.sourcesLatest]],
  ['prompt-details', 'prompt=P&section=query-fanout', [P.queryFanout]],
  ['prompt-details', 'prompt=P&section=responses', [P.responses]],
  ['prompt-details', 'prompt=P&section=visibility', [P.visibilityWeek]],
  ['prompt-details', 'prompt=P&section=visibility&autoBucketing=week', [P.visibilityWeek]],
  ['prompt-details', 'prompt=P&section=visibility&autoBucketing=month', [P.visibilityMonth]],
  ['prompt-details', 'prompt=P&section=rankings', [P.rankings]],
  ['prompt-details', 'prompt=P&section=response&models=search-gpt&responseDate=2026-10-05', [P.response]],
];

function queryString(parameters) {
  const search = new URLSearchParams();
  Object.entries(parameters).forEach(([key, value]) => {
    if (value === undefined || ['orgId', 'brandId'].includes(key)) {
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((entry) => search.append(key, entry));
    } else {
      search.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
    }
  });
  return search.toString();
}

function leaves(node) {
  if (!node) {
    return [];
  }
  return node.filters ? node.filters.flatMap(leaves) : [node];
}

export default function productAnalysisIntegrationTests(getHttpClient, resetData, seedProject, getContext) {
  describe('Serenity Product Analysis S09 HTTP and PostgreSQL acceptance', () => {
    let originalFetch;
    let responses;
    let calls;
    let requests;
    let sandbox;
    let environment;
    let interactive;
    let deniedInteractive;
    let exchanges;
    let flag;
    let validators;
    let responders;
    let failures;
    const base = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/serenity/product-analysis`;
    const origin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const prefixes = [
      `/enterprise/pages/api/v3/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/`,
      `/apis/v4-raw/entsol/pagemanager/v0/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/products/ai/elements/`,
    ];

    before(() => {
      const spec = loadBundledSpec();
      const ajv = new Ajv2020({ strict: false, allErrors: true });
      addFormats(ajv);
      validators = Object.fromEntries(Object.entries(spec.paths)
        .filter(([path]) => path.includes('/serenity/product-analysis/'))
        .map(([path, item]) => [path.split('/').at(-1), Object.fromEntries(
          Object.entries(item.get.responses).map(([status, response]) => [
            status, Object.fromEntries(Object.entries(response.content ?? {})
              .map(([media, { schema }]) => [media, ajv.compile(schema)])),
          ]),
        )]));
      expect(Object.keys(validators).sort()).to.deep.equal(['dashboard', 'filters', 'product-details', 'prompt-details']);
    });

    async function read(client, endpoint, query = '', headers = {}) {
      const result = await client.get(`${base}/${endpoint}?${query}`, headers);
      expect(validators[endpoint], `${endpoint} status ${result.status}`).to.have.property(String(result.status));
      const media = result.headers.get('content-type')?.split(';')[0];
      const validate = validators[endpoint][result.status][media];
      expect(validate, `${endpoint} ${result.status} ${media}`).to.be.a('function');
      if (validate) {
        expect(validate(result.body), JSON.stringify(validate.errors)).to.equal(true);
      }
      return result;
    }

    async function fixture(method, path, body) {
      const result = await originalFetch(`http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}/${path}`, {
        method,
        headers: {
          'content-type': 'application/json', Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      expect(result.ok, `${method} fixture ${path}: ${await result.text()}`).to.equal(true);
      clearBrandWorkspaceCache();
      clearWorkspaceCache();
      clearSerenityFlagCache();
    }

    beforeEach(async () => {
      sandbox = sinon.createSandbox();
      const overrides = {
        FACS_EXCEPTION_INTERNAL_ORGS: '',
        SERENITY_ALLOW_NON_IMS_AUTH: 'false',
        IMS_PROMISE_CONSUMER_CLIENT_ID: 'it-promise-consumer',
        IMS_PROMISE_CONSUMER_CLIENT_SECRET: 'it-promise-secret',
        AUTOFIX_CRYPT_SECRET: '',
        AUTOFIX_CRYPT_SALT: '',
      };
      environment = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
      Object.assign(process.env, overrides);
      flag = sandbox.stub().resolves(true);
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
        init: async () => {},
        isFlagEnabledForIMSOrg: flag,
      });
      await resetData();
      await seedProject();
      clearBrandWorkspaceCache();
      clearWorkspaceCache();
      clearSerenityFlagCache();
      responses = productAnalysisResponses();
      responses.set(F.models, {
        blocks: {
          value: [
            { value: 'search-gpt', label: 'ChatGPT' }, { value: 'claude-sonnet-4', label: 'Claude' },
          ],
        },
      });
      responses.set(P.response, { blocks: { value: [{ text: 'Complete synthetic text' }] } });
      calls = [];
      requests = [];
      responders = new Map();
      failures = new Map();
      exchanges = [];
      originalFetch = globalThis.fetch;
      const { baseUrl, tokens } = getContext();
      const clients = createHttpClient(baseUrl, {
        ...tokens, user: await createUserToken({ facsPermissions: ['llmo/can_view'] }),
      });
      const promiseHeaders = { 'x-promise-token': encodeURIComponent('it promise/token') };
      interactive = { get: (path, headers) => clients.user.get(path, { ...promiseHeaders, ...headers }) };
      deniedInteractive = { get: (path, headers) => getHttpClient().user.get(path, { ...promiseHeaders, ...headers }) };
      // Simulate only the vendor exchange. The real promise helper/client factory still run.
      sandbox.stub(ImsPromiseClient.prototype, 'exchangeToken').callsFake(async (token, encrypted) => {
        expect(token).to.equal('it promise/token');
        expect(encrypted).to.equal(false);
        exchanges.push(token);
        return { access_token: 'it-exchanged-ims-token', promise_token: 'it-rotated-token' };
      });
      // Match the existing Sentiment IT seam: only Elements are synthetic.
      // The owned PE/UM Counterfact images do not serve either Elements gateway.
      // HTTP routing, FACS, capabilities, organization checks and PostgreSQL remain real.
      globalThis.fetch = async (input, init) => {
        const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
        if (url.href === enterpriseTokenUrl) {
          return enterpriseTokenResponse(init);
        }
        const prefix = prefixes.find((value) => url.pathname.startsWith(value));
        const expectedOrigin = prefix === prefixes[1] ? 'https://api.semrush.com' : origin;
        if (url.origin !== expectedOrigin || !prefix) {
          expect(url.origin, 'No unapproved vendor/notes API reads').not.to.equal(origin);
          return originalFetch(input, init);
        }
        const id = url.pathname.slice(prefix.length).split('/')[0];
        expect(url.pathname).to.equal(`${prefix}${id}/data`);
        expect(init.method).to.equal('POST');
        const envelope = JSON.parse(init.body);
        const headers = new Headers(init.headers);
        const s2s = prefix === prefixes[1];
        expect(headers.get('authorization')).to.equal(s2s ? 'Bearer it-enterprise-access-token' : 'Bearer it-exchanged-ims-token');
        expect(headers.get('content-type')).to.equal('application/json');
        expect(envelope).not.to.have.property('render_data');
        const payload = envelope;
        expect(payload.project_id).to.equal(SERENITY_MOCK_PROJECT_ID);
        expect(payload.filters.simple.project_id).to.equal(SERENITY_MOCK_PROJECT_ID);
        expect(init.signal).to.be.instanceOf(AbortSignal);
        calls.push(id);
        requests.push({ id, payload, s2s });
        return new Response(JSON.stringify(responders.has(id) ? responders.get(id)(payload) : responses.get(id)), {
          status: failures.get(id) ?? (responses.has(id) ? 200 : 404), headers: { 'content-type': 'application/json' },
        });
      };
    });
    afterEach(() => {
      globalThis.fetch = originalFetch;
      sandbox.restore();
      Object.entries(environment).forEach(([key, value]) => {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      });
    });

    ['s2s', 'interactive'].forEach((transport) => {
      it(`${transport}: validates every section/view/bucket/catalog, exact legs and wire transport against active OpenAPI`, async () => {
        const client = transport === 's2s' ? getHttpClient().s2sSentimentRead : interactive;
        for (const [endpoint, query, legs] of modes) {
          calls.length = 0;
          requests.length = 0;
          const response = await read(client, endpoint, query);
          expect(response.status, `${endpoint}?${query}`).to.equal(200);
          expect(response.body.partial).to.equal(false);
          expect(Buffer.byteLength(JSON.stringify(response.body))).to.be.at.most(28672);
          const catalogs = [F.models, ...(endpoint === 'product-details' ? [F['detail-products']] : [])];
          expect([...calls].sort()).to.deep.equal([...catalogs, ...legs].sort());
          expect(requests.every(({ s2s }) => s2s === (transport === 's2s'))).to.equal(true);
          expect(response.body.scope).to.deep.equal({
            organizationId: ORG_1_ID,
            brand: { id: BRAND_1_ID, name: 'Test Brand' },
            projectId: SERENITY_MOCK_PROJECT_ID,
            market: { projectId: SERENITY_MOCK_PROJECT_ID, geoTargetId: 2840, languageCode: 'en' },
          });
          expect(response.body.effectiveContext.models).to.deep.equal(['search-gpt']);
          expect(response.body.effectiveContext.brand).to.equal(null);
          expect(response.body.effectiveContext.product).to.equal(endpoint === 'product-details' ? 'Sactional' : null);
          const { window, comparisonWindow } = response.body.effectiveContext;
          expect((Date.parse(window.endDate) - Date.parse(window.startDate)) / 86400000 + 1).to.equal(30);
          expect(Date.parse(comparisonWindow.endDate) + 86400000).to.equal(Date.parse(window.startDate));
          expect((Date.parse(comparisonWindow.endDate) - Date.parse(comparisonWindow.startDate)) / 86400000 + 1).to.equal(30);
          if (endpoint === 'prompt-details') {
            requests.filter(({ id }) => Object.values(P).includes(id)).forEach(({ payload }) => {
              expect(payload.filters.simple.keyword).to.equal('P');
              expect(leaves(payload.filters.advanced).map(({ col }) => col)).not.to.include('CBF_product');
              expect(leaves(payload.filters.advanced).map(({ col }) => col)).not.to.include('prompt');
            });
          }
          const bucket = new URLSearchParams(query).get('autoBucketing');
          if (bucket) {
            expect(requests.at(-1).payload.auto_bucketing).to.equal(bucket);
          }
          expect(JSON.stringify(response.body)).not.to.match(/render_data|model_name_cbf_value|semrush_sub_workspace_id|sort_columns/);
        }
        if (transport === 's2s') {
          expect(exchanges).to.deep.equal([]);
          expect(flag.called).to.equal(false); // Existing internal-identity FACS bypass.
        } else {
          expect(exchanges).to.have.length(modes.length);
          expect(flag.callCount).to.equal(modes.length);
          expect(flag.alwaysCalledWithExactly('FF_LLMO-3026', 'AAAAAAAABBBBBBBBCCCCCCCC@AdobeOrg')).to.equal(true);
        }
      });
    });

    it('LLMO-9912: reads a UUIDv7 brand through HTTP authorization and PostgreSQL while rejecting a foreign organization', async () => {
      const newBrandId = '01900000-0000-7000-8000-000000000002';
      await fixture('PATCH', `brands?id=eq.${BRAND_1_ID}`, { semrush_sub_workspace_id: null });
      await fixture('POST', 'brands', {
        id: newBrandId,
        organization_id: ORG_1_ID,
        name: 'UUIDv7 brand',
        status: 'pending',
        origin: 'human',
        semrush_sub_workspace_id: SERENITY_MOCK_WORKSPACE_ID,
        updated_by: 'seed',
      });
      await fixture('PATCH', `brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`, { brand_id: newBrandId });
      const path = `${base.replace(BRAND_1_ID, newBrandId)}/filters?dimension=models`;

      const result = await interactive.get(path);
      expect(result.status, JSON.stringify(result.body)).to.equal(200);
      expect(validators.filters[200]['application/json'](result.body)).to.equal(true);
      expect(result.body.scope.brand).to.deep.equal({ id: newBrandId, name: 'UUIDv7 brand' });
      expect(result.body.scope.projectId).to.equal(SERENITY_MOCK_PROJECT_ID);
      expect(calls).to.deep.equal([F.models, F.models]);
      expect(exchanges).to.have.length(1);

      calls.length = 0;
      exchanges.length = 0;
      const rejected = await interactive.get(path.replace(ORG_1_ID, ORG_2_ID));
      expect(rejected.status).to.equal(403);
      expect(calls).to.deep.equal([]);
      expect(exchanges).to.deep.equal([]);
    });

    it('denies missing S2S capabilities/tenancy and interactive FACS permission on every dispatch before vendor reads or exchange', async () => {
      const foreignBrand = 'af000000-0000-4000-8000-000000000001';
      await fixture('POST', 'brands', {
        id: foreignBrand,
        organization_id: ORG_1_ID,
        name: 'Other owned brand',
        status: 'pending',
        origin: 'human',
        updated_by: 'seed',
      });
      await fixture('POST', 'brand_to_semrush_projects', {
        brand_id: foreignBrand,
        semrush_project_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        semrush_location_id: 2840,
        language: 'en',
        deleted_at: null,
        updated_by: 'seed',
      });
      for (const [endpoint, query] of modes) {
        for (const client of [getHttpClient().s2sConsumerReadOnly, getHttpClient().s2sConsumerReadAll, deniedInteractive]) {
          expect((await read(client, endpoint, query)).status, `${endpoint}?${query}`).to.equal(403);
        }
        const foreignOrg = await interactive.get(`${base.replace(ORG_1_ID, ORG_2_ID)}/${endpoint}?${query}`);
        expect(foreignOrg.status).to.equal(403);
        expect((await read(getHttpClient().s2sSentimentRead, endpoint, `${query}&projectId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`)).status).to.equal(403);
        expect((await read(interactive, endpoint, `${query}&projectId=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`)).status).to.equal(403);
      }
      expect(calls).to.deep.equal([]);
      expect(exchanges).to.deep.equal([]);
    });

    it('rejects mismatched/missing products and fail-closed FACS rollout before vendor reads', async () => {
      for (const [endpoint, query] of modes) {
        for (const product of [undefined, 'ASO', 'invalid']) {
          expect((await read(interactive, endpoint, query, { 'x-product': product })).status).to.equal(403);
        }
      }
      flag.rejects(new Error('simulated flag service unavailable'));
      expect((await read(interactive, 'dashboard')).status).to.equal(503);
      expect(calls).to.deep.equal([]);
      expect(exchanges).to.deep.equal([]);
    });

    it('enforces real brand-scoped FACS state grants and revocation on every dispatch', async () => {
      const rbacMock = await startSemrushRbacMock();
      try {
        trustSemrushRbacMock(sandbox);
        const subjectId = 's09grantee123@AdobeID';
        const email = 's09-grantee@example.com';
        const membership = sandbox.stub(ImsClient.prototype, 'getImsAdminOrganizations')
          .resolves([{ orgRef: 'AAAAAAAABBBBBBBBCCCCCCCC@AdobeOrg' }]);
        const profile = sandbox.stub(ImsClient.prototype, 'getImsAdminProfile').resolves({ email });
        const { baseUrl, tokens } = getContext();
        const clients = createHttpClient(baseUrl, {
          ...tokens,
          user: await createFacsSubjectToken({ sub: subjectId, trialEmail: 'test-trial@example.com' }),
        });
        const scopedReader = {
          get: (path, headers) => clients.user.get(path, {
            'x-promise-token': encodeURIComponent('it promise/token'), ...headers,
          }),
        };
        expect((await read(scopedReader, 'dashboard')).status).to.equal(403);
        const created = await getHttpClient().facsManager.post('/state/access-mappings', {
          subjectType: 'user',
          subjectId,
          resourceType: 'brand',
          resourceId: BRAND_1_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(created.status).to.equal(201);
        expect(membership.calledOnce).to.equal(true);
        expect(profile.calledWith(subjectId)).to.equal(true);
        expect(rbacMock.requests.find(({ method }) => method === 'POST')).to.include({
          pathname: `/apis/v4/entsol/user-manager/v0/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/members`,
        }).and.have.property('body').that.deep.equals({
          members: [email], role: 'role/workspace/viewer',
        });
        for (const [endpoint, query] of modes) {
          expect((await read(scopedReader, endpoint, query)).status).to.equal(200);
        }
        membership.resetHistory();
        const revoked = await getHttpClient().facsManager.delete(`/state/access-mappings/${created.body.id}`);
        expect(revoked.status).to.equal(200);
        expect(revoked.body.grantedCapabilities).to.deep.equal([]);
        expect(membership.called).to.equal(false);
        expect(rbacMock.requests.find(({ method }) => method === 'DELETE')).to.include({
          pathname: `/apis/v4/entsol/user-manager/v0/workspaces/${SERENITY_MOCK_WORKSPACE_ID}/members`,
        }).and.have.property('body').that.deep.equals({ members: [email] });
        calls.length = 0;
        exchanges.length = 0;
        for (const [endpoint, query] of modes) {
          expect((await read(scopedReader, endpoint, query)).status).to.equal(403);
        }
        expect(calls).to.deep.equal([]);
        expect(exchanges).to.deep.equal([]);
      } finally {
        await rbacMock.close();
      }
    });
    it('fetches only the selected table and preserves failed null blocks', async () => {
      const page = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard?section=performance&view=start-end&limit=2&offset=5`);
      expect(page.status).to.equal(200);
      expect(calls).to.deep.equal([F.models, T.performanceStartEnd]);
      expect(page.body.tables.performanceStartEnd.nextOffset).to.equal(7);
      responses.set(T.performanceStartEnd, null);
      const failed = await getHttpClient().s2sSentimentRead.get(`${base}/dashboard?section=performance&view=start-end`);
      expect(failed.status).to.equal(200);
      expect(failed.body.partial).to.equal(true);
      expect(failed.body.tables.performanceStartEnd).to.equal(null);
    });
    it('resolves F7 only for selected trend and fails closed on capped F6 and failed F7', async () => {
      const client = getHttpClient().s2sSentimentRead;
      const trend = await client.get(`${base}/product-details?product=Sactional&section=trend&legacyTag=$abv_tags$intent`);
      expect(trend.status).to.equal(200);
      expect(calls).to.deep.equal([F.models, F['detail-products'], F['legacy-tags'], D.historicalTrend]);
      expect(trend.body.annotationAvailability.separateApi).to.equal('unverified');
      calls.length = 0;
      responses.get(F['detail-products']).blocks.value_statistics = [{ rowCount: 50000 }];
      expect((await client.get(`${base}/product-details?product=Sactional`)).status).to.equal(503);
      expect(calls).to.deep.equal([F.models, F['detail-products']]);
      responses.get(F['detail-products']).blocks.value_statistics = [{ rowCount: 2 }];
      responses.set(F['legacy-tags'], null);
      calls.length = 0;
      expect((await client.get(`${base}/product-details?product=Sactional&section=trend&legacyTag=x`)).status).to.equal(503);
      expect(calls).to.deep.equal([F.models, F['detail-products'], F['legacy-tags']]);
    });
    it('paginates rankings and distinguishes malformed KPI blocks from successful empty cards', async () => {
      const client = getHttpClient().s2sSentimentRead;
      const page = await client.get(`${base}/product-details?product=Sactional&section=rankings&limit=2&offset=5&sortBy=responses`);
      expect(page.status).to.equal(200);
      expect(calls).to.deep.equal([F.models, F['detail-products'], D.rankings]);
      expect(page.body.tables.productRankings.nextOffset).to.equal(7);
      responses.set(D.mentions, { blocks: { firstSectionMainValue: [] } });
      responses.set(D.shareOfVoice, { blocks: { firstSectionMainValue: [{ firstSectionMainValue: false }] } });
      const metrics = await client.get(`${base}/product-details?product=Sactional&section=metrics`);
      expect(metrics.status).to.equal(200);
      expect(metrics.body.metrics.mentions).to.equal(null);
      expect(metrics.body.partial).to.equal(true);
      expect(metrics.body.errors.map(({ block }) => block)).to.deep.equal(['shareOfVoice']);
    });
    it('executes rankings prompt actions from both entry points and keeps full text lazy', async () => {
      for (const section of ['all', 'rankings']) {
        // eslint-disable-next-line no-await-in-loop
        const source = await getHttpClient().s2sSentimentRead.get(`${base}/product-details?product=Sactional&section=${section}`);
        expect(source.status).to.equal(200);
        const action = source.body.actions.items.find(({ operationId }) => operationId === 'getProductAnalysisPromptDetails');
        const parameters = { ...source.body.actions.context, ...action.bodyOverrides };
        const search = queryString(parameters);
        calls.length = 0;
        // eslint-disable-next-line no-await-in-loop
        const destination = await getHttpClient().s2sSentimentRead.get(`${base}/prompt-details?${search}`);
        expect(destination.status).to.equal(200);
        expect(destination.body.effectiveContext.prompt).to.equal(source.body.tables.productRankings.items[0].prompt);
        expect(destination.body.effectiveContext.models).to.deep.equal(action.bodyOverrides.models);
        expect(destination.body.filterCoverage.sources.notApplied).to.include('product');
        expect(calls).not.to.include(F.products);
        expect(calls).not.to.include(F['detail-products']);
        expect(calls.filter((id) => Object.values(P).includes(id)).sort()).to.deep.equal([P.sourcesDateRange, P.queryFanout, P.responses, P.visibilityWeek, P.rankings].sort());
        expect(calls).not.to.include(P.response);
        expect(Buffer.byteLength(JSON.stringify(destination.body))).to.be.at.most(28672);
      }
    });
    it('resolves response-brand separately, fails closed, and retains partial/empty/notes semantics', async () => {
      const client = getHttpClient().s2sSentimentRead;
      const selected = await client.get(`${base}/prompt-details?prompt=P&section=responses&responseBrand=Lovesac&limit=2&offset=5`);
      expect(selected.status).to.equal(200);
      expect(calls).to.deep.equal([F.models, F['response-brands'], P.responses]);
      expect(selected.body.tables.responses.nextOffset).to.equal(7);
      responses.get(F['response-brands']).blocks.value_statistics = [{ rowCount: 50000 }];
      calls.length = 0;
      expect((await client.get(`${base}/prompt-details?prompt=P&section=responses&responseBrand=Lovesac`)).status).to.equal(503);
      expect(calls).to.deep.equal([F.models, F['response-brands']]);
      responses.set(P.sourcesDateRange, { blocks: { data: [] } });
      responses.set(P.queryFanout, null);
      const partial = await client.get(`${base}/prompt-details?prompt=P`);
      expect(partial.status).to.equal(200);
      expect(partial.body.tables.sources.items).to.deep.equal([]);
      expect(partial.body.tables.queryFanout).to.equal(null);
      expect(partial.body.partial).to.equal(true);
      expect(partial.body.annotationAvailability.separateApi).to.equal('unverified');
      expect(partial.body.notes.length).to.be.greaterThan(0);
    });

    it('enforces active Serenity and own non-parent workspace in PostgreSQL on every dispatch and both transports', async () => {
      for (const [patch, status, error] of [
        [{ semrush_sub_workspace_id: null }, 409, 'semrushProvisioningIncomplete'],
        [{ semrush_sub_workspace_id: SERENITY_ORG_PARENT_WS_ID }, 409, 'invalidRequest'],
      ]) {
        await fixture('PATCH', `brands?id=eq.${BRAND_1_ID}`, patch);
        for (const [endpoint, query] of modes) {
          for (const client of [getHttpClient().s2sSentimentRead, interactive]) {
            const result = await client.get(`${base}/${endpoint}?${query}`);
            expect(result.status, `${endpoint}?${query}`).to.equal(status);
            expect(result.body.error).to.equal(error);
          }
        }
      }
      await fixture('PATCH', `brands?id=eq.${BRAND_1_ID}`, { semrush_sub_workspace_id: SERENITY_MOCK_WORKSPACE_ID });
      await fixture('PATCH', `feature_flags?organization_id=eq.${ORG_1_ID}&flag_name=eq.serenity`, { flag_value: false });
      for (const [endpoint, query] of modes) {
        for (const client of [getHttpClient().s2sSentimentRead, interactive]) {
          const result = await read(client, endpoint, query);
          expect(result.status).to.equal(404);
          expect(result.body.error).to.equal('serenityInactive');
        }
      }
      expect(calls).to.deep.equal([]);
      expect(exchanges).to.deep.equal([]);
    });

    it('resolves zero/one/multiple owned markets and excludes deleted/non-UUID projects without vendor reads', async () => {
      await fixture('DELETE', `brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`);
      for (const [endpoint, query] of modes) {
        for (const client of [getHttpClient().s2sSentimentRead, interactive]) {
          expect((await read(client, endpoint, query)).status).to.equal(404);
        }
      }
      await seedProject();
      await fixture('POST', 'brand_to_semrush_projects', {
        brand_id: BRAND_1_ID,
        semrush_project_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        semrush_location_id: 2840,
        language: 'es',
        deleted_at: null,
        updated_by: 'seed',
      });
      await fixture('POST', 'brand_to_semrush_projects', {
        brand_id: BRAND_1_ID,
        semrush_project_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        semrush_location_id: 2840,
        language: 'de',
        deleted_at: '2026-10-01T00:00:00Z',
        updated_by: 'seed',
      });
      await fixture('POST', 'brand_to_semrush_projects', {
        brand_id: BRAND_1_ID,
        semrush_project_id: 'not-a-project-uuid',
        semrush_location_id: 2840,
        language: 'fr',
        deleted_at: null,
        updated_by: 'seed',
      });
      for (const [endpoint, query] of modes) {
        for (const client of [getHttpClient().s2sSentimentRead, interactive]) {
          const result = await read(client, endpoint, query);
          expect(result.status).to.equal(endpoint === 'filters' ? 200 : 400);
          expect(result.body.markets).to.have.length(2);
          expect(result.body.markets.map(({ projectId }) => projectId).sort()).to.deep.equal([
            SERENITY_MOCK_PROJECT_ID, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          ].sort());
          expect(JSON.stringify(result.body)).not.to.match(/deleted_at|updated_by|brand_id|workspace/);
          expect((await read(client, endpoint, `${query}&projectId=cccccccc-cccc-4ccc-8ccc-cccccccccccc`)).status).to.equal(403);
        }
      }
      expect(calls).to.deep.equal([]);
      expect(exchanges).to.deep.equal([]);
      const selected = await read(interactive, 'dashboard', `projectId=${SERENITY_MOCK_PROJECT_ID}&section=concepts`);
      expect(selected.status).to.equal(200);
      expect(calls).to.deep.equal([F.models, T.conceptMentions]);
    });

    it('rejects canonical-input, UUID, selector, AST, byte and pagination violations before catalogs or promise exchange', async () => {
      const leaf = (val = 'x') => ({ col: 'prompt', op: 'contains', val });
      const group = (filters) => ({ op: 'and', filters });
      const ast = (value) => `advancedFilters=${encodeURIComponent(JSON.stringify(value))}`;
      const invalid = [
        ['dashboard', 'section=performance'],
        ['dashboard', 'section=trend&view=start-end'],
        ['dashboard', 'section=unknown'],
        ['dashboard', 'elementId=x'], ['dashboard', 'path=/vendor'], ['dashboard', 'filters={}'],
        ['dashboard', 'segment=x'], ['dashboard', 'modelScope=all&models=search-gpt'],
        ['dashboard', 'projectId=invalid'], ['dashboard', 'models=x&models=x'],
        ['dashboard', 'startDate=2026-10-01'], ['dashboard', 'endDate=2026-02-30'],
        ['dashboard', 'startDate=2026-10-05&endDate=2026-10-01'],
        ['dashboard', 'comparisonStartDate=2026-10-01'],
        ['dashboard', 'comparisonStartDate=2026-10-05&comparisonEndDate=2026-10-01'],
        ['dashboard', 'section=concepts&limit=0'], ['dashboard', 'section=concepts&limit=101'],
        ['dashboard', 'section=concepts&offset=-1'], ['dashboard', 'section=concepts&offset=10001'],
        ['dashboard', 'section=concepts&sortBy=mentions%20desc'],
        ['dashboard', ast(leaf())], ['dashboard', ast(group([group([group([group([group([leaf()])])])])]))],
        ['dashboard', ast(group(Array.from({ length: 50 }, () => leaf())))],
        ['dashboard', ast(group([leaf('x'.repeat(513))]))],
        ['dashboard', `advancedFilters=${encodeURIComponent(`${' '.repeat(4096)}${JSON.stringify(group([leaf()]))}`)}`],
        ['dashboard', `product=${'x'.repeat(8193)}`],
        ['dashboard', ast(group([{ col: 'tags', op: 'eq', val: 'x' }]))],
        ['dashboard', `product=Sactional&${ast(group([leaf(), { col: 'tags', op: 'contains', val: 'x' }]))}`],
        ['filters', 'dimension=all&limit=5'], ['filters', 'dimension=invalid'],
        ['product-details', ''], ['product-details', 'product=%20'], ['product-details', 'product=a&product=b'],
        ['product-details', 'product=a&limit=5'], ['product-details', 'product=a&section=rankings&legacyTag=x'],
        ['product-details', 'product=Sactional&section=metrics&offset=0'],
        ['prompt-details', ''], ['prompt-details', 'prompt=%20'], ['prompt-details', 'prompt=a&prompt=b'],
        ['prompt-details', 'prompt=P&section=sources'], ['prompt-details', 'prompt=P&section=visibility&autoBucketing=date'],
        ['prompt-details', 'prompt=P&section=visibility&limit=1'],
        ['prompt-details', 'prompt=P&section=response&responseDate=2026-10-05'],
        ['prompt-details', `prompt=P&section=responses&${ast(group([leaf()]))}`],
        ['prompt-details', `prompt=P&${ast(group([{ col: 'tags', op: 'contains', val: 'x' }]))}`],
      ];
      for (const [endpoint, query] of invalid) {
        for (const client of [getHttpClient().s2sSentimentRead, interactive]) {
          expect((await read(client, endpoint, query)).status, `${endpoint}?${query.slice(0, 100)}`).to.equal(400);
        }
      }
      for (const id of [ORG_1_ID, BRAND_1_ID]) {
        expect((await interactive.get(`${base.replace(id, 'invalid')}/dashboard`)).status).to.equal(400);
      }
      expect(calls).to.deep.equal([]);
      expect(exchanges).to.deep.equal([]);
    });

    it('preserves repeated model/tag selection, exact keywords, unequal dates and per-element filter coverage', async () => {
      const tags = ['$abv_tags$intent__Commercial', '$abv_tags$intent__Task'];
      responses.set(F.tags, { blocks: { value: tags.map((value) => ({ value })), value_statistics: [{ rowCount: 2 }] } });
      const context = {
        prompt: ' Exact prompt ',
        product: 'Brand fallback, not a dashboard product',
        models: ['ChatGPT', 'Claude'],
        tags,
        startDate: '2026-09-06',
        endDate: '2026-10-05',
        comparisonStartDate: '2026-08-01',
        comparisonEndDate: '2026-08-03',
      };
      const result = await read(interactive, 'prompt-details', queryString(context));
      expect(result.status).to.equal(200);
      expect(result.body.effectiveContext.models).to.deep.equal(['search-gpt', 'claude-sonnet-4']);
      expect(result.body.effectiveContext.prompt).to.equal(context.prompt);
      expect(result.body.effectiveContext.tags).to.deep.equal(tags);
      expect(result.body.effectiveContext.comparisonWindow).to.deep.equal({ startDate: '2026-08-01', endDate: '2026-08-03' });
      expect(calls).not.to.include(F.products);
      expect(calls).not.to.include(F['detail-products']);
      expect(calls).not.to.include(F['response-brands']);
      for (const { id, payload } of requests.filter(({ id: elementId }) => Object.values(P).includes(elementId))) {
        expect(payload.filters.simple.keyword).to.equal(context.prompt);
        const nodes = leaves(payload.filters.advanced);
        expect(nodes.map(({ col }) => col)).not.to.include('CBF_product');
        expect(nodes.map(({ col }) => col)).not.to.include('CBF_brand');
        if (id === P.queryFanout) {
          expect(nodes.map(({ col }) => col)).to.deep.equal([
            'CBF_date__start', 'CBF_date__end', 'CBF_date__start_comparison', 'CBF_date__end_comparison',
          ]);
          expect(result.body.filterCoverage.queryFanout.notApplied).to.include.members(['models', 'modelScope', 'tags', 'product']);
        } else {
          expect(nodes.filter(({ col }) => col === 'CBF_model').map(({ val }) => val)).to.deep.equal(['search-gpt', 'claude-sonnet-4']);
          expect(nodes.filter(({ col }) => col === 'CBF_tags').map(({ val }) => val)).to.deep.equal(tags);
        }
      }
      calls.length = 0;
      requests.length = 0;
      const all = await read(interactive, 'dashboard', 'section=performance&view=date-range&modelScope=all');
      expect(all.body.effectiveContext).to.include({ modelScope: 'all' });
      expect(all.body.effectiveContext.models).to.deep.equal([]);
      expect(calls).to.deep.equal([T.performanceDateRange]);
      expect(leaves(requests[0].payload.filters.advanced).map(({ col }) => col)).not.to.include('CBF_model');
      responses.set(F.dates, { blocks: { value: [{ value: '2016-02-29' }, { value: '2026-10-05' }], value_statistics: [{ rowCount: 2 }] } });
      calls.length = 0;
      const historical = await read(interactive, 'dashboard', 'section=concepts&datePreset=all-time');
      expect(historical.body.effectiveContext.window).to.deep.equal({ startDate: '2016-02-29', endDate: '2026-10-05' });
      expect(calls).to.deep.equal([F.dates, F.models, T.conceptMentions]);
      responses.get(F.dates).blocks.value_statistics = [{ rowCount: 3 }];
      calls.length = 0;
      expect((await read(interactive, 'dashboard', 'section=concepts&datePreset=all-time')).status).to.equal(503);
      expect(calls).to.deep.equal([F.dates]);
    });

    it('preserves nested conditions through data and actions and omits incompatible prompt actions without weakening the AST', async () => {
      const advancedFilters = {
        op: 'or',
        filters: [
          { col: 'prompt', op: 'contains', val: 'sectional' },
          { op: 'and', filters: [{ col: 'prompt', op: 'not_contains', val: 'chair' }] },
        ],
      };
      for (const section of ['all', 'rankings']) {
        const query = queryString({ product: 'Sactional', section, advancedFilters });
        const source = await read(interactive, 'product-details', query);
        expect(source.status).to.equal(200);
        expect(source.body.actions.context.advancedFilters).to.deep.equal(advancedFilters);
        expect(source.body.actions.omittedReason).to.include('cannot apply');
        expect(source.body.actions.items.some(({ operationId }) => operationId === 'getProductAnalysisPromptDetails')).to.equal(false);
        requests.filter(({ id }) => Object.values(D).includes(id)).forEach(({ payload }) => {
          expect(payload.filters.advanced.filters).to.deep.include(advancedFilters);
        });
        for (const action of source.body.actions.items) {
          const parameters = { ...source.body.actions.context, ...action.bodyOverrides };
          expect(parameters.advancedFilters).to.deep.equal(advancedFilters);
          const destination = { getProductAnalysisProductDetails: 'product-details', getProductAnalysisDashboard: 'dashboard', getProductAnalysisFilters: 'filters' }[action.operationId];
          expect((await read(interactive, destination, queryString(parameters))).status).to.equal(200);
        }
      }
      const tagsAst = {
        op: 'and',
        filters: [
          { col: 'tags', op: 'contains', val: 'Commercial' },
          { op: 'or', filters: [{ col: 'tags', op: 'not_contains', val: 'Task' }] },
        ],
      };
      const source = await read(interactive, 'prompt-details', queryString({
        prompt: 'P', section: 'sources', view: 'date-range', advancedFilters: tagsAst,
      }));
      expect(source.status).to.equal(200);
      const action = source.body.actions.items.find(({ label }) => label === 'Switch sources view');
      calls.length = 0;
      requests.length = 0;
      const result = await read(interactive, 'prompt-details', queryString({ ...source.body.actions.context, ...action.bodyOverrides }));
      expect(result.status).to.equal(200);
      expect(calls).to.deep.equal([F.models, P.sourcesLatest]);
      expect(requests.at(-1).payload.filters.advanced.filters).to.deep.include(tagsAst);
      expect(leaves(requests.at(-1).payload.filters.advanced).find(({ col }) => col === 'CBF_date__end').op).to.equal('eq');
    });

    it('paginates real simulated pages through selected legs with exact/unknown totals, stable sorts and empty last pages', async () => {
      const cases = [
        ['dashboard', 'section=concepts', T.conceptMentions, 'conceptMentions', 'mentions desc', 'product_name asc'],
        ['dashboard', 'section=performance&view=date-range', T.performanceDateRange, 'performanceDateRange', 'responses_with_mentions desc', 'product_name asc'],
        ['dashboard', 'section=performance&view=start-end', T.performanceStartEnd, 'performanceStartEnd', 'responses_with_mentions_end desc', 'product_name asc'],
        ['product-details', 'product=Sactional&section=rankings', D.rankings, 'productRankings', 'mentions desc', 'volume desc'],
        ['prompt-details', 'prompt=P&section=sources&view=date-range', P.sourcesDateRange, 'sources', 'citations desc', 'source_url asc'],
        ['prompt-details', 'prompt=P&section=sources&view=latest', P.sourcesLatest, 'sources', 'position asc', 'source_url asc'],
        ['prompt-details', 'prompt=P&section=query-fanout', P.queryFanout, 'queryFanout', 'count desc', 'query asc'],
        ['prompt-details', 'prompt=P&section=responses', P.responses, 'responses', 'date desc', 'model asc'],
        ['prompt-details', 'prompt=P&section=rankings', P.rankings, 'promptRankings', 'position_end_sort_col asc', 'brand_name asc'],
      ];
      for (const [endpoint, query, id, block, primary, tie] of cases) {
        const raw = structuredClone(responses.get(id));
        const corpus = Array.from({ length: 3 }, (_, index) => ({
          ...raw.blocks.data[0],
          ...(id === D.rankings ? { prompt: `Prompt ${index}` } : {}),
          ...(Object.values(T).includes(id) ? { product_name: `Product ${index}` } : {}),
          ...(id === P.queryFanout ? { query: `Query ${index}` } : {}),
        }));
        responders.set(id, (payload) => ({
          ...raw,
          blocks: {
            ...raw.blocks,
            data: corpus.slice(payload.pagination.offset, payload.pagination.offset + payload.pagination.limit),
            data_statistics: [{ rowCount: 3 }],
          },
        }));
        const first = await read(interactive, endpoint, `${query}&limit=2`);
        expect(first.body.tables[block]).to.include({ returned: 2, total: 3, nextOffset: 2 });
        const action = first.body.actions.items.find(({ bodyOverrides }) => bodyOverrides.offset === 2);
        expect(action).not.to.equal(undefined);
        const destination = queryString({ ...first.body.actions.context, ...action.bodyOverrides });
        calls.length = 0;
        requests.length = 0;
        const last = await read(interactive, endpoint, destination);
        expect(last.body.tables[block]).to.include({
          offset: 2, returned: 1, total: 3, hasMore: false, nextOffset: null,
        });
        expect(requests.filter(({ id: callId }) => !Object.values(F).includes(callId)).map(({ id: callId }) => callId)).to.deep.equal([id]);
        expect(requests.at(-1).payload.pagination.sort_columns).to.include.members([primary, tie]);
        const empty = await read(interactive, endpoint, `${query}&limit=2&offset=3`);
        expect(empty.body.tables[block]).to.include({ returned: 0, total: 3, nextOffset: null });
        expect(empty.body.tables[block].items).to.deep.equal([]);
        responders.set(id, (payload) => {
          const blocks = { ...raw.blocks, data: corpus.slice(payload.pagination.offset, payload.pagination.offset + payload.pagination.limit) };
          delete blocks.data_statistics;
          return { ...raw, blocks };
        });
        const unknown = await read(interactive, endpoint, `${query}&limit=2`);
        expect(unknown.body.tables[block]).to.include({
          total: null, totalAvailable: null, nextOffset: 2, complete: true,
        });
      }
    });

    it('budgets market and catalog ambiguity envelopes instead of bypassing the default output limit', async () => {
      await fixture('POST', 'brand_to_semrush_projects', Array.from({ length: 400 }, (_, index) => ({
        brand_id: BRAND_1_ID,
        semrush_project_id: `b0000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        semrush_location_id: 3000 + index,
        language: 'en',
        deleted_at: null,
        updated_by: 'seed',
      })));
      for (const [endpoint, query] of [
        ['filters', ''], ['dashboard', ''], ['product-details', 'product=Sactional'], ['prompt-details', 'prompt=P'],
      ]) {
        const result = await read(interactive, endpoint, query);
        expect(result.status).to.equal(400);
        expect(result.body.error).to.equal('outputBudgetExceeded');
        expect(Buffer.byteLength(JSON.stringify(result.body))).to.be.at.most(28672);
      }
      expect(calls).to.deep.equal([]);
      await fixture('DELETE', `brand_to_semrush_projects?brand_id=eq.${BRAND_1_ID}`);
      await seedProject();
      responses.set(F.brands, {
        blocks: {
          value: Array.from({ length: 80 }, (_, index) => ({
            value: `Value ${index} ${'x'.repeat(450)}`, label: 'Shared', brand_count: 1,
          })),
          value_statistics: [{ rowCount: 80 }],
        },
      });
      for (const [endpoint, query] of [['filters', 'dimension=models&brand=Shared'], ['dashboard', 'section=concepts&brand=Shared']]) {
        const result = await read(interactive, endpoint, query);
        expect(result.status).to.equal(400);
        expect(result.body.error).to.equal('outputBudgetExceeded');
        expect(Buffer.byteLength(JSON.stringify(result.body))).to.be.at.most(28672);
      }
      expect(calls.every((id) => [F.models, F.brands].includes(id))).to.equal(true);
    });

    it('keeps main/detail/response catalogs distinct and fails closed on incomplete, failed, capped or ambiguous sources', async () => {
      const selections = [
        ['dashboard', 'section=concepts&brand=Lovesac', F.brands],
        ['dashboard', 'section=concepts&product=Sactional', F.products],
        ['dashboard', 'section=concepts&tags=hierarchy', F.tags],
        ['product-details', 'product=Sactional&section=rankings', F['detail-products']],
        ['prompt-details', 'prompt=P&section=responses&responseBrand=Lovesac', F['response-brands']],
      ];
      for (const [endpoint, query, id] of selections) {
        const complete = structuredClone(responses.get(id));
        // F4's statistic counts raw rows, so only a missing or capped F4 tree is incomplete.
        const incomplete = id === F.tags
          ? [null, { blocks: { value: Array.from({ length: 50000 }, (_, index) => ({ value: `T${index}` })) } }]
          : [
            null,
            { ...complete, blocks: { ...complete.blocks, value_statistics: [{ rowCount: 50000 }] } },
            { ...complete, blocks: { ...complete.blocks, value_statistics: [{ rowCount: complete.blocks.value.length + 1 }] } },
          ];
        for (const raw of incomplete) {
          responses.set(id, raw);
          calls.length = 0;
          expect((await read(interactive, endpoint, query)).status).to.equal(503);
          expect(calls).to.deep.equal([F.models, id]);
        }
        if (id === F.tags) {
          responses.set(id, { blocks: { value: [{ value: 'hierarchy' }], value_statistics: [{ rowCount: 112 }] } });
          expect((await read(interactive, endpoint, query)).status).to.equal(200);
        }
        const selectionKey = { [F.tags]: 'tags', [F.brands]: 'brand', [F['response-brands']]: 'responseBrand' }[id] ?? 'product';
        const selection = new URLSearchParams(query).get(selectionKey);
        responses.set(id, {
          blocks: {
            value: [{ value: 'Option A', label: selection }, { value: 'Option B', label: selection }],
            value_statistics: [{ rowCount: 2 }],
          },
        });
        calls.length = 0;
        const ambiguous = await read(interactive, endpoint, query);
        expect(ambiguous.status).to.equal(400);
        expect(ambiguous.body.error).to.equal('ambiguousSelection');
        expect(calls).to.deep.equal([F.models, id]);
        responses.set(id, complete);
      }
    });

    it('uses the existing promise helper and rejects missing/expired promise credentials without Element reads', async () => {
      for (const [endpoint, query] of modes) {
        expect((await read(interactive, endpoint, query, { 'x-promise-token': undefined })).status).to.equal(401);
      }
      expect(exchanges).to.deep.equal([]);
      ImsPromiseClient.prototype.exchangeToken.rejects(new Error('simulated expired vendor token'));
      for (const [endpoint, query] of modes) {
        const result = await read(interactive, endpoint, query);
        expect(result.status).to.equal(401);
        expect(result.body.message).to.equal('Invalid or expired promise token');
      }
      expect(calls).to.deep.equal([]);
      const result = await read(getHttpClient().s2sSentimentRead, 'dashboard', 'section=concepts', { 'x-promise-token': 'ignored-on-s2s' });
      expect(result.status).to.equal(200);
      expect(calls).to.deep.equal([F.models, T.conceptMentions]);
    });

    it('keeps failed blocks sanitized and separate from successful empty/null/numeric/sentinel results', async () => {
      responses.set(D.shareOfVoice, { blocks: { firstSectionMainValue: [{ firstSectionMainValue: null }] } });
      responses.set(D.mentions, { blocks: { firstSectionMainValue: [{ firstSectionMainValue: '0' }] } });
      responses.set(D.visibility, { blocks: { firstSectionMainValue: [{ firstSectionMainValue: '0.25' }] } });
      responses.set(D.averagePosition, { blocks: { firstSectionMainValue: [{ firstSectionMainValue: -999 }] } });
      const metrics = await read(interactive, 'product-details', 'product=Sactional&section=metrics');
      expect(metrics.body.metrics).to.deep.equal({
        shareOfVoice: null, mentions: 0, visibility: 0.25, averagePosition: -999,
      });
      expect(metrics.body.partial).to.equal(false);
      for (const id of [M.changes, M.historicalTrend, T.performanceDateRange]) {
        failures.set(id, 429);
        responses.set(id, { message: 'private vendor configuration and internal query' });
      }
      const dashboard = await read(interactive, 'dashboard');
      expect(dashboard.status).to.equal(200);
      expect(dashboard.body.partial).to.equal(true);
      expect(dashboard.body.errors.map(({ block }) => block).sort()).to.deep.equal(['changes', 'historicalTrend', 'performanceDateRange'].sort());
      expect(dashboard.body.charts).to.deep.equal({ changes: null, historicalTrend: null });
      expect(dashboard.body.tables.performanceDateRange).to.equal(null);
      expect(JSON.stringify(dashboard.body)).not.to.include('private vendor');
      expect(calls.filter((id) => id === M.changes)).to.have.length(1); // Reuse the service's no-replay policy.
      const dates = { startDate: '2026-09-06', endDate: '2026-10-05' };
      responses.get(P.rankings).blocks.userVariables = [{ closest_start_date: '2026-09-07', closest_end_date: '2026-10-04' }];
      const rankings = await read(interactive, 'prompt-details', queryString({ prompt: 'P', section: 'rankings', ...dates }));
      expect(rankings.body.effectiveContext.window).to.deep.equal(dates);
      expect(rankings.body.closestDates).to.deep.equal({ startDate: '2026-09-07', endDate: '2026-10-04' });
      for (const [id, bucket] of [[P.visibilityWeek, 'week'], [P.visibilityMonth, 'month']]) {
        responses.set(id, {
          blocks: {
            lines: [
              { legend: 'ChatGPT', x: '2026-09-06', y: '0.25' },
              { legend: 'ChatGPT', x: '2026-09-06', y: null },
              { legend: 'ChatGPT', x: '2026-10-04', y: '0' },
            ],
            notes: [{ date: '2026-09-06', noteTitle: 'Backfill boundary', noteDescription: 'Retained Elements note' }],
          },
        });
        const result = await read(interactive, 'prompt-details', `prompt=P&section=visibility&autoBucketing=${bucket}`);
        expect(result.body.charts.promptVisibility.series[0].points).to.deep.equal([
          ['2026-09-06', 0.25], ['2026-09-06', null], ['2026-10-04', 0],
        ]);
        expect(result.body.notes[0].description).to.equal('Retained Elements note');
        expect(result.body.annotationAvailability).to.include({ elements: 'available', separateApi: 'unverified' });
        expect(result.body.annotationAvailability.reason).to.include('approved delivery exception');
      }
      responses.get(P.responses).blocks.data = ['true', 'false', 'unknown'].map((brandMentioned) => ({
        date: '2026-10-05',
        model: 'search-gpt',
        prompt: 'P',
        response: 'x'.repeat(600),
        brand_mentioned: brandMentioned,
      }));
      responses.get(P.responses).blocks.data_statistics = [{ rowCount: 3 }];
      const previews = await read(interactive, 'prompt-details', 'prompt=P&section=responses');
      expect(previews.body.tables.responses.items.map(({ brandMentioned }) => brandMentioned)).to.deep.equal([true, false, null]);
      previews.body.tables.responses.items.forEach(({ responsePreview, truncated }) => {
        expect(Buffer.byteLength(responsePreview)).to.equal(512);
        expect(truncated).to.equal(true);
      });
      responses.set(P.response, { blocks: { value: [] } });
      const empty = await read(interactive, 'prompt-details', 'prompt=P&section=response&models=search-gpt&responseDate=2026-10-05');
      expect(empty.body.response).to.equal(null);
      expect(empty.body.partial).to.equal(false);
      responses.set(P.response, productAnalysisResponses().get(P.response));
      const truncated = await read(interactive, 'prompt-details', 'prompt=P&section=response&models=search-gpt&responseDate=2026-10-05');
      expect(truncated.body.response).to.equal(null);
      expect(truncated.body.partial).to.equal(true);
    });

    it('measures the complete full-text output at both exact byte boundaries without truncation', async () => {
      const selection = {
        prompt: 'P', section: 'response', models: ['search-gpt'], responseDate: '2026-10-05',
      };
      for (const [expanded, acceptedBytes, rejectedBytes] of [[false, 28672, 28673], [true, 49999, 50000]]) {
        const query = queryString({ ...selection, ...(expanded ? { startDate: '2026-09-06', endDate: '2026-10-05' } : {}) });
        responses.set(P.response, { blocks: { value: [{ text: 'x' }] } });
        const baseline = await read(interactive, 'prompt-details', query);
        const fixedBytes = Buffer.byteLength(JSON.stringify(baseline.body)) - 1;
        const text = 'x'.repeat(acceptedBytes - fixedBytes);
        responses.set(P.response, { blocks: { value: [{ text }] } });
        const accepted = await read(interactive, 'prompt-details', query);
        expect(accepted.status).to.equal(200);
        expect(Buffer.byteLength(JSON.stringify(accepted.body))).to.equal(acceptedBytes);
        expect(accepted.body.response).to.include({ text, truncated: false });
        responses.set(P.response, { blocks: { value: [{ text: `${text}x` }] } });
        expect(fixedBytes + Buffer.byteLength(`${text}x`)).to.equal(rejectedBytes);
        const rejected = await read(interactive, 'prompt-details', query);
        expect(rejected.status).to.equal(400);
        expect(rejected.body.error).to.equal('outputBudgetExceeded');
        expect(rejected.body).not.to.have.property('response');
        const action = rejected.body.actions.items[0];
        expect((await read(interactive, 'prompt-details', queryString({ ...rejected.body.actions.context, ...action.bodyOverrides }))).status).to.equal(200);
      }
    });

    it('executes pagination, view switches and complete-text actions with inherited scope, validation and authorization', async () => {
      const contexts = {
        startDate: '2026-09-06',
        endDate: '2026-10-05',
        comparisonStartDate: '2026-08-01',
        comparisonEndDate: '2026-08-03',
        product: 'Sactional',
      };
      for (const [endpoint, query] of [
        ['dashboard', 'section=concepts&limit=1'],
        ['dashboard', 'section=performance&view=start-end&limit=1'],
        ['filters', 'dimension=products&limit=1'],
        ['product-details', 'section=all'],
        ['product-details', 'section=rankings&limit=1'],
        ['prompt-details', 'prompt=P'],
        ['prompt-details', 'prompt=P&section=sources&view=latest&limit=1'],
        ['prompt-details', 'prompt=P&section=responses&responseBrand=Lovesac&limit=1'],
        ['prompt-details', 'prompt=P&section=visibility&autoBucketing=month'],
      ]) {
        const source = await read(interactive, endpoint, `${query}&${queryString(contexts)}`);
        expect(source.status).to.equal(200);
        for (const action of source.body.actions.items) {
          const destinations = {
            getProductAnalysisDashboard: 'dashboard',
            getProductAnalysisFilters: 'filters',
            getProductAnalysisProductDetails: 'product-details',
            getProductAnalysisPromptDetails: 'prompt-details',
          };
          const destination = destinations[action.operationId];
          expect(destination).to.be.a('string');
          const parameters = { ...source.body.actions.context, ...action.bodyOverrides };
          expect(parameters.orgId).to.equal(ORG_1_ID);
          expect(parameters.brandId).to.equal(BRAND_1_ID);
          expect(parameters.projectId).to.equal(SERENITY_MOCK_PROJECT_ID);
          expect(parameters.startDate).to.equal(contexts.startDate);
          expect(parameters.comparisonEndDate).to.equal(contexts.comparisonEndDate);
          const queryWire = queryString(parameters);
          expect(() => parseProductAnalysisQuery(`https://actions.invalid/?${queryWire}`, destination)).not.to.throw();
          calls.length = 0;
          requests.length = 0;
          expect((await read(deniedInteractive, destination, queryWire)).status).to.equal(403);
          expect((await read(getHttpClient().s2sConsumerReadOnly, destination, queryWire)).status).to.equal(403);
          expect(calls).to.deep.equal([]);
          const result = await read(interactive, destination, queryWire);
          expect(result.status).to.equal(200);
          expect(result.body.effectiveContext.product).to.equal('Sactional');
          expect(result.body.effectiveContext.comparisonWindow).to.deep.equal({ startDate: '2026-08-01', endDate: '2026-08-03' });
          if (destination === 'prompt-details') {
            expect(calls).not.to.include(F.products);
            expect(calls).not.to.include(F['detail-products']);
            expect(result.body.effectiveContext.sources.product).to.equal('caller');
            requests.filter(({ id }) => Object.values(P).includes(id)).forEach(({ payload }) => {
              expect(payload.filters.simple.keyword).to.equal(parameters.prompt);
              expect(leaves(payload.filters.advanced).map(({ col }) => col)).not.to.include('CBF_product');
            });
          }
          if (parameters.section === 'response') {
            expect(calls).to.deep.equal([F.models, P.response]);
            expect(result.body.response).to.include({
              text: 'Complete synthetic text', truncated: false, model: parameters.models[0], date: parameters.responseDate,
            });
          } else {
            expect(calls).not.to.include(P.response);
          }
          if (action.bodyOverrides.offset !== undefined) {
            expect(Object.values(result.body.tables ?? result.body.catalogs)[0].offset).to.equal(action.bodyOverrides.offset);
            expect(requests.filter(({ id }) => !Object.values(F).includes(id))).to.have.length(destination === 'filters' ? 0 : 1);
          }
          if (endpoint === 'product-details' && destination === 'prompt-details') {
            const row = source.body.tables.productRankings.items.find(({ prompt }) => prompt === parameters.prompt);
            expect(row).not.to.equal(undefined);
            expect(parameters.models).to.deep.equal([row.model]);
          }
        }
      }
    });
  });
}
