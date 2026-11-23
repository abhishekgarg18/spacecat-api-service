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

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';

import {
  isSubnationalMarketsEnabled,
  SUBNATIONAL_MARKETS_FLAG,
} from '../../../src/support/serenity/subnational-markets-flag.js';

use(sinonChai);

const ORG = 'cb9df376-a5d8-47e3-94f5-d9687a376eed';
const IMS_ORG = '632645F86160D2940A495E6D@AdobeOrg';

describe('subnational-markets-flag', () => {
  let sandbox;
  let variation;
  const context = () => ({ env: { AWS_ENV: 'prod' }, log: { warn: sandbox.stub() } });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    variation = sandbox.stub();
    sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ variation });
  });
  afterEach(() => sandbox.restore());

  it('evaluates FT_LLMO-7548 with the UI organization context: path org as key, IMS org as identityProviderId', async () => {
    variation.resolves(true);
    expect(await isSubnationalMarketsEnabled(context(), { organizationId: ORG, imsOrgId: IMS_ORG }))
      .to.equal(true);
    expect(variation).to.have.been.calledOnceWith(SUBNATIONAL_MARKETS_FLAG, {
      kind: 'multi',
      environment: { key: 'prod', name: 'prod' },
      organization: { key: ORG, name: ORG, identityProviderId: IMS_ORG },
    }, null);
  });

  it('is off when LaunchDarkly answers false or fails; without an IMS org the context has none', async () => {
    variation.resolves(false);
    expect(await isSubnationalMarketsEnabled(context(), { organizationId: ORG, imsOrgId: IMS_ORG }))
      .to.equal(false);
    variation.rejects(new Error('LaunchDarkly down'));
    expect(await isSubnationalMarketsEnabled(context(), { organizationId: ORG, imsOrgId: IMS_ORG }))
      .to.equal(false);
    variation.resolves(true);
    await isSubnationalMarketsEnabled(context(), { organizationId: ORG, imsOrgId: null });
    expect(variation.lastCall.args[1].organization).to.deep.equal({ key: ORG, name: ORG });
  });
});
