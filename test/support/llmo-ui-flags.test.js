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
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import { buildLlmoUiFlagContext, evaluateLlmoUiFlags } from '../../src/support/llmo-ui-flags.js';

describe('LLMO UI flags', () => {
  let sandbox;
  let context;
  let factory;
  let variation;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    context = { env: { AWS_ENV: 'dev' }, log: { warn: sandbox.stub() } };
    variation = sandbox.stub();
    factory = sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ variation });
  });
  afterEach(() => sandbox.restore());

  it('builds the minimal tenant context and includes optional identities only when supplied', () => {
    const minimal = buildLlmoUiFlagContext({ environment: 'dev', organizationId: 'org' });
    expect(minimal).to.deep.equal({
      kind: 'multi',
      environment: { key: 'dev', name: 'dev' },
      organization: { key: 'org', name: 'org' },
    });
    const site = { key: 'site', name: 'Site', baseUrl: 'https://example.com' };
    expect(buildLlmoUiFlagContext({
      environment: 'dev', organizationId: 'org', imsOrgId: 'tenant', site, viewerImsOrgId: 'viewer@AdobeOrg',
    })).to.deep.equal({
      ...minimal,
      organization: { key: 'org', name: 'org', identityProviderId: 'tenant@AdobeOrg' },
      site,
      viewer: { key: 'viewer@AdobeOrg', identityProviderId: 'viewer@AdobeOrg' },
    });
  });

  it('keeps true and false answers and isolates unavailable and rejected flags', async () => {
    variation.withArgs('yes').resolves(true);
    variation.withArgs('no').resolves(false);
    variation.withArgs('missing').resolves(null);
    variation.withArgs('failed').rejects(new Error('SDK unavailable'));
    const ldContext = { kind: 'multi' };
    expect(await evaluateLlmoUiFlags(context, ldContext, ['yes', 'no', 'missing', 'failed']))
      .to.deep.equal({
        values: {
          yes: true, no: false, missing: false, failed: false,
        },
        unavailable: ['missing', 'failed'],
      });
    sinon.assert.calledOnceWithExactly(factory, context);
    sinon.assert.calledWithExactly(variation, 'yes', ldContext, null);
    sinon.assert.callCount(variation, 4);
    sinon.assert.calledOnceWithExactly(context.log.warn, '[llmo-ui-flags] Flags read as off: missing, failed');
  });

  it('does not warn for available flags', async () => {
    variation.resolves(false);
    expect(await evaluateLlmoUiFlags(context, {}, ['flag']))
      .to.deep.equal({ values: { flag: false }, unavailable: [] });
    sinon.assert.notCalled(context.log.warn);
  });

  it('fails closed without AWS_ENV, including absent optional context fields', async () => {
    delete context.env.AWS_ENV;
    expect(await evaluateLlmoUiFlags(context, {}, ['a', 'b']))
      .to.deep.equal({ values: { a: false, b: false }, unavailable: ['a', 'b'] });
    sinon.assert.notCalled(factory);
    sinon.assert.calledTwice(context.log.warn);
    expect(await evaluateLlmoUiFlags({}, {}, ['a']))
      .to.deep.equal({ values: { a: false }, unavailable: ['a'] });
    expect(await evaluateLlmoUiFlags({ log: {} }, {}, ['a']))
      .to.deep.equal({ values: { a: false }, unavailable: ['a'] });
  });

  it('handles a factory failure independently of optional warning methods', async () => {
    factory.throws(new Error('initialization'));
    expect(await evaluateLlmoUiFlags(context, {}, ['a']))
      .to.deep.equal({ values: { a: false }, unavailable: ['a'] });
    sinon.assert.calledWithMatch(context.log.warn, 'initialization');
    expect(await evaluateLlmoUiFlags({ env: context.env }, {}, ['a']))
      .to.deep.equal({ values: { a: false }, unavailable: ['a'] });
    expect(await evaluateLlmoUiFlags({ env: context.env, log: {} }, {}, ['a']))
      .to.deep.equal({ values: { a: false }, unavailable: ['a'] });
  });
});
