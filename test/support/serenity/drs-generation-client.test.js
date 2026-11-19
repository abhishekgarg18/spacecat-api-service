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

import { readFileSync } from 'fs';
import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';

import {
  invokeDrsGeneration,
  toDrsRequestPayload,
  DrsGenerationTerminalError,
  DRS_GENERATION_TARGET_ENV,
  DRS_MODEL_ENV,
  MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV,
  MYSTIQUE_API_BASE_URL_ENV,
  MYSTIQUE_ONBOARDING_PAID_ROUTE_PATH,
  MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_ID_ENV,
  MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_SECRET_ENV,
  ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_PRODUCT,
  ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_NAME,
  createMystiqueHttpInvoker,
} from '../../../src/support/serenity/drs-generation-client.js';
import { isRetryableJobError } from '../../../src/support/serenity/async-job-runner.js';

// The canonical cross-repo contract fixture, mirrored from DRS #3194.
const CONTRACT = JSON.parse(readFileSync(
  new URL('../../fixtures/semrush_market_generation_contract.json', import.meta.url),
));

use(chaiAsPromised);
use(sinonChai);

/** Snapshot at load time so we can reset after other suites stub `globalThis.fetch`. */
const ORIGINAL_FETCH = globalThis.fetch;

/** Avoid "fetch is already stubbed" when another test leaves globalThis.fetch wrapped. */
function restoreGlobalFetchIfStubbed() {
  const f = globalThis.fetch;
  if (f && typeof f.restore === 'function') {
    f.restore();
  }
  if (typeof ORIGINAL_FETCH === 'function') {
    globalThis.fetch = ORIGINAL_FETCH;
  }
}

// A constructor that returns an object is used by `new` as-is, so these avoid
// class syntax (max-classes-per-file / class-methods-use-this) for the esmock.
function lambdaMock(sendStub) {
  function LambdaClient() {
    return { send: sendStub };
  }
  function InvokeCommand(input) {
    return { input };
  }
  return { LambdaClient, InvokeCommand };
}

const baseRequest = {
  seeds: [{ topic: 'running shoes', volume: 100, examplePrompts: ['best running shoes'] }],
  brand: 'Acme',
  baseUrl: 'https://acme.com',
  market: 'US',
  languageCode: 'en',
  count: 5,
  siteId: 'site-1',
  imsOrgId: 'org-1',
};

// A full cross-account ARN — the ONLY shape the invoke guard accepts (a bare name
// resolves in the caller account and fails; see isFullLambdaArn).
const DRS_FN_ARN = 'arn:aws:lambda:us-east-1:489975610310:function:drs-v2-PromptGenerationSemrushMarket-dev';

function ctx(env = {}) {
  return { env: { [DRS_GENERATION_TARGET_ENV]: DRS_FN_ARN, ...env }, log: { info: sinon.stub() } };
}

