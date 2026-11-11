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
import { createRequire } from 'node:module';
import sinon from 'sinon';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import {
  ORG_1_ID, ORG_2_ID, BRAND_1_ID, SERENITY_MOCK_WORKSPACE_ID, SERENITY_MOCK_PROJECT_ID,
} from '../seed-ids.js';
import { createUserToken } from '../auth.js';
import { createHttpClient } from '../http-client.js';
import { enterpriseTokenUrl, enterpriseTokenResponse } from '../enterprise-elements.js';
import { ELEMENT_IDS } from '../../../../src/support/elements/element-ids.js';
import {
  clearBrandWorkspaceCache, clearWorkspaceCache,
} from '../../../../src/support/serenity/workspace-resolver.js';
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';

// FACS owns a separately pinned SDK instance; exercise the real wrapper with its flag enabled.
const httpUtilsRequire = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
const { LaunchDarklyClient } = await import(
  httpUtilsRequire.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client')
);

const query = {
  startDate: '2026-10-20',
  endDate: '2026-10-21',
  promptText: 'What makes modular furniture practical?',
  projectId: SERENITY_MOCK_PROJECT_ID,
};
const execution = {
  cited: 'Yes',
  date: '2026-10-20T00:00:00Z',
  mentioned: 'Yes',
  response: '# Full synthetic Markdown answer\n'.repeat(200),
  runs: 1,
  sentiment: 92.30769230769229,
};
const geminiExecution = {
  ...execution, date: '2026-10-21T23:59:59.999Z', model: 'gemini-2.5-flash',
};
const path = (endpoint, overrides = {}, orgId = ORG_1_ID) => (
  `/v2/orgs/${orgId}/brands/${BRAND_1_ID}/serenity/prompts/${endpoint}`
    + `?${new URLSearchParams({ ...query, ...overrides })}`
);
const buildExpectedPayload = (model, brandName) => ({
  filters: {
    typed_simple: {
      start_date: { type: 'date', val: query.startDate },
      end_date: { type: 'date', val: query.endDate },
      keyword: { type: 'string', val: query.promptText },
    },
    advanced: {
      op: 'and',
      filters: [
        ...(model ? [{ op: 'eq', val: model, col: 'CBF_model' }] : []),
        { op: 'eq', val: SERENITY_MOCK_PROJECT_ID, col: 'CBF_project' },
        ...(brandName ? [{ op: 'eq', val: brandName, col: 'CBF_brand' }] : []),
      ],
    },
  },
});

function clearCaches() {
  clearBrandWorkspaceCache();
  clearWorkspaceCache();
  clearSerenityFlagCache();
}

