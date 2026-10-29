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

import {
  computeSecurityXssValue,
  refreshSecurityXssValue,
} from '../../src/support/security-xss-value.js';

use(sinonChai);

const OPP_ID = 'f3333333-3333-4333-b333-333333333333';
const SITE_ID = 'e2222222-2222-4222-b222-222222222222';

const RISK = { annual: { low: 2500, high: 12500 }, category: 'security' };

describe('security-xss-value', () => {
  let sandbox;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { info: sandbox.stub(), warn: sandbox.stub() };
  });

  afterEach(() => sandbox.restore());

  const makeOpportunity = ({ type = 'security-xss', data = {}, statuses = [] } = {}) => ({
    getId: () => OPP_ID,
    getSiteId: () => SITE_ID,
    getType: () => type,
    getData: () => data,
    setData: sandbox.stub(),
    getSuggestions: sandbox.stub()
      .resolves(statuses.map((status) => ({ getStatus: () => status }))),
    save: sandbox.stub().resolves(),
  });

  describe('computeSecurityXssValue', () => {
    it('prices one confirmed finding at 2-6 h and books the security risk (wiki example D)', () => {
      expect(computeSecurityXssValue(1)).to.deep.equal({
        laborSaved: { hours: { low: 2, high: 6 }, usd: { low: 700, high: 2100 } },
        riskAvoided: RISK,
        valueMeta: {
          model: 'security-xss-value-v1', unit: 'finding', rawUnits: 1, units: 1, rate: 350,
        },
      });
    });

    it('scales labor with the findings but keeps risk flat', () => {
      const value = computeSecurityXssValue(3);
      expect(value.laborSaved).to.deep.equal({
        hours: { low: 6, high: 18 },
        usd: { low: 2100, high: 6300 },
      });
      expect(value.riskAvoided).to.deep.equal(RISK);
    });

    it('zeroes labor and omits risk with no open finding or an invalid count', () => {
      [0, -1, Number.NaN, undefined].forEach((count) => {
        const value = computeSecurityXssValue(count);
        expect(value.laborSaved.usd).to.deep.equal({ low: 0, high: 0 });
        expect(value.valueMeta).to.include({ rawUnits: 0, units: 0 });
        expect(value).to.not.have.property('riskAvoided');
      });
    });
  });

  describe('refreshSecurityXssValue', () => {
    it('ignores other opportunity types without a database call', async () => {
      const Opportunity = { findById: sandbox.stub() };
      const result = await refreshSecurityXssValue(
        { Opportunity, log },
        makeOpportunity({ type: 'meta-tags' }),
      );
      expect(result).to.equal(false);
      expect(Opportunity.findById).to.not.have.been.called;
    });

    it('ignores a missing opportunity entity', async () => {
      const Opportunity = { findById: sandbox.stub() };
      expect(await refreshSecurityXssValue({ Opportunity, log }, null)).to.equal(false);
      expect(Opportunity.findById).to.not.have.been.called;
    });

    it('skips the write when the opportunity no longer exists', async () => {
      const Opportunity = { findById: sandbox.stub().resolves(null) };
      const result = await refreshSecurityXssValue({ Opportunity, log }, makeOpportunity());
      expect(result).to.equal(false);
      expect(log.warn).to.not.have.been.called;
    });

    it('reloads the opportunity and counts only NEW and APPROVED findings', async () => {
      const stale = makeOpportunity();
      const fresh = makeOpportunity({
        data: { page: 'https://example.com', riskAvoided: { stale: true } },
        statuses: ['NEW', 'APPROVED', 'PENDING_VALIDATION', 'IN_PROGRESS', 'FIXED', 'SKIPPED'],
      });
      const Opportunity = { findById: sandbox.stub().resolves(fresh) };

      expect(await refreshSecurityXssValue({ Opportunity, log }, stale)).to.equal(true);

      expect(Opportunity.findById).to.have.been.calledOnceWith(OPP_ID);
      expect(stale.setData).to.not.have.been.called;
      const data = fresh.setData.firstCall.args[0];
      expect(data.page).to.equal('https://example.com');
      expect(data.valueMeta).to.include({ rawUnits: 2, units: 2 });
      expect(data.laborSaved.usd).to.deep.equal({ low: 1400, high: 4200 });
      expect(data.riskAvoided).to.deep.equal(RISK);
      expect(fresh.save).to.have.been.calledAfter(fresh.setData);
      expect(log.info).to.have.been.calledWithMatch('[security-xss-value]');
    });

    it('zeroes labor and removes risk when the last finding is closed', async () => {
      const fresh = makeOpportunity({
        data: { laborSaved: { usd: { low: 700, high: 2100 } }, riskAvoided: RISK },
        statuses: ['FIXED'],
      });
      const Opportunity = { findById: sandbox.stub().resolves(fresh) };

      expect(await refreshSecurityXssValue({ Opportunity, log }, makeOpportunity())).to.equal(true);

      const data = fresh.setData.firstCall.args[0];
      expect(data.laborSaved.usd).to.deep.equal({ low: 0, high: 0 });
      expect(data).to.not.have.property('riskAvoided');
    });

    it('writes the value when the opportunity has no data yet', async () => {
      const fresh = makeOpportunity({ data: null, statuses: ['NEW'] });
      const Opportunity = { findById: sandbox.stub().resolves(fresh) };

      expect(await refreshSecurityXssValue({ Opportunity, log }, makeOpportunity())).to.equal(true);

      expect(fresh.setData.firstCall.args[0]).to.deep.equal(computeSecurityXssValue(1));
    });

    it('logs the error and keeps the previous value when saving fails', async () => {
      const fresh = makeOpportunity({ statuses: ['NEW'] });
      const error = new Error('boom');
      fresh.save.rejects(error);
      const Opportunity = { findById: sandbox.stub().resolves(fresh) };

      const result = await refreshSecurityXssValue({ Opportunity, log }, makeOpportunity());
      expect(result).to.equal(false);
      expect(log.warn).to.have.been.calledWithMatch(
        `[security-xss-value] opportunity ${OPP_ID} - value estimation failed`,
        error,
      );
    });

    it('logs and skips the write when loading the findings fails', async () => {
      const fresh = makeOpportunity();
      fresh.getSuggestions.rejects(new Error('db down'));
      const Opportunity = { findById: sandbox.stub().resolves(fresh) };

      const result = await refreshSecurityXssValue({ Opportunity, log }, makeOpportunity());
      expect(result).to.equal(false);
      expect(fresh.setData).to.not.have.been.called;
      expect(log.warn).to.have.been.calledWithMatch('db down');
    });
  });
});
