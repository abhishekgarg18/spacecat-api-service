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

/* eslint-disable max-len -- assertion messages are clearer on one line */

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { EntitlementDenialError } from '../../src/support/entitlement-denial-error.js';
import { UnauthorizedProductError } from '../../src/support/errors.js';

use(sinonChai);

const ORG_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

describe('org-access: authorizeOrgAccess', () => {
  let hasAccess;
  let isS2SConsumer;
  let authorizeOrgAccess;
  let organization;
  let log;

  const context = (overrides = {}) => ({
    params: { spaceCatId: ORG_ID },
    dataAccess: { Organization: { findById: sinon.stub().resolves(organization) } },
    log,
    invocation: { id: 'req-1' },
    pathInfo: { method: 'GET', suffix: '/v2/orgs/x/brands/y/serenity/seo/filters' },
    s2sConsumer: { getClientId: () => 'client-1', getId: () => 'consumer-1' },
    ...overrides,
  });

  before(async function load() {
    this.timeout(20000);
    ({ authorizeOrgAccess } = await esmock('../../src/support/org-access.js', {
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({ hasAccess: (...args) => hasAccess(...args) }),
          isS2SConsumer: (...args) => isS2SConsumer(...args),
        },
      },
    }));
  });

  beforeEach(() => {
    organization = { getId: () => ORG_ID };
    hasAccess = sinon.stub().resolves(true);
    isS2SConsumer = sinon.stub().returns(false);
    log = { info: sinon.stub() };
  });

  afterEach(() => sinon.restore());

  it('answers 500 when the Organization data access is not available', async () => {
    for (const ctx of [context({ dataAccess: {} }), context({ dataAccess: { Organization: {} } }), undefined]) {
      // eslint-disable-next-line no-await-in-loop
      const { error } = await authorizeOrgAccess(ctx);
      expect(error.status).to.equal(500);
    }
  });

  it('answers 404 when the organization does not exist', async () => {
    organization = null;
    const { error } = await authorizeOrgAccess(context());
    expect(error.status).to.equal(404);
  });

  it('answers 403 when the caller has no access, without an [acl] line for a regular user', async () => {
    hasAccess.resolves(false);
    const { error } = await authorizeOrgAccess(context());
    expect(error.status).to.equal(403);
    expect(log.info).to.not.have.been.called;
  });

  it('answers the organization when the caller has access, without an audit line for a regular user', async () => {
    const result = await authorizeOrgAccess(context());
    expect(result).to.deep.equal({ organization });
    expect(hasAccess).to.have.been.calledOnceWithExactly(organization);
    expect(log.info).to.not.have.been.called;
  });

  it('requires the requested product in the existing access-control check', async () => {
    const result = await authorizeOrgAccess(context(), { productCode: 'llmo' });
    expect(result.organization).to.equal(organization);
    expect(hasAccess).to.have.been.calledOnceWithExactly(organization, '', 'llmo');
  });

  [EntitlementDenialError, UnauthorizedProductError].forEach((Denial) => {
    it(`returns 403 and audits ${Denial.name} without treating it as an infrastructure failure`, async () => {
      isS2SConsumer.returns(true);
      hasAccess.rejects(new Denial('private denial detail'));
      const { error } = await authorizeOrgAccess(context(), { productCode: 'llmo' });
      expect(error.status).to.equal(403);
      const body = await error.json();
      expect(body.message).to.equal('User does not have access to this product');
      expect(JSON.stringify(body)).not.to.include('private denial detail');
      expect(log.info.firstCall.args[0]).to.include('reason=no-product-access');
      expect(log.info.firstCall.args[0]).to.include(
        `denialType=${Denial === UnauthorizedProductError ? 'unauthorized-product' : 'entitlement-denied'}`,
      );
    });
  });

  it('propagates entitlement infrastructure failures rather than masking them as a denial', async () => {
    const failure = new Error('entitlement database unavailable');
    hasAccess.rejects(failure);
    let caught;
    try {
      await authorizeOrgAccess(context(), { productCode: 'llmo' });
    } catch (error) {
      caught = error;
    }
    expect(caught).to.equal(failure);
  });

  it('logs an [s2s] audit line with the ids on a granted S2S read', async () => {
    isS2SConsumer.returns(true);
    await authorizeOrgAccess(context());
    expect(log.info).to.have.been.calledOnce;
    expect(log.info.firstCall.args[0]).to.match(/^\[s2s\] GET \/v2\/orgs\/x\/brands\/y\/serenity\/seo\/filters granted clientId=client-1 consumerId=consumer-1 organizationId=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee requestId=req-1$/);
  });

  it('logs an [acl] denial line on a denied S2S read', async () => {
    isS2SConsumer.returns(true);
    hasAccess.resolves(false);
    const { error } = await authorizeOrgAccess(context());
    expect(error.status).to.equal(403);
    expect(log.info.firstCall.args[0]).to.match(/^\[acl\] Denied GET .* reason=no-org-access clientId=client-1 consumerId=consumer-1 requestId=req-1$/);
  });

  it('falls back to "n/a" and "unknown" when the S2S consumer, the invocation and the path are not set', async () => {
    isS2SConsumer.returns(true);
    await authorizeOrgAccess(context({ s2sConsumer: undefined, invocation: undefined, pathInfo: undefined }));
    expect(log.info.firstCall.args[0]).to.match(/^\[s2s\] GET unknown-route granted clientId=n\/a consumerId=n\/a organizationId=.* requestId=unknown$/);
  });

  it('names the route with the label its caller passes when the request carries no path suffix, in both audit lines', async () => {
    isS2SConsumer.returns(true);
    await authorizeOrgAccess(context({ pathInfo: undefined }), { routeLabel: 'seo-route' });
    expect(log.info.firstCall.args[0]).to.match(/^\[s2s\] GET seo-route granted /);
    hasAccess.resolves(false);
    await authorizeOrgAccess(context({ pathInfo: { method: 'POST' } }), { routeLabel: 'elements-route' });
    expect(log.info.secondCall.args[0]).to.match(/^\[acl\] Denied POST elements-route - reason=no-org-access /);
  });

  it('prefers the path suffix of the request to the caller\'s label', async () => {
    isS2SConsumer.returns(true);
    await authorizeOrgAccess(context(), { routeLabel: 'seo-route' });
    expect(log.info.firstCall.args[0]).to.include('GET /v2/orgs/x/brands/y/serenity/seo/filters granted');
    expect(log.info.firstCall.args[0]).to.not.include('seo-route');
  });

  it('does not require a logger', async () => {
    isS2SConsumer.returns(true);
    const result = await authorizeOrgAccess(context({ log: undefined }));
    expect(result.organization).to.equal(organization);
  });
});
