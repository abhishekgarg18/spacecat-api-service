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

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

describe('getInsightsAdmissionError', () => {
  let getInsightsAdmissionError;
  let createForSite;
  let configuration;
  let context;
  const site = { getBaseURL: () => 'https://example.com' };

  before(async () => {
    createForSite = sinon.stub();
    ({ getInsightsAdmissionError } = await esmock('../../../src/support/slack/insights-admission.js', {
      '@adobe-aem-sites/spacecat-shared-tier-client': { default: { createForSite } },
    }));
  });

  beforeEach(() => {
    createForSite.reset();
    createForSite.resolves({ checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: { id: 'e' } }) });
    configuration = { isHandlerDisabledForSite: sinon.stub().returns(false) };
    context = {
      dataAccess: { Configuration: { findLatest: sinon.stub().resolves(configuration) } },
      log: { error: sinon.stub() },
    };
  });

  it('admits an enrolled site whose handler is not disabled', async () => {
    expect(await getInsightsAdmissionError(site, 'insights-report-generation', context)).to.equal(null);
  });

  it('refuses a deny-listed handler without checking entitlement', async () => {
    configuration.isHandlerDisabledForSite.returns(true);
    expect(await getInsightsAdmissionError(site, 'insights-report-generation', context))
      .to.match(/explicitly disabled/);
    expect(createForSite).not.to.have.been.called;
  });

  it('refuses a site without enrollment', async () => {
    createForSite.resolves({
      checkValidEntitlement: sinon.stub().resolves({ siteEnrollment: null }),
    });
    expect(await getInsightsAdmissionError(site, 'insights-report-generation', context))
      .to.match(/not entitled/);
  });

  it('refuses and logs when the entitlement check fails', async () => {
    createForSite.rejects(new Error('tier down'));
    expect(await getInsightsAdmissionError(site, 'insights-report-generation', context))
      .to.match(/not entitled/);
    expect(context.log.error).to.have.been.calledOnce;
  });
});