describe('drs-generation-client', () => {
  it('returns the validated batch on a ship verdict', async () => {
    const invoke = sinon.stub().resolves({
      prompts: [{ prompt: 'p1', category: 'c' }, { prompt: 'p2' }],
      language_evidence: [{ ok: true }, { ok: true }],
      ship_summary: { verdict: 'ship' },
    });

    const result = await invokeDrsGeneration(ctx(), baseRequest, { invoke });

    expect(result.prompts).to.have.length(2);
    expect(result.shipSummary.verdict).to.equal('ship');
    // The invoker receives the canonical snake_case wire payload, not the semantic request.
    expect(invoke).to.have.been.calledOnceWith(DRS_FN_ARN, toDrsRequestPayload(baseRequest));
  });

  it('does NOT pass a promise/IMS token to DRS (security invariant)', async () => {
    const invoke = sinon.stub().resolves({ prompts: [{ prompt: 'p' }], ship_summary: { verdict: 'ship' } });

    await invokeDrsGeneration(ctx(), baseRequest, { invoke });

    const [, payload] = invoke.firstCall.args;
    const serialized = JSON.stringify(payload).toLowerCase();
    expect(serialized).to.not.contain('promise_token');
    expect(serialized).to.not.contain('access_token');
    expect(serialized).to.not.contain('authorization');
  });

  it('throws terminal when the target is not configured', async () => {
    const invoke = sinon.stub();
    const unconfigured = ctx({ [DRS_GENERATION_TARGET_ENV]: undefined });
    await expect(invokeDrsGeneration(unconfigured, baseRequest, { invoke }))
      .to.be.rejectedWith(DrsGenerationTerminalError);
    expect(invoke).to.not.have.been.called;
  });

  it('invokes when the target is a full cross-account ARN', async () => {
    const invoke = sinon.stub().resolves({ prompts: [{ prompt: 'p' }], ship_summary: { verdict: 'ship' } });
    await invokeDrsGeneration(ctx(), baseRequest, { invoke });
    expect(invoke).to.have.been.calledOnceWith(DRS_FN_ARN);
  });

  it('fails terminally with DRS_INVALID_TARGET on a bare function name (would misroute to caller account)', async () => {
    const invoke = sinon.stub();
    const warn = sinon.stub();
    const bareCtx = {
      env: { [DRS_GENERATION_TARGET_ENV]: 'drs-v2-dev-prompt-generation' },
      log: { info: sinon.stub(), warn },
    };
    const err = await invokeDrsGeneration(bareCtx, baseRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.code).to.equal('DRS_INVALID_TARGET');
    // Never invoked (fail-fast, before the Lambda call).
    expect(invoke).to.not.have.been.called;
    // Logs the value SHAPE for ops, never the full value.
    expect(warn).to.have.been.calledOnce;
    const [, meta] = warn.firstCall.args;
    expect(meta.shape).to.include({ startsWithArn: false });
    expect(JSON.stringify(meta)).to.not.contain('drs-v2-dev-prompt-generation');
  });

  it('fails terminally with DRS_INVALID_TARGET on a malformed ARN (missing 12-digit account)', async () => {
    const invoke = sinon.stub();
    const badArn = {
      env: { [DRS_GENERATION_TARGET_ENV]: 'arn:aws:lambda:us-east-1::function:drs-v2-x-dev' },
      log: { info: sinon.stub(), warn: sinon.stub() },
    };
    const err = await invokeDrsGeneration(badArn, baseRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.code).to.equal('DRS_INVALID_TARGET');
    expect(invoke).to.not.have.been.called;
  });

  it('throws terminal HELD on a held verdict (never publishes an empty/held market)', async () => {
    const invoke = sinon.stub().resolves({ prompts: [], ship_summary: { verdict: 'held' } });
    const err = await invokeDrsGeneration(ctx(), baseRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.code).to.equal('PROMPT_GENERATION_HELD');
  });

  it('throws terminal GATE_ERROR on a gate_error with terminal error_category', async () => {
    const invoke = sinon.stub().resolves({
      prompts: [], ship_summary: { verdict: 'gate_error', error_category: 'terminal' },
    });
    const err = await invokeDrsGeneration(ctx(), baseRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.code).to.equal('PROMPT_GENERATION_GATE_ERROR');
  });

  it('throws RETRYABLE on a gate_error with retryable error_category', async () => {
    const invoke = sinon.stub().resolves({
      prompts: [], ship_summary: { verdict: 'gate_error', error_category: 'retryable' },
    });
    const err = await invokeDrsGeneration(ctx(), baseRequest, { invoke }).catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });

  it('unwraps an API-Gateway-proxy-shaped Lambda response { statusCode, body }', async () => {
    const invoke = sinon.stub().resolves({
      statusCode: 200,
      body: JSON.stringify({ prompts: [{ prompt: 'p' }], ship_summary: { verdict: 'ship' } }),
    });

    const result = await invokeDrsGeneration(ctx(), baseRequest, { invoke });
    expect(result.prompts).to.have.length(1);
  });

  it('treats a proxy 5xx as retryable', async () => {
    const invoke = sinon.stub().resolves({ statusCode: 502, body: 'bad gateway' });
    const err = await invokeDrsGeneration(ctx(), baseRequest, { invoke }).catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });

  // eslint-disable-next-line no-underscore-dangle
  const metaOf = (e) => (e && e._aws ? e._aws.CloudWatchMetrics[0] : null);
  async function captureMetrics(run) {
    const logs = [];
    const orig = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    try {
      await run();
    } finally {
      console.log = orig;
    }
    const parse = (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    };
    const envelopes = logs.map(parse).filter((e) => metaOf(e));
    return (name) => envelopes.find((e) => metaOf(e).Metrics[0].Name === name);
  }

  it('always emits DRSInvokeDurationMs {Environment}, and never a failure on a held verdict (fail-open)', async () => {
    const heldInvoke = sinon.stub().resolves({ prompts: [], ship_summary: { verdict: 'held' } });
    const byMetric = await captureMetrics(
      () => invokeDrsGeneration(ctx(), baseRequest, { invoke: heldInvoke }).catch(() => {}),
    );
    const duration = byMetric('DRSInvokeDurationMs');
    expect(metaOf(duration).Namespace).to.equal('SpacecatSerenityMarketWorker');
    expect(metaOf(duration).Dimensions[0]).to.deep.equal(['Environment']);
    // held must NOT increment the paging failure metric.
    expect(byMetric('DRSInvokeFailure')).to.equal(undefined);
  });

  it('emits DRSInvokeFailure {Environment}-only on a genuine terminal failure (gate_error)', async () => {
    const gateInvoke = sinon.stub().resolves({
      prompts: [], ship_summary: { verdict: 'gate_error', error_category: 'terminal' },
    });
    const byMetric = await captureMetrics(
      () => invokeDrsGeneration(ctx(), baseRequest, { invoke: gateInvoke }).catch(() => {}),
    );
    const failure = byMetric('DRSInvokeFailure');
    expect(metaOf(failure).Dimensions[0]).to.deep.equal(['Environment']);
    expect(failure.Reason).to.equal(undefined);
  });
});

