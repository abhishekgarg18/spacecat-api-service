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

import {
  applyBrandClaimsScheduling,
  assertBrandClaimsTargets,
  hasBrandClaimsTargets,
} from '../../src/support/brand-claims-scheduling.js';

use(sinonChai);

const SITE_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_A = '33333333-3333-4333-8333-333333333333';
const BRAND_B = '44444444-4444-4444-8444-444444444444';

const apply = (configuration, site, enabled) => applyBrandClaimsScheduling(
  configuration,
  site,
  { brandId: BRAND_A, enabled },
);

describe('brand-claims-scheduling', () => {
  let sandbox;
  let site;

  const makeConfiguration = (handlerEnabled, targets) => ({
    isHandlerEnabledForSite: sandbox.stub().returns(handlerEnabled),
    enableHandlerForSite: sandbox.stub(),
    disableHandlerForSite: sandbox.stub(),
    hasJobTargets: sandbox.stub().callsFake((type) => type === 'brand-claims'),
    getJobTargets: sandbox.stub().returns(targets),
    addJobTarget: sandbox.stub().returns(true),
    removeJobTarget: sandbox.stub().returns(true),
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    site = { getId: () => SITE_ID.toUpperCase() };
  });

  afterEach(() => sandbox.restore());

  describe('hasBrandClaimsTargets / assertBrandClaimsTargets', () => {
    it('is false when the Configuration model has no target helpers', () => {
      const configuration = makeConfiguration(false, []);
      delete configuration.hasJobTargets;
      expect(hasBrandClaimsTargets(configuration)).to.equal(false);
      expect(() => assertBrandClaimsTargets(configuration)).to.throw(/no targets yet/)
        .with.property('code', 'brand_claims_targets_missing');
    });

    it('is false when the job has no targets record', () => {
      const configuration = makeConfiguration(false, []);
      configuration.hasJobTargets.returns(false);
      expect(hasBrandClaimsTargets(configuration)).to.equal(false);
      expect(() => assertBrandClaimsTargets(configuration)).to.throw(/no targets yet/);
    });

    it('is true when the job has a targets record', () => {
      const configuration = makeConfiguration(false, []);
      expect(hasBrandClaimsTargets(configuration)).to.equal(true);
      expect(() => assertBrandClaimsTargets(configuration)).not.to.throw();
    });
  });

  describe('applyBrandClaimsScheduling', () => {
    it('adds the target and enables the site handler', () => {
      const configuration = makeConfiguration(false, []);
      const result = apply(configuration, site, true);
      expect(result).to.deep.equal({ changed: true, handlerEnabled: true });
      expect(configuration.addJobTarget).to.have.been.calledOnceWith('brand-claims', { siteId: SITE_ID.toUpperCase(), brandId: BRAND_A });
      expect(configuration.enableHandlerForSite).to.have.been.calledOnceWith('brand-claims', site);
    });

    it('reports a change when only the site handler was off', () => {
      const configuration = makeConfiguration(false, []);
      configuration.addJobTarget.returns(false);
      expect(apply(configuration, site, true))
        .to.deep.equal({ changed: true, handlerEnabled: true });
    });

    it('reports no change when the target and handler already exist', () => {
      const configuration = makeConfiguration(true, []);
      configuration.addJobTarget.returns(false);
      const result = apply(configuration, site, true);
      expect(result).to.deep.equal({ changed: false, handlerEnabled: true });
      expect(configuration.enableHandlerForSite).not.to.have.been.called;
    });

    it('keeps the site handler while another brand target uses the site', () => {
      const configuration = makeConfiguration(true, [{ siteId: SITE_ID, brandId: BRAND_B }]);
      const result = apply(configuration, site, false);
      expect(result).to.deep.equal({ changed: true, handlerEnabled: true });
      expect(configuration.removeJobTarget).to.have.been.calledOnceWith('brand-claims', { siteId: SITE_ID.toUpperCase(), brandId: BRAND_A });
      expect(configuration.disableHandlerForSite).not.to.have.been.called;
    });

    it('disables the site handler when the last target of the site is removed', () => {
      const configuration = makeConfiguration(true, [{ siteId: '55555555-5555-4555-8555-555555555555', brandId: BRAND_B }]);
      const result = apply(configuration, site, false);
      expect(result).to.deep.equal({ changed: true, handlerEnabled: false });
      expect(configuration.disableHandlerForSite).to.have.been.calledOnceWith('brand-claims', site);
    });

    it('reports a change when only the site handler was on', () => {
      const configuration = makeConfiguration(true, []);
      configuration.removeJobTarget.returns(false);
      expect(apply(configuration, site, false))
        .to.deep.equal({ changed: true, handlerEnabled: false });
    });

    it('reports no change when neither the target nor the handler existed', () => {
      const configuration = makeConfiguration(false, []);
      configuration.removeJobTarget.returns(false);
      const result = apply(configuration, site, false);
      expect(result).to.deep.equal({ changed: false, handlerEnabled: false });
    });
  });
});