export default function promptExecutionsTests(
  getContext,
  resetData,
  seedProject,
  { endpoint = 'executions' } = {},
) {
  const elementId = {
    executions: ELEMENT_IDS.PROMPT_EXECUTIONS,
    'owned-citations': ELEMENT_IDS.PROMPT_OWNED_CITATIONS,
    'third-party-citations': ELEMENT_IDS.PROMPT_THIRD_PARTY_CITATIONS,
  }[endpoint];
  const requestPath = (overrides = {}, orgId = ORG_1_ID) => path(endpoint, overrides, orgId);
  const expectedPayload = (model) => buildExpectedPayload(model, endpoint === 'executions' ? 'Test Brand' : undefined);
  const citation = {
    category: null,
    domain: 'example.com',
    stability: 'New',
    times_cited: 1,
    url: 'https://example.com/source',
  };
  const expectedRows = endpoint !== 'executions'
    ? [citation, { ...citation, stability: 'Increasing', times_cited: 9 }]
    : [{ ...execution, model: 'search-gpt' }, geminiExecution];
  describe(`Serenity prompt ${endpoint} HTTP and PostgreSQL boundaries`, () => {
    const origin = `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}`;
    const elementPath = `/workspaces/${SERENITY_MOCK_WORKSPACE_ID}`
      + `/products/ai/elements/${elementId}`;
    const interactiveUrl = `${origin}/enterprise/pages/api/v3${elementPath}/data`;
    const s2sUrl = `https://api.semrush.com/apis/v4-raw/entsol/pagemanager/v0${elementPath}/data`;
    const promiseHeaders = { 'x-promise-token': encodeURIComponent('it promise/token') };
    let originalFetch;
    let sandbox;
    let environment;
    let clients;
    let calls;
    let rows;
    let exchangeToken;

    beforeEach(async () => {
      originalFetch = globalThis.fetch;
      sandbox = sinon.createSandbox();
      const overrides = {
        FACS_EXCEPTION_INTERNAL_ORGS: '',
        SERENITY_ALLOW_NON_IMS_AUTH: 'false',
        IMS_PROMISE_CONSUMER_CLIENT_ID: 'it-promise-consumer',
        IMS_PROMISE_CONSUMER_CLIENT_SECRET: 'it-promise-secret',
        AUTOFIX_CRYPT_SECRET: '',
        AUTOFIX_CRYPT_SALT: '',
      };
      environment = Object.fromEntries(Object.keys(overrides)
        .map((key) => [key, process.env[key]]));
      Object.assign(process.env, overrides);
      sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
        init: async () => {},
        isFlagEnabledForIMSOrg: async () => true,
      });
      await resetData();
      await seedProject();
      clearCaches();
      const { baseUrl, tokens } = getContext();
      clients = createHttpClient(baseUrl, {
        ...tokens,
        user: await createUserToken({ facsPermissions: ['llmo/can_view'] }),
      });
      exchangeToken = sandbox.stub(ImsPromiseClient.prototype, 'exchangeToken').resolves({
        access_token: 'it-exchanged-ims-token',
        promise_token: 'it-rotated-token',
      });
      calls = [];
      rows = endpoint !== 'executions' ? expectedRows.map((row) => ({ ...row })) : [
        {
          ...execution,
          prompt: query.promptText,
          model: 'Chat GPT',
          date_model_cbf: 'model-selector:eq:search-gpt',
        },
        {
          ...geminiExecution,
          prompt: query.promptText,
          model: 'Gemini',
          date_model_cbf: 'model-selector:eq:gemini-2.5-flash',
        },
      ];
      // Only the Elements fetch is synthetic; HTTP, FACS, capabilities and PostgreSQL stay real.
      globalThis.fetch = async (input, init) => {
        const url = String(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (url === enterpriseTokenUrl) {
          return enterpriseTokenResponse(init);
        }
        if (new URL(url).origin !== origin && url !== s2sUrl) {
          return originalFetch(input, init);
        }
        expect([interactiveUrl, s2sUrl]).to.include(url);
        expect(init.method).to.equal('POST');
        const headers = new Headers(init.headers);
        expect(headers.get('authorization')).to.equal(url === s2sUrl
          ? 'Bearer it-enterprise-access-token' : 'Bearer it-exchanged-ims-token');
        calls.push({ url, payload: JSON.parse(init.body) });
        return new Response(JSON.stringify({ blocks: { data: rows } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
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
      clearCaches();
    });

    it('admits brand:read S2S access and omits the model filter in the owned workspace', async () => {
      const response = await clients.s2sSentimentRead.get(requestPath());
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({
        prompt: query.promptText,
        [endpoint]: expectedRows,
      });
      expect(calls).to.deep.equal([{
        url: s2sUrl, payload: expectedPayload(),
      }]);
      expect(exchangeToken).not.to.have.been.called;
    });

    it('admits interactive can_view access and forwards a dotted model without a wrapper', async () => {
      rows = [rows[1]];
      const response = await clients.user.get(requestPath({ model: 'gemini-2.5-flash' }), promiseHeaders);
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({
        prompt: query.promptText, [endpoint]: [expectedRows[1]],
      });
      expect(calls).to.deep.equal([{
        url: interactiveUrl, payload: expectedPayload('gemini-2.5-flash'),
      }]);
      expect(exchangeToken).to.have.been.calledOnceWithExactly('it promise/token', false);
    });

    [
      [{ model: 'chatgpt,gemini,search-gpt' }, ['search-gpt', 'gemini-2.5-flash']],
      [{ platform: 'chatgpt,gemini' }, ['search-gpt', 'gemini-2.5-flash']],
      [{ model: 'all' }, []],
      [{ platform: 'gemini,all' }, []],
    ].forEach(([selection, models]) => {
      it(`forwards ${JSON.stringify(selection)} and returns every selected row`, async () => {
        const response = await clients.s2sSentimentRead.get(requestPath(selection));
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.equal({ prompt: query.promptText, [endpoint]: expectedRows });
        const payload = expectedPayload();
        if (models.length) {
          payload.filters.advanced.filters.unshift({
            op: 'or', filters: models.map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
          });
        }
        expect(calls).to.deep.equal([{ url: s2sUrl, payload }]);
      });
    });

    [
      [{ model: 'new-semrush-model-1' }, ['new-semrush-model-1']],
      [
        { platform: 'new-semrush-model-1,chatgpt,new-semrush-model-1' },
        ['new-semrush-model-1', 'search-gpt'],
      ],
    ].forEach(([selection, models]) => {
      it(`preserves unlisted model codes for ${JSON.stringify(selection)}`, async () => {
        if (endpoint === 'executions') {
          rows = models.map((model) => ({
            ...rows[0], date_model_cbf: `model-selector:eq:${model}`,
          }));
        }
        const response = await clients.s2sSentimentRead.get(requestPath(selection));
        expect(response.status).to.equal(200);
        expect(response.body).to.deep.equal({
          prompt: query.promptText,
          [endpoint]: endpoint === 'executions'
            ? models.map((model) => ({ ...execution, model })) : expectedRows,
        });
        const payload = expectedPayload(models.length === 1 ? models[0] : undefined);
        if (models.length > 1) {
          payload.filters.advanced.filters.unshift({
            op: 'or', filters: models.map((val) => ({ op: 'eq', val, col: 'CBF_model' })),
          });
        }
        expect(calls).to.deep.equal([{ url: s2sUrl, payload }]);
      });
    });

    it('does not replace a well-formed typo when upstream returns no matching rows', async () => {
      rows = [];
      const model = 'gemini-2.5-flsh';
      const response = await clients.s2sSentimentRead.get(requestPath({ model }));
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({ prompt: query.promptText, [endpoint]: [] });
      expect(calls).to.deep.equal([{
        url: s2sUrl, payload: expectedPayload(model),
      }]);
    });

    if (endpoint === 'executions') {
      it('rejects a substituted model when an unlisted canonical model was requested', async () => {
        const model = 'new-semrush-model-1';
        const response = await clients.s2sSentimentRead.get(requestPath({ model }));
        expect(response.status).to.equal(502);
        expect(response.body).to.deep.equal({
          error: 'elementsUpstreamError', message: 'Upstream request failed',
        });
        expect(calls).to.deep.equal([{
          url: s2sUrl, payload: expectedPayload(model),
        }]);
      });
    }

    it('denies an interactive user without can_view before requesting Elements', async () => {
      const response = await getContext().httpClient.user.get(requestPath(), promiseHeaders);
      expect(response.status).to.equal(403);
      expect(calls).to.deep.equal([]);
      expect(exchangeToken).not.to.have.been.called;
    });

    if (endpoint !== 'executions') {
      [false, true].forEach((withPrompt) => {
        [false, true].forEach((withTopic) => {
          [false, true].forEach((interactive) => {
            it(`handles optional citation filters (prompt=${withPrompt}, topic=${withTopic}, interactive=${interactive})`, async () => {
              const url = new URL(requestPath({ model: 'search-gpt' }), 'http://localhost');
              const payload = expectedPayload('search-gpt');
              if (!withPrompt) {
                url.searchParams.delete('promptText');
                delete payload.filters.typed_simple.keyword;
              }
              if (withTopic) {
                const topic = 'Black Friday and Holiday Furniture Deals';
                url.searchParams.set('topic', topic);
                payload.filters.advanced.filters.unshift({ op: 'eq', val: topic, col: 'CBF_topic' });
              }
              const client = interactive ? clients.user : clients.s2sSentimentRead;
              const response = await client.get(`${url.pathname}${url.search}`, interactive ? promiseHeaders : {});
              expect(response.status).to.equal(200);
              expect(response.body).to.deep.equal({
                ...(withPrompt ? { prompt: query.promptText } : {}),
                ...(withTopic ? { topic: 'Black Friday and Holiday Furniture Deals' } : {}),
                [endpoint]: expectedRows,
              });
              expect(calls).to.deep.equal([{
                url: interactive ? interactiveUrl : s2sUrl,
                payload,
              }]);
            });
          });
        });
      });

      it('rejects repeated or blank topics without requesting Elements', async () => {
        const responses = await Promise.all(['', ' '].map(
          (topic) => clients.s2sSentimentRead.get(requestPath({ topic })),
        ));
        responses.forEach((response) => expect(response.status).to.equal(400));
        const response = await clients.s2sSentimentRead.get(
          `${requestPath({ topic: 'Furniture' })}&topic=Holiday`,
        );
        expect(response.status).to.equal(400);
        expect(calls).to.deep.equal([]);
      });
    }

    it('denies an S2S consumer without brand:read before requesting Elements', async () => {
      const response = await clients.s2sConsumerReadOnly.get(requestPath());
      expect(response.status).to.equal(403);
      expect(calls).to.deep.equal([]);
    });

    it('rejects a project outside the seeded brand catalog before requesting Elements', async () => {
      const response = await clients.s2sSentimentRead.get(requestPath({ projectId: ORG_2_ID }));
      expect(response.status).to.equal(403);
      expect(calls).to.deep.equal([]);
    });

    it('denies access to another organization before requesting Elements', async () => {
      const response = await clients.user.get(requestPath({}, ORG_2_ID), promiseHeaders);
      expect(response.status).to.equal(403);
      expect(calls).to.deep.equal([]);
    });

    it('returns an empty list for a successful empty upstream result', async () => {
      rows = [];
      const response = await clients.s2sSentimentRead.get(requestPath());
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({ prompt: query.promptText, [endpoint]: [] });
      expect(calls).to.have.lengthOf(1);
    });

    it('rejects a date range longer than 56 days without requesting Elements', async () => {
      const response = await clients.s2sSentimentRead.get(requestPath({ endDate: '2026-12-16' }));
      expect(response.status).to.equal(400);
      expect(calls).to.deep.equal([]);
    });

    it('sanitizes malformed upstream rows rather than exposing partial data', async () => {
      rows.push({ privateField: 'private upstream data' });
      const response = await clients.s2sSentimentRead.get(requestPath());
      expect(response.status).to.equal(502);
      expect(response.body).to.deep.equal({
        error: 'elementsUpstreamError', message: 'Upstream request failed',
      });
      expect(calls).to.have.lengthOf(1);
    });

    [false, true].forEach((interactive) => {
      it(`distinguishes oversized citations from generic upstream failures (interactive=${interactive})`, async () => {
        rows[0] = { ...rows[0], internal: 'x'.repeat(5 * 1024 * 1024) };
        const client = interactive ? clients.user : clients.s2sSentimentRead;
        const response = await client.get(requestPath(), interactive ? promiseHeaders : {});
        expect(response.status).to.equal(502);
        expect(response.body).to.deep.equal(endpoint === 'executions' ? {
          error: 'elementsUpstreamError', message: 'Upstream request failed',
        } : {
          error: 'promptCitationsResponseTooLarge',
          message: 'Citation results exceed the response size limit. Narrow the date range or filter by promptText, topic or model.',
        });
        expect(calls).to.have.lengthOf(1);
      });
    });
  });
}