describe('drs-generation-client — createLambdaInvoker', () => {
  it('converts an AWS TimeoutError into a retryable job error', async () => {
    const sendStub = sinon.stub().rejects(Object.assign(new Error('aborted'), { name: 'TimeoutError' }));
    const { createLambdaInvoker } = await esmock(
      '../../../src/support/serenity/drs-generation-client.js',
      { '@aws-sdk/client-lambda': lambdaMock(sendStub) },
    );
    const invoker = createLambdaInvoker({ runtime: { region: 'us-east-1' } });
    const err = await invoker('fn', { a: 1 }).catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });

  it('treats a Lambda FunctionError response as retryable', async () => {
    const sendStub = sinon.stub().resolves({ StatusCode: 200, FunctionError: 'Unhandled', Payload: Buffer.from('boom') });
    const { createLambdaInvoker } = await esmock(
      '../../../src/support/serenity/drs-generation-client.js',
      { '@aws-sdk/client-lambda': lambdaMock(sendStub) },
    );
    const invoker = createLambdaInvoker({ runtime: { region: 'us-east-1' } });
    const err = await invoker('fn', {}).catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });
});

describe('drs-generation-client — createMystiqueHttpInvoker', () => {
  const mystiqueEnv = {
    [MYSTIQUE_API_BASE_URL_ENV]: 'https://m.adobe.io',
    [MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_ID_ENV]: 'client-id',
    [MYSTIQUE_ONBOARDING_PAID_IMS_CLIENT_SECRET_ENV]: 'client-secret',
    IMS_HOST: 'ims-na1.adobelogin.com',
  };

  // Matches llmo.test.js's MockImsClient shape — a constructor-style esmock stub.
  function imsClientMock(getServiceAccessTokenV3Stub) {
    return {
      ImsClient: function MockImsClient() {
        this.getServiceAccessTokenV3 = (...args) => getServiceAccessTokenV3Stub(...args);
      },
    };
  }

  afterEach(() => {
    restoreGlobalFetchIfStubbed();
  });

  it('throws terminal when the Mystique base URL is not configured', () => {
    expect(() => createMystiqueHttpInvoker({ env: {}, log: { warn: sinon.stub() } }))
      .to.throw(DrsGenerationTerminalError, /MYSTIQUE_API_BASE_URL/);
  });

  it('obtains a plain client_credentials token (no org_id) and POSTs with Bearer auth to the onboarding_paid route', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok-abc', expires_in: 3600, token_type: 'bearer' });
    const { createMystiqueHttpInvoker: createMystiqueHttpInvokerMocked } = await esmock(
      '../../../src/support/serenity/drs-generation-client.js',
      { '@adobe-aem-sites/spacecat-shared-ims-client': imsClientMock(tokenStub) },
    );
    const fetchStub = sinon.stub(globalThis, 'fetch').resolves({
      ok: true,
      json: () => Promise.resolve({ ship_summary: { verdict: 'ship' }, prompts: [] }),
    });

    const invoker = createMystiqueHttpInvokerMocked(
      { env: mystiqueEnv, log: { warn: sinon.stub() } },
    );
    const result = await invoker('unused-function-name', { a: 1 });

    expect(result.ship_summary.verdict).to.equal('ship');
    expect(tokenStub).to.have.been.calledOnce;
    // getServiceAccessTokenV3 takes no org_id — a plain client_credentials grant,
    // not an org-scoped Service Principal exchange.
    expect(tokenStub.firstCall.args).to.deep.equal([]);
    expect(fetchStub).to.have.been.calledOnce;
    const [url, opts] = fetchStub.firstCall.args;
    expect(url.toString()).to.equal(`https://m.adobe.io${MYSTIQUE_ONBOARDING_PAID_ROUTE_PATH}`);
    expect(opts.method).to.equal('POST');
    expect(opts.headers.Authorization).to.equal('Bearer tok-abc');
    expect(JSON.parse(opts.body)).to.deep.equal({ a: 1 });
  });

  it('converts an IMS token-exchange failure into a retryable job error', async () => {
    const tokenStub = sinon.stub().rejects(new Error('IMS unreachable'));
    const { createMystiqueHttpInvoker: createMystiqueHttpInvokerMocked } = await esmock(
      '../../../src/support/serenity/drs-generation-client.js',
      { '@adobe-aem-sites/spacecat-shared-ims-client': imsClientMock(tokenStub) },
    );
    const invoker = createMystiqueHttpInvokerMocked(
      { env: mystiqueEnv, log: { warn: sinon.stub() } },
    );
    const err = await invoker('fn', {}).catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });

  it('converts a fetch AbortError/timeout into a retryable job error', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok-abc' });
    const { createMystiqueHttpInvoker: createMystiqueHttpInvokerMocked } = await esmock(
      '../../../src/support/serenity/drs-generation-client.js',
      { '@adobe-aem-sites/spacecat-shared-ims-client': imsClientMock(tokenStub) },
    );
    sinon.stub(globalThis, 'fetch').rejects(Object.assign(new Error('aborted'), { name: 'AbortError' }));

    const invoker = createMystiqueHttpInvokerMocked(
      { env: mystiqueEnv, log: { warn: sinon.stub() } },
    );
    const err = await invoker('fn', {}).catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });

  it('treats a non-ok HTTP response as retryable', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok-abc' });
    const { createMystiqueHttpInvoker: createMystiqueHttpInvokerMocked } = await esmock(
      '../../../src/support/serenity/drs-generation-client.js',
      { '@adobe-aem-sites/spacecat-shared-ims-client': imsClientMock(tokenStub) },
    );
    sinon.stub(globalThis, 'fetch').resolves({
      ok: false,
      status: 503,
      text: () => Promise.resolve('upstream unavailable'),
    });

    const invoker = createMystiqueHttpInvokerMocked(
      { env: mystiqueEnv, log: { warn: sinon.stub() } },
    );
    const err = await invoker('fn', {}).catch((e) => e);
    expect(isRetryableJobError(err)).to.equal(true);
  });

  it('treats a non-JSON response body as terminal', async () => {
    const tokenStub = sinon.stub().resolves({ access_token: 'tok-abc' });
    const {
      createMystiqueHttpInvoker: createInvokerMocked,
      DrsGenerationTerminalError: MockedTerminalError,
    } = await esmock(
      '../../../src/support/serenity/drs-generation-client.js',
      { '@adobe-aem-sites/spacecat-shared-ims-client': imsClientMock(tokenStub) },
    );
    sinon.stub(globalThis, 'fetch').resolves({
      ok: true,
      json: () => Promise.reject(new Error('not json')),
    });

    const invoker = createInvokerMocked({ env: mystiqueEnv, log: { warn: sinon.stub() } });
    const err = await invoker('fn', {}).catch((e) => e);
    expect(err).to.be.instanceOf(MockedTerminalError);
  });
});

