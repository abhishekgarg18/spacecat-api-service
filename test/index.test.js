/*
 * Copyright 2023 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { Request } from '@adobe/fetch';
import crypto from 'crypto';
import { expect, use } from 'chai';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';
import nock from 'nock';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { CONVERSATION_CTA_CATALOG } from '../src/support/conversation-cta-catalog.js';
import facsExemptRoutes from '../src/routes/facs-exempt-routes.js';
import routeFacsCapabilities from '../src/routes/facs-capabilities.js';
import { secondaryResolvers } from '../src/support/facs-secondary-resolvers.js';
import { compositeResolvers } from '../src/support/facs-composite-resolvers.js';

use(sinonChai);

const s2sAuthWrapperStub = (fn) => fn;
const authWrapperStub = (fn) => fn;

const tokowakaTestShim = {
  default: class TokowakaClientStub {
    static createFrom() {
      return {};
    }
  },
  calculateForwardedHost: (url) => {
    const u = new URL(url.startsWith('http') ? url : `https://${url}`);
    const h = u.hostname;
    const dots = (h.match(/\./g) || []).length;
    return dots === 1 ? `www.${h}` : h;
  },
  getEffectiveBaseURL: (siteOrBaseUrl) => {
    if (typeof siteOrBaseUrl === 'string') {
      return siteOrBaseUrl.startsWith('http') ? siteOrBaseUrl : `https://${siteOrBaseUrl}`;
    }
    const overrideBaseURL = siteOrBaseUrl.getConfig?.()?.getFetchConfig?.()?.overrideBaseURL;
    if (overrideBaseURL && /^https?:\/\//.test(overrideBaseURL)) {
      return overrideBaseURL;
    }
    return siteOrBaseUrl.getBaseURL?.() ?? '';
  },
};

const { main } = await esmock(
  '../src/index.js',
  {
    '@adobe-aem-sites/spacecat-shared-http-utils': {
      s2sAuthWrapper: s2sAuthWrapperStub,
      authWrapper: authWrapperStub,
    },
  },
  {
    '@adobe-aem-sites/spacecat-shared-tokowaka-client': tokowakaTestShim,
  },
);

const baseUrl = 'https://base.spacecat';

describe('Index Tests', () => {
  const apiKey = 'api-key';
  const slackBotToken = 'slack-bot-token';
  const slackSigningSecret = 'slack-signing-secret';

  let context;
  let request;

  const mockAuditData = {
    getSiteId: () => '123',
    getAuditType: () => 'lhs-mobile',
    getAuditedAt: () => '2023-12-16T09:21:09.000Z',
    getIsError: () => false,
    getIsLive: () => true,
    getFullAuditRef: () => 'https://example.com',
    getAuditResult: () => ({
      runtimeError: {},
      scores: {
        performance: 0.9,
        seo: 0.8,
        accessibility: 0.7,
        'best-practices': 0.6,
      },
    }),
    getInvocationId: () => 'some-invocation',
  };

  const scrapeJobConfiguration = {
    queues: ['spacecat-scrape-queue-1', 'spacecat-scrape-queue-2', 'spacecat-scrape-queue-3'],
    scrapeWorkerQueue: 'https://sqs.us-east-1.amazonaws.com/1234567890/scrape-worker-queue',
    scrapeQueueUrlPrefix: 'https://sqs.us-east-1.amazonaws.com/1234567890/',
    s3Bucket: 's3-bucket',
    options: {
      enableJavascript: true,
      hideConsentBanners: false,
    },
    maxUrlsPerJob: 3,
  };

  beforeEach('setup', () => {
    context = {
      boltApp: {

      },
      log: console,
      runtime: {
        region: 'us-east-1',
      },
      pathInfo: {
        suffix: '',
      },
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withAuthenticated(true)
          // A JWT admin session (is_admin): facsWrapper bypasses it as an internal identity,
          // and hasAdminAccess() grants admin only to allowlisted identity types such as JWT
          // (LLMO-8161).
          .withProfile({ user_id: 'test-user', is_admin: true }),
      },
      env: {
        USER_API_KEY: apiKey,
        ADMIN_API_KEY: apiKey,
        SLACK_BOT_TOKEN: slackBotToken,
        SLACK_SIGNING_SECRET: slackSigningSecret,
        SLACK_OPS_CHANNEL_WORKSPACE_EXTERNAL: 'mock-external-channel',
        SLACK_TOKEN_WORKSPACE_EXTERNAL_ELEVATED: 'mock-elevated-external-token',
        IMS_HOST: 'mock-ims-host.example.com',
        IMS_CLIENT_ID: 'mock-client-id',
        IMS_CLIENT_CODE: 'mock-client-code',
        IMS_CLIENT_SECRET: 'mock-client-secret',
        IMPORT_CONFIGURATION: '{}',
        POSTGREST_URL: 'https://postgrest.test',
        REPORT_JOBS_QUEUE_URL: 'https://sqs.example.com/reports-queue',
        S3_REPORT_BUCKET: 'test-reports-bucket',
        S3_MYSTIQUE_BUCKET: 'test-mystique-bucket',
        SCRAPE_JOB_CONFIGURATION: JSON.stringify(scrapeJobConfiguration),
      },
      dataAccess: {
        Audit: {
          findBySiteIdAndAuditTypeAndAuditedAt: sinon.stub().resolves(mockAuditData),
        },
        Configuration: {
          findLatest: sinon.stub().resolves({
            getVersion: () => 1,
            getHandlers: () => ({}),
            isHandlerEnabledForSite: sinon.stub().returns(false),
          }),
        },
        Organization: {
          findById: sinon.stub().resolves({
            getId: () => 'default',
            getName: () => 'default',
            getImsOrgId: () => 'default',
            getCreatedAt: () => '2023-12-16T09:21:09.000Z',
            getUpdatedAt: () => '2023-12-16T09:21:09.000Z',
            getConfig: () => ({
              getSlackConfig: () => {},
              getHandlers: () => {},
              getImports: () => [],
            }),
          }),
        },
        Site: {
          allWithLatestAudit: sinon.stub().resolves([]),
          findById: sinon.stub().resolves({
            id: 'site-id',
          }),
        },
        ApiKey: {
          findByHashedApiKey: sinon.stub().resolves(null),
        },
        Opportunity: {},
        Suggestion: { findById: sinon.stub() },
        TaskManagementConnection: { allByOrganizationId: sinon.stub() },
        Ticket: { findById: sinon.stub() },
        TicketSuggestion: { findBySuggestionId: sinon.stub() },
        IdempotencyKey: { findActiveKey: sinon.stub(), create: sinon.stub() },
      },
      s3Client: {
        send: sinon.stub(),
      },
      sqsClient: {
        sendMessage: sinon.stub(),
      },
    };
    request = new Request(baseUrl, {
      headers: {
        'x-api-key': apiKey,
      },
    });
  });

  afterEach(() => {
    // Restore the stub after each test
    sinon.restore();
  });

  it('sends 404 for missing suffix', async () => {
    delete context.pathInfo.suffix;
    const resp = await main(request, context);

    expect(resp.status).to.equal(404);
    expect(resp.headers.plain()['x-error']).to.equal('wrong path format');
  });

  // VULN-39365. These exercise the REAL middleware chain in src/index.js, not the wrapper in
  // isolation: a correct slackSignatureWrapper that is mis-ordered or not mounted would leave
  // the original forged-payload vulnerability live while the unit tests still passed.
  //
  // A `url_verification` body is used deliberately -- SlackController short-circuits it before
  // initialising Bolt, so these assert the middleware chain without standing up a Slack app.
  describe('Slack signature verification (wired through main)', () => {
    const slackPath = '/slack/events';
    const slackBody = JSON.stringify({ type: 'url_verification', challenge: 'challenge-token' });

    const sign = (body, timestamp) => `v0=${crypto
      .createHmac('sha256', slackSigningSecret)
      .update(`v0:${timestamp}:${body}`, 'utf8')
      .digest('hex')}`;

    const slackRequest = (body, headers) => new Request(`${baseUrl}${slackPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });

    beforeEach(() => {
      // Deliberately set ONLY `suffix`, which in production comes from the Lambda adapter and
      // NOT from enrichPathInfo. `method` and `headers` are left unset so they must be
      // populated by the real enrichPathInfo in the chain -- otherwise these tests would
      // supply the pathInfo the wrapper reads and would stay green even if a future `.with()`
      // reorder broke the ordering they exist to protect.
      context.pathInfo.suffix = slackPath;
      delete context.pathInfo.method;
      delete context.pathInfo.headers;
    });

    it('rejects an unsigned POST before it reaches the Slack controller', async () => {
      const resp = await main(slackRequest(slackBody), context);

      expect(resp.status).to.equal(401);
      expect(resp.headers.plain()['x-error']).to.equal('slack signature verification failed');
      // Proves the wrapper ran BEFORE the controller: otherwise the url_verification
      // short-circuit would have echoed the challenge back.
      expect(await resp.text()).to.not.contain('challenge-token');
    });

    it('rejects a POST signed with the wrong secret', async () => {
      const timestamp = `${Math.floor(Date.now() / 1000)}`;
      const forged = `v0=${crypto.createHmac('sha256', 'not-the-secret').update(`v0:${timestamp}:${slackBody}`, 'utf8').digest('hex')}`;

      const resp = await main(slackRequest(slackBody, {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': forged,
      }), context);

      expect(resp.status).to.equal(401);
    });

    it('lets a correctly signed POST through with its body still parseable', async () => {
      const timestamp = `${Math.floor(Date.now() / 1000)}`;

      const resp = await main(slackRequest(slackBody, {
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': sign(slackBody, timestamp),
      }), context);

      // Reaching the controller AND echoing the challenge proves bodyData still parsed the
      // body after the wrapper consumed a clone of it.
      expect(resp.status).to.equal(200);
      expect(await resp.json()).to.deep.equal({ challenge: 'challenge-token' });
    });

    it('verifies a signed form-urlencoded interactive payload end to end', async () => {
      // Slack posts interactive payloads (button clicks, modals) as form-urlencoded and signs
      // the ENCODED body. This is the shape that reaches privileged handlers like approveOrg.
      const payload = JSON.stringify({ type: 'block_actions', actions: [{ action_id: 'noop' }] });
      const body = `payload=${encodeURIComponent(payload)}`;
      const timestamp = `${Math.floor(Date.now() / 1000)}`;

      const resp = await main(slackRequest(body, {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': sign(body, timestamp),
      }), context);

      // Two things are under test, and both are proven by getting PAST these two layers:
      //  1. the signature verified over the form-encoded bytes (not a 401), and
      //  2. bodyData still parsed the body after the wrapper read a clone of it -- a broken
      //     clone would surface as bodyData's own 400 'error parsing request body'.
      // What Bolt then does with the payload is the controller's business, not this test's.
      const xError = resp.headers.plain()['x-error'];
      expect(resp.status).to.not.equal(401);
      expect(xError).to.not.equal('slack signature verification failed');
      expect(xError).to.not.equal('error parsing request body');
    });

    it('does not process Slack events over GET', async () => {
      // The GET route is gone. The wrapper guards every non-preflight method on this suffix,
      // so an unsigned GET is rejected at the signature layer rather than reaching a handler.
      const resp = await main(new Request(`${baseUrl}${slackPath}`), context);

      expect(resp.status).to.equal(401);
      expect(await resp.text()).to.not.contain('challenge-token');
    });

    it('still answers an OPTIONS preflight on the Slack route', async () => {
      const resp = await main(
        new Request(`${baseUrl}${slackPath}`, { method: 'OPTIONS' }),
        context,
      );

      expect(resp.status).to.equal(204);
    });
  });

  it('handles options request', async () => {
    context.pathInfo.suffix = '/test';

    request = new Request(baseUrl, { method: 'OPTIONS', headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(204);
    expect(resp.headers.plain()).to.eql({
      'access-control-allow-methods': 'GET, HEAD, PATCH, POST, OPTIONS, DELETE',
      'access-control-allow-headers': 'x-api-key, authorization, origin, x-requested-with, content-type, accept, x-import-api-key, x-client-type, x-trigger-audits, x-view-as-trial, x-view-full-experience, x-promise-token, x-promise-audience, x-product, if-match, idempotency-key',
      'access-control-max-age': '86400',
      'access-control-allow-origin': '*',
      'content-type': 'application/json; charset=utf-8',
    });
  });

  it('allows x-product through the preflight', async () => {
    // The site-traffic routes require this header. If it is not allowed here the
    // browser blocks the request before it reaches the Lambda, surfacing as a
    // network-level "Failed to fetch" with no status to diagnose from.
    context.pathInfo.suffix = '/test';

    request = new Request(baseUrl, { method: 'OPTIONS', headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    const allowed = resp.headers.plain()['access-control-allow-headers']
      .split(',')
      .map((h) => h.trim());
    expect(allowed).to.include('x-product');
  });

  it('returns 404 when unknown route', async () => {
    context.pathInfo.suffix = '/unknown-handler';
    const resp = await main(request, context);

    expect(resp.status).to.equal(404);
    expect(resp.headers.plain()['x-error']).to.equal('no such route /unknown-handler');
  });

  it('handles errors', async () => {
    context.pathInfo.suffix = '/trigger';

    request = new Request(`${baseUrl}/trigger?url=all&type=cwv`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(500);
    expect(resp.headers.plain()['x-error']).to.equal('Failed to trigger cwv audit for all');
  });

  it('handles siteId not correctly formated error', async () => {
    context.pathInfo.suffix = '/sites/"e730ec12-4325-4bdd-ac71-0f4aa5b18cff"';

    request = new Request(`${baseUrl}/sites/"e730ec12-4325-4bdd-ac71-0f4aa5b18cff"`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Site Id is invalid. Please provide a valid UUID.');
  });

  it('accepts UUID v7 site ids (RFC 9562) — gateway must not v4-restrict', async () => {
    // Mystique-side site / opportunity / suggestion IDs are progressively
    // moving to UUID v7 (sortable). The route gate used to v4-restrict the
    // siteId, returning 400 "Site Id is invalid" on a syntactically valid v7
    // UUID. The gateway must accept any UUID version and let the controller
    // decide whether the row exists. (Variant nibble is independently clamped
    // to `[89ab]` in the gate regex; that's still enforced.)
    const v7SiteId = '019cde0c-fe79-76b2-bc50-a40e1b1b1c36';
    context.pathInfo.suffix = `/sites/${v7SiteId}`;

    request = new Request(
      `${baseUrl}/sites/${v7SiteId}`,
      { headers: { 'x-api-key': apiKey } },
    );

    const resp = await main(request, context);

    // Past the gateway — controller may 404 or 200 depending on fixture, but
    // it MUST NOT be a 400 with the "Site Id is invalid" message.
    expect(resp.status).to.not.equal(400);
    expect(resp.headers.plain()['x-error']).to.not.equal(
      'Site Id is invalid. Please provide a valid UUID.',
    );
  });

  it('handles plgOnboardingId not correctly formatted error', async () => {
    context.pathInfo.suffix = '/plg/records/not-a-uuid';

    request = new Request(`${baseUrl}/plg/records/not-a-uuid`, {
      method: 'PATCH',
      headers: { 'x-api-key': apiKey },
    });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('PLG Onboarding Id is invalid. Please provide a valid UUID.');
  });

  it('handles onboardingId not correctly formatted for PLG admin review', async () => {
    context.pathInfo.suffix = '/plg/onboard/not-a-uuid';

    request = new Request(`${baseUrl}/plg/onboard/not-a-uuid`, {
      method: 'PATCH',
      headers: { 'x-api-key': apiKey },
    });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('PLG Onboarding Id is invalid. Please provide a valid UUID.');
  });

  it('handles organizationId not correctly formated error', async () => {
    context.pathInfo.suffix = '/organizations/1234';

    request = new Request(`${baseUrl}/organizations/1234`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Organization Id is invalid. Please provide a valid UUID.');
  });

  it('handles spaceCatId not correctly formatted error', async () => {
    context.pathInfo.suffix = '/v2/orgs/not-a-uuid/brands/brand-1/prompts';
    context.dataAccess.services = {
      postgrestClient: {
        from: () => ({
          // eslint-disable-next-line max-len
          select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: null, error: null }) }) }),
        }),
      },
    };

    // eslint-disable-next-line max-len
    const url = `${baseUrl}/v2/orgs/not-a-uuid/brands/brand-1/prompts`;
    request = new Request(url, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Organization Id (spaceCatId) is invalid. Please provide a valid UUID.');
  });

  it('handles brandId not correctly formatted error for filter-dimensions', async () => {
    context.pathInfo.suffix = '/org/e730ec12-4325-4bdd-ac71-0f4aa5b18cff/brands/invalid-brand/brand-presence/filter-dimensions';

    request = new Request(`${baseUrl}/org/e730ec12-4325-4bdd-ac71-0f4aa5b18cff/brands/invalid-brand/brand-presence/filter-dimensions`, {
      method: 'GET',
      headers: { 'x-api-key': apiKey },
    });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Brand Id is invalid. Please provide a valid UUID or "all".');
  });

  it('handles executionId not correctly formatted for execution-sources', async () => {
    context.pathInfo.suffix = '/org/e730ec12-4325-4bdd-ac71-0f4aa5b18cff/brands/all/brand-presence/executions/not-a-uuid/sources';

    request = new Request(`${baseUrl}/org/e730ec12-4325-4bdd-ac71-0f4aa5b18cff/brands/all/brand-presence/executions/not-a-uuid/sources`, {
      method: 'GET',
      headers: { 'x-api-key': apiKey },
    });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Execution Id is invalid. Please provide a valid UUID.');
  });

  it('rejects bare /tools/scrape/jobs/by-url misroute with invalid jobId', async () => {
    context.pathInfo.suffix = '/tools/scrape/jobs/by-url';

    request = new Request(`${baseUrl}/tools/scrape/jobs/by-url`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Job Id is invalid. Please provide a valid UUID.');
  });

  it('rejects bare /tools/scrape/jobs/by-base-url misroute with invalid jobId', async () => {
    context.pathInfo.suffix = '/tools/scrape/jobs/by-base-url';

    request = new Request(`${baseUrl}/tools/scrape/jobs/by-base-url`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Job Id is invalid. Please provide a valid UUID.');
  });

  it('rejects bare /tools/import/jobs/by-date-range misroute with invalid jobId', async () => {
    context.pathInfo.suffix = '/tools/import/jobs/by-date-range';

    request = new Request(`${baseUrl}/tools/import/jobs/by-date-range`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Job Id is invalid. Please provide a valid UUID.');
  });

  // LLMO-8161 / VULN-40054: after routing, a scoped API key may only run an importController
  // handler, even if the auth-time route gate and the route table ever drift apart.
  describe('post-routing scoped API key guard', () => {
    beforeEach(() => {
      context.attributes.authInfo = new AuthInfo()
        .withType('scopedApiKey')
        .withAuthenticated(true)
        .withScopes([{ name: 'imports.read' }]);
    });

    it('answers 401 for a scoped API key that reached a non-import handler', async () => {
      context.pathInfo.suffix = '/sites/with-latest-audit/lhs-mobile';
      request = new Request(`${baseUrl}/sites/with-latest-audit/lhs-mobile`, { headers: { 'x-api-key': apiKey } });

      const resp = await main(request, context);

      expect(resp.status).to.equal(401);
      expect(resp.headers.plain()['x-error']).to.equal('Scoped API keys are accepted only on the import routes');
      expect(context.dataAccess.Site.allWithLatestAudit).to.not.have.been.called;
    });

    it('lets a scoped API key reach an importController handler', async () => {
      context.pathInfo.suffix = '/tools/import/jobs/by-date-range';
      request = new Request(`${baseUrl}/tools/import/jobs/by-date-range`, { headers: { 'x-api-key': apiKey } });

      const resp = await main(request, context);

      // Past the guard: the import route's own jobId validation answers.
      expect(resp.status).to.equal(400);
      expect(resp.headers.plain()['x-error']).to.equal('Job Id is invalid. Please provide a valid UUID.');
    });
  });

  it('rejects task-management connection route with invalid connectionId', async () => {
    const orgId = 'e730ec12-4325-4bdd-ac71-0f4aa5b18cff';
    context.pathInfo.suffix = `/organizations/${orgId}/task-management/connections/not-a-uuid`;

    request = new Request(`${baseUrl}/organizations/${orgId}/task-management/connections/not-a-uuid`, {
      headers: { 'x-api-key': apiKey },
    });

    const resp = await main(request, context);

    expect(resp.status).to.equal(400);
    expect(resp.headers.plain()['x-error']).to.equal('Connection Id is invalid. Please provide a valid UUID.');
  });

  it('handles dynamic route errors', async () => {
    context.pathInfo.suffix = '/sites/e730ec12-4325-4bdd-ac71-0f4aa5b18cff';

    request = new Request(`${baseUrl}/sites/e730ec12-4325-4bdd-ac71-0f4aa5b18cff`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(500);
    expect(resp.headers.plain()['x-error']).to.equal('site.getId is not a function');
  });

  it('handles dynamic route', async () => {
    context.pathInfo.suffix = '/sites/with-latest-audit/lhs-mobile';

    request = new Request(`${baseUrl}/sites/with-latest-audit/lhs-mobile`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(200);
    expect(context.dataAccess.Site.allWithLatestAudit).to.have.been.calledOnce;
  });

  it('handles dynamic route with three params', async () => {
    context.pathInfo.suffix = '/sites/e730ec12-4325-4bdd-ac71-0f4aa5b18cff/audits/lhs-mobile/2023-12-17T00:50:39.470Z';

    request = new Request(`${baseUrl}/sites/e730ec12-4325-4bdd-ac71-0f4aa5b18cff/audits/lhs-mobile/2023-12-17T00:50:39.470Z`, { headers: { 'x-api-key': apiKey } });

    const resp = await main(request, context);

    expect(resp.status).to.equal(200);
    expect(context.dataAccess.Audit.findBySiteIdAndAuditTypeAndAuditedAt).to.have.been.calledOnce;
  });

  it('returns an empty feature-off evaluation through the real request stack without CTA storage', async () => {
    const orgId = '11111111-1111-4111-b111-111111111111';
    const path = `/organizations/${orgId}/conversation-ctas/evaluate`;
    context.pathInfo.suffix = path;
    const response = await main(new Request(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'feature-off-conversation',
        turnId: 'turn',
        triggerIds: ['explicit_staff_follow_up'],
        source: 'conversation_ui',
      }),
    }), context);
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal({ sessionId: 'feature-off-conversation', ctas: [] });
  });

  it('rejects contact submission while dark rather than accepting a write or returning a transient error', async () => {
    const orgId = '11111111-1111-4111-b111-111111111111';
    const path = `/organizations/${orgId}/service-requests`;
    context.pathInfo.suffix = path;
    const response = await main(new Request(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ctaOfferId: '22222222-2222-4222-b222-222222222222' }),
    }), context);
    expect(response.status).to.equal(403);
    expect(await response.json()).to.deep.equal({ code: 'CTA_DISABLED' });
  });

  it('keeps request-id contact lookup unavailable without private storage', async () => {
    const path = '/service-requests/22222222-2222-4222-b222-222222222222';
    context.pathInfo.suffix = path;
    context.env.ABV_ID_HASH_SALT = 'test-audit-salt';
    const response = await main(new Request(`${baseUrl}${path}`), context);
    expect(response.status).to.equal(503);
    expect(await response.json()).to.deep.equal({ code: 'CTA_UNAVAILABLE' });
  });

  it('makes a dark offer read unavailable instead of exposing a form', async () => {
    const path = '/organizations/11111111-1111-4111-b111-111111111111/conversation-ctas/22222222-2222-4222-b222-222222222222';
    context.pathInfo.suffix = path;
    const response = await main(new Request(`${baseUrl}${path}`), context);
    expect(response.status).to.equal(403);
    expect(await response.json()).to.deep.equal({ code: 'CTA_DISABLED' });
  });

  it('rejects dismissal events while dark without mutating an offer', async () => {
    const path = '/organizations/11111111-1111-4111-b111-111111111111/conversation-ctas/22222222-2222-4222-b222-222222222222/events';
    context.pathInfo.suffix = path;
    const response = await main(new Request(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'dismissed' }),
    }), context);
    expect(response.status).to.equal(403);
    expect(await response.json()).to.deep.equal({ code: 'CTA_DISABLED' });
  });

  it('keeps the staff contact queue unavailable without private storage', async () => {
    const path = '/service-requests';
    context.pathInfo.suffix = path;
    const response = await main(new Request(`${baseUrl}${path}`), context);
    expect(response.status).to.equal(503);
    expect(await response.json()).to.deep.equal({ code: 'CTA_UNAVAILABLE' });
  });

  it('cannot update staff request status without private storage', async () => {
    const path = '/service-requests/22222222-2222-4222-b222-222222222222';
    context.pathInfo.suffix = path;
    const response = await main(new Request(`${baseUrl}${path}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'CONTACTED' }),
    }), context);
    expect(response.status).to.equal(503);
    expect(await response.json()).to.deep.equal({ code: 'CTA_UNAVAILABLE' });
  });

  it('lists private requests, reads one contact and changes its status through the wrapped HTTP stack', async () => {
    const requestId = '22222222-2222-4222-b222-222222222222';
    const row = {
      id: requestId,
      service_id: 'prompt_strategy_staff_follow_up',
      status: 'NEW',
      created_at: '2026-11-16T10:00:00.000Z',
      contact_email: 'contact@example.test',
    };
    context.env.ABV_ID_HASH_SALT = 'test-audit-salt';
    context.dataAccess.services = {
      postgrestClient: {
        from: sinon.stub().callsFake(() => {
          let single = false;
          let changes;
          const query = {
            select() { return query; },
            eq() { return query; },
            order() { return query; },
            limit() { return query; },
            update(value) {
              changes = value;
              return query;
            },
            maybeSingle() {
              single = true;
              return query;
            },
            then(resolve, reject) {
              Object.assign(row, changes);
              return Promise.resolve({ data: single ? { ...row } : [{ ...row }], error: null })
                .then(resolve, reject);
            },
          };
          return query;
        }),
      },
    };
    context.pathInfo.suffix = '/service-requests';
    const listed = await main(new Request(`${baseUrl}/service-requests`), context);
    const contact = { ...row, conversation_cta_offers: { scope_snapshot: null } };
    expect(listed.status).to.equal(200);
    expect(await listed.json()).to.deep.equal({
      requests: [contact], pagination: { limit: 100, cursor: null, hasMore: false },
    });
    context.pathInfo.suffix = `/service-requests/${requestId}`;
    const detail = await main(new Request(`${baseUrl}/service-requests/${requestId}`), context);
    expect(detail.status).to.equal(200);
    expect(await detail.json()).to.deep.equal(contact);
    const updated = await main(new Request(`${baseUrl}/service-requests/${requestId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'CONTACTED' }),
    }), context);
    expect(updated.status).to.equal(200);
    expect(await updated.json()).to.deep.equal({
      requestId,
      serviceId: row.service_id,
      status: 'CONTACTED',
      createdAt: row.created_at,
    });
    expect(row.status).to.equal('CONTACTED');
  });

  it('loads a consent form, records engagement and submits contact through enabled customer HTTP routes', async () => {
    const sandbox = sinon.createSandbox();
    const organizationId = '11111111-1111-4111-b111-111111111111';
    const offerId = '22222222-2222-4222-b222-222222222222';
    const requestId = '33333333-3333-4333-b333-333333333333';
    const definition = CONVERSATION_CTA_CATALOG.find((cta) => cta.action.type === 'service_request');
    const offer = {
      id: offerId,
      organization_id: organizationId,
      actor_hash: crypto.createHmac('sha256', 'test-cta-salt')
        .update(`conversation_cta:${organizationId}:test-user`).digest('hex'),
      cta_id: definition.ctaId,
      cta_version: definition.version,
      action_type: 'service_request',
      brand_id: null,
      site_id: null,
      source: 'conversation_ui',
      trigger_id: 'explicit_staff_follow_up',
      scope_snapshot: { organizationId, organizationName: 'default' },
    };
    const receipt = {
      id: requestId,
      service_id: definition.action.serviceId,
      status: 'NEW',
      created_at: '2026-11-16T10:00:00Z',
    };
    Object.assign(context.env, {
      AWS_ENV: 'test',
      POSTGREST_URL: 'http://localhost:23398',
      CONVERSATION_CTAS_ENABLED: 'true',
      SERVICE_REQUESTS_ENABLED: 'true',
      ABV_ID_HASH_SALT: 'test-cta-salt',
      SERVICE_REQUEST_SLACK_CHANNEL_ID: 'GTESTCHANNEL',
      SLACK_TOKEN_WORKSPACE_INTERNAL: 'test-internal-slack-token',
      SLACK_OPS_CHANNEL_WORKSPACE_INTERNAL: 'GTESTOPS',
    });
    context.dataAccess.services = {
      postgrestClient: { from: sandbox.stub().throws(new Error('ordinary replica must not be used')) },
    };
    const storage = nock('http://localhost:23398')
      .get('/conversation_cta_offers')
      .query(true)
      .times(3)
      .reply(200, [offer])
      .get('/feature_flags')
      .query(true)
      .times(3)
      .reply(200, [{ brand_id: null, flag_value: true }])
      .get('/service_requests')
      .query(true)
      .twice()
      .reply(200, [])
      .patch('/conversation_cta_offers', (data) => typeof data.impression_at === 'string')
      .query(true)
      .reply(204)
      .post('/service_requests', (data) => data.cta_offer_id === offerId
        && data.contact_email === 'contact@example.test' && data.consent_locale === 'en-US')
      .query(true)
      .reply(201, receipt)
      .patch('/service_requests', (data) => typeof data.notified_at === 'string')
      .query(true)
      .reply(204);
    const notification = nock('https://slack.com')
      .matchHeader('authorization', 'Bearer test-internal-slack-token')
      .post('/api/chat.postMessage', (data) => {
        const channel = typeof data === 'string'
          ? new URLSearchParams(data).get('channel') : data.channel;
        return channel === 'GTESTCHANNEL';
      })
      .reply(200, { ok: true, channel: 'GTESTCHANNEL', ts: '1.0' });
    const basePath = `/organizations/${organizationId}`;
    try {
      context.pathInfo.suffix = `${basePath}/conversation-ctas/${offerId}`;
      const form = await main(new Request(`${baseUrl}${context.pathInfo.suffix}`), context);
      expect(form.status).to.equal(200);
      const body = await form.json();
      expect(body).to.include({ dismissed: false, retired: false });
      expect(body.cta.offerId).to.equal(offerId);
      expect(notification.isDone()).to.equal(false);
      context.pathInfo.suffix = `${basePath}/conversation-ctas/${offerId}/events`;
      const event = await main(new Request(`${baseUrl}${context.pathInfo.suffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'impression' }),
      }), context);
      expect(event.status).to.equal(200);
      expect(await event.json()).to.deep.equal({ ok: true });
      expect(notification.isDone()).to.equal(false);
      context.pathInfo.suffix = `${basePath}/service-requests`;
      const submitted = await main(new Request(`${baseUrl}${context.pathInfo.suffix}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ctaOfferId: offerId,
          ctaVersion: body.cta.version,
          copyVersion: body.cta.action.copyVersion,
          contact: { name: 'Contact', email: 'contact@example.test' },
          consent: { accepted: true, version: body.cta.action.consentVersion, locale: 'en-US' },
        }),
      }), context);
      expect(submitted.status).to.equal(201);
      expect(await submitted.json()).to.deep.equal({
        requestId, serviceId: definition.action.serviceId, status: 'NEW', createdAt: receipt.created_at,
      });
      expect(notification.isDone(), notification.pendingMocks().join(', ')).to.equal(true);
      expect(storage.isDone(), storage.pendingMocks().join(', ')).to.equal(true);
    } finally {
      sandbox.restore();
      nock.cleanAll();
    }
  });

  it('sets no-store when project configuration is rejected before its controller', async () => {
    const path = '/v2/orgs/invalid-org/brands/ab111111-1111-4111-b111-111111111111/serenity/projects/opaque-project/configuration';
    context.pathInfo.suffix = path;
    request = new Request(`${baseUrl}${path}?view=draft&expectedWorkspaceId=child-workspace`, {
      headers: { 'x-api-key': apiKey },
    });
    const response = await main(request, context);
    expect(response.status).to.equal(400);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    expect(response.headers.get('x-error')).to.equal(
      'Organization Id (spaceCatId) is invalid. Please provide a valid UUID.',
    );
  });

  it('wires readOnlyAdminWrapper with routeCapabilities and internalRoutes', async () => {
    let capturedOpts;
    const { main: testMain } = await esmock('../src/index.js', {
      '@adobe-aem-sites/spacecat-shared-http-utils': {
        readOnlyAdminWrapper: (fn, opts) => {
          capturedOpts = opts;
          return fn;
        },
        s2sAuthWrapper: s2sAuthWrapperStub,
      },
    });

    // Trigger a request so the chain initialises (top-level .with() runs at import time,
    // but we confirm capturedOpts was populated by the module load)
    expect(capturedOpts, 'readOnlyAdminWrapper must receive an options object').to.be.an('object');
    expect(capturedOpts, 'routeCapabilities must be passed to readOnlyAdminWrapper').to.have.property('routeCapabilities');
    expect(capturedOpts.routeCapabilities, 'routeCapabilities must be a non-empty object').to.be.an('object').that.is.not.empty;
    // Sanity-check a known read route is present so an accidental empty map is caught
    expect(capturedOpts.routeCapabilities).to.have.property('GET /sites/:siteId');
    // internalRoutes must also be wired so the readOnlyAdminWrapper can recognise
    // routes that are intentionally excluded from S2S consumer access.
    expect(capturedOpts, 'internalRoutes must be passed to readOnlyAdminWrapper').to.have.property('internalRoutes');
    expect(capturedOpts.internalRoutes, 'internalRoutes must be a non-empty array').to.be.an('array').that.is.not.empty;
    // Sanity-check a known internal route is present so an accidental empty list is caught
    expect(capturedOpts.internalRoutes).to.include('POST /event/fulfillment');
    expect(testMain).to.exist; // reference to satisfy no-unused-vars
  });

  it('wires facsWrapper with routeFacsCapabilities (PRODUCTS_ROUTES present)', async () => {
    let capturedOpts;
    const { main: testMain } = await esmock('../src/index.js', {
      '../src/support/facs-wrapper.js': {
        default: (fn, opts) => {
          capturedOpts = opts;
          return fn;
        },
      },
      '@adobe-aem-sites/spacecat-shared-http-utils': {
        s2sAuthWrapper: s2sAuthWrapperStub,
      },
    });
    expect(capturedOpts, 'facsWrapper must receive an options object').to.be.an('object');
    expect(capturedOpts, 'routeFacsCapabilities must be passed to facsWrapper').to.have.property('routeFacsCapabilities');
    expect(capturedOpts.routeFacsCapabilities, 'routeFacsCapabilities must be an object').to.be.an('object');
    // The wrapper requires PRODUCTS_ROUTES; sanity-check it is present and non-empty.
    expect(capturedOpts.routeFacsCapabilities).to.have.property('PRODUCTS_ROUTES');
    expect(capturedOpts.routeFacsCapabilities.PRODUCTS_ROUTES, 'PRODUCTS_ROUTES must be a non-empty object').to.be.an('object').that.is.not.empty;
    expect(capturedOpts.routeFacsCapabilities).to.equal(routeFacsCapabilities);
    expect(capturedOpts.secondaryResolvers).to.equal(secondaryResolvers);
    expect(capturedOpts.compositeResolvers).to.equal(compositeResolvers);
    expect(capturedOpts.facsExemptRoutes, 'facsExemptRoutes must be passed to facsWrapper').to.equal(facsExemptRoutes);
    expect(testMain).to.exist; // reference to satisfy no-unused-vars
  });
});