describe('drs-generation-client — invokeDrsGeneration Mystique route selection', () => {
  let sandbox;
  let rows;
  let query;
  let postgrestClient;
  let context;
  let canaryRequest;
  let invoke;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    rows = [];
    query = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      then: (resolve, reject) => {
        const filtered = rows.filter((row) => query.eq.args.every(
          ([field, value]) => row[field] === value,
        ));
        return Promise.resolve({ data: filtered, error: null }).then(resolve, reject);
      },
    };
    postgrestClient = { from: sandbox.stub().returns(query) };
    context = {
      env: { [MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV]: 'true' },
      log: { info: sandbox.stub(), warn: sandbox.stub() },
      dataAccess: { services: { postgrestClient } },
    };
    canaryRequest = { ...baseRequest, organizationId: 'org-1', brandId: 'brand-1' };
    invoke = sandbox.stub().resolves({
      prompts: [{ prompt: 'p1' }],
      ship_summary: { verdict: 'ship' },
    });
  });

  afterEach(() => sandbox.restore());

  function canaryRow(overrides = {}) {
    return {
      organization_id: 'org-1',
      brand_id: null,
      product: ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_PRODUCT,
      flag_name: ONBOARDING_PAID_MYSTIQUE_CANARY_FLAG_NAME,
      flag_value: true,
      ...overrides,
    };
  }

  it('selects Mystique without requiring a DRS Lambda target for an enabled organization', async () => {
    rows.push(canaryRow());
    const result = await invokeDrsGeneration(context, canaryRequest, { invoke });

    expect(result.shipSummary.verdict).to.equal('ship');
    expect(invoke).to.have.been.calledOnceWithExactly(undefined, sinon.match.object);
    expect(postgrestClient.from).to.have.been.calledOnceWithExactly('feature_flags');
    expect(query.select).to.have.been.calledOnceWithExactly('*');
    expect(query.eq.args).to.deep.equal([
      ['organization_id', 'org-1'],
      ['product', 'LLMO'],
      ['flag_name', 'onboarding_paid_mystique_route'],
    ]);
  });

  it('still requires the DRS Lambda target when the flag is unset', async () => {
    const err = await invokeDrsGeneration({ env: {}, log: context.log }, baseRequest, { invoke })
      .catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(invoke).to.not.have.been.called;
  });

  [undefined, 'false'].forEach((flagValue) => {
    it(`uses legacy DRS without querying an enabled canary when the env flag is ${flagValue}`, async () => {
      context.env[MYSTIQUE_ONBOARDING_PAID_ROUTE_ENABLED_ENV] = flagValue;
      context.env[DRS_GENERATION_TARGET_ENV] = DRS_FN_ARN;
      rows.push(canaryRow({ brand_id: 'brand-1' }));

      await invokeDrsGeneration(context, canaryRequest, { invoke });

      expect(invoke).to.have.been.calledOnceWithExactly(DRS_FN_ARN, sinon.match.object);
      expect(postgrestClient.from).to.not.have.been.called;
    });
  });

  it('keeps legacy routing when the brand has no canary row', async () => {
    const err = await invokeDrsGeneration(context, canaryRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(invoke).to.not.have.been.called;
  });

  it('does not use another organization, product, or pipeline canary', async () => {
    rows.push(
      canaryRow({ organization_id: 'org-other' }),
      canaryRow({ product: 'ASO' }),
      canaryRow({ flag_name: 'onboarding_plg_mystique_enabled' }),
    );
    const err = await invokeDrsGeneration(context, canaryRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(invoke).to.not.have.been.called;
  });

  it('keeps legacy routing without querying flags when organizationId is absent', async () => {
    rows.push(canaryRow());
    delete canaryRequest.organizationId;
    const err = await invokeDrsGeneration(context, canaryRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(postgrestClient.from).to.not.have.been.called;
    expect(invoke).to.not.have.been.called;
  });

  it('uses the organization canary when brandId is absent', async () => {
    rows.push(canaryRow(), canaryRow({ brand_id: 'brand-1', flag_value: false }));
    delete canaryRequest.brandId;
    const result = await invokeDrsGeneration(context, canaryRequest, { invoke });
    expect(result.shipSummary.verdict).to.equal('ship');
    expect(invoke).to.have.been.calledOnceWithExactly(undefined, sinon.match.object);
  });

  it('uses an enabled brand override even when the organization is disabled', async () => {
    rows.push(
      canaryRow({ flag_value: false }),
      canaryRow({ brand_id: 'brand-1' }),
    );
    const result = await invokeDrsGeneration(context, canaryRequest, { invoke });
    expect(result.shipSummary.verdict).to.equal('ship');
    expect(invoke).to.have.been.calledOnceWithExactly(undefined, sinon.match.object);
  });

  it('does not use an unrelated enabled brand override', async () => {
    rows.push(canaryRow({ brand_id: 'brand-other' }));
    const err = await invokeDrsGeneration(context, canaryRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(invoke).to.not.have.been.called;
  });

  it('keeps legacy routing for a disabled brand under an enabled organization', async () => {
    rows.push(canaryRow(), canaryRow({ brand_id: 'brand-1', flag_value: false }));
    const err = await invokeDrsGeneration(context, canaryRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(invoke).to.not.have.been.called;
  });

  it('keeps legacy routing when the PostgREST client is missing', async () => {
    delete context.dataAccess.services.postgrestClient;
    const err = await invokeDrsGeneration(context, canaryRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(invoke).to.not.have.been.called;
  });

  it('keeps legacy routing when the canary lookup throws', async () => {
    postgrestClient.from.throws(new Error('connection reset'));
    const err = await invokeDrsGeneration(context, canaryRequest, { invoke }).catch((e) => e);
    expect(err).to.be.instanceOf(DrsGenerationTerminalError);
    expect(err.message).to.match(new RegExp(DRS_GENERATION_TARGET_ENV));
    expect(context.log.warn).to.have.been.calledWith(
      sinon.match(/onboarding_paid canary flag lookup failed/),
    );
    expect(invoke).to.not.have.been.called;
  });
});

describe('drs-generation-client — canonical contract fixture (DRS #3194)', () => {
  // Reverse-map the fixture's canonical request back to the semantic (camelCase)
  // shape the worker assembles, so we can assert our mapping reproduces it exactly.
  function semanticFromFixture(req) {
    return {
      siteId: req.site_id,
      brand: req.brand,
      aliases: req.brand_aliases,
      baseUrl: req.base_url,
      market: req.market_country,
      languageCode: req.language_code,
      audience: req.audience,
      count: req.num_prompts,
      model: req.model,
      seeds: req.catalogue_seeds.map((s) => ({
        topic: s.topic, volume: s.volume, examplePrompts: s.example_prompts,
      })),
      catalogueStatus: req.catalogue_status,
      imsOrgId: req.metadata.imsOrgId,
    };
  }

  it('builds the EXACT canonical request wire payload', () => {
    const semantic = semanticFromFixture(CONTRACT.request);
    expect(toDrsRequestPayload(semantic)).to.deep.equal(CONTRACT.request);
  });

  it('parses the canonical wire response (category deferred to empty in v1)', async () => {
    const invoke = sinon.stub().resolves(CONTRACT.response);
    const result = await invokeDrsGeneration(
      { env: { [DRS_GENERATION_TARGET_ENV]: DRS_FN_ARN }, log: { info: sinon.stub() } },
      semanticFromFixture(CONTRACT.request),
      { invoke },
    );
    expect(result.prompts).to.deep.equal(CONTRACT.response.prompts);
    expect(result.prompts.every((p) => p.category === '')).to.equal(true);
    expect(result.shipSummary.verdict).to.equal('ship');
    expect(result.shipSummary.error_category).to.equal(null);
    expect(result.languageEvidence).to.have.length(CONTRACT.response.language_evidence.length);
  });

  it('omits the optional audience key when the caller has none', () => {
    const semantic = { ...semanticFromFixture(CONTRACT.request), audience: undefined };
    expect(toDrsRequestPayload(semantic)).to.not.have.property('audience');
  });

  it('includes audience only when present', () => {
    const payload = toDrsRequestPayload({ ...semanticFromFixture(CONTRACT.request), audience: 'shoppers' });
    expect(payload.audience).to.equal('shoppers');
  });
});

describe('drs-generation-client — model allowlist guard (DRS priced set)', () => {
  const base = { siteId: 's', brand: 'B', imsOrgId: 'o' };

  it('passes through a priced model', () => {
    expect(toDrsRequestPayload({ ...base, model: 'gpt-5.4' }).model).to.equal('gpt-5.4');
    expect(toDrsRequestPayload({ ...base, model: 'gpt-5.4-mini' }).model).to.equal('gpt-5.4-mini');
  });

  it('falls back to gpt-5-nano for an unpriced request model', () => {
    expect(toDrsRequestPayload({ ...base, model: 'evil-uncapped-model' }).model).to.equal('gpt-5-nano');
  });

  it('falls back to gpt-5-nano for an unpriced env model', () => {
    expect(toDrsRequestPayload(base, { [DRS_MODEL_ENV]: 'not-priced' }).model).to.equal('gpt-5-nano');
  });

  it('uses a priced env model when the request omits one', () => {
    expect(toDrsRequestPayload(base, { [DRS_MODEL_ENV]: 'gpt-5.4-nano' }).model).to.equal('gpt-5.4-nano');
  });

  it('warns when the configured model is clamped to the default', async () => {
    const warn = sinon.stub();
    const invoke = sinon.stub().resolves({ prompts: [{ prompt: 'p' }], ship_summary: { verdict: 'ship' } });
    await invokeDrsGeneration(
      { env: { [DRS_GENERATION_TARGET_ENV]: DRS_FN_ARN, [DRS_MODEL_ENV]: 'bogus' }, log: { info: sinon.stub(), warn } },
      { ...base, seeds: [], count: 1 },
      { invoke },
    );
    expect(warn).to.have.been.calledWithMatch(/not in the DRS priced set/);
    expect(invoke.firstCall.args[1].model).to.equal('gpt-5-nano');
  });
});
