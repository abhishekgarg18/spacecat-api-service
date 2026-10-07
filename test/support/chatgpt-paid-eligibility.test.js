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
import esmock from 'esmock';

const SITE_ID = '22222222-2222-4222-8222-222222222222';

describe('chatgpt-paid-eligibility', () => {
  describe('isChatgptPaidEligible', () => {
    let sandbox;
    let isChatgptPaidEligible;
    let isPayingLlmoSite;
    let context;
    let site;

    beforeEach(async () => {
      sandbox = sinon.createSandbox();
      isPayingLlmoSite = sandbox.stub().resolves(true);

      ({ isChatgptPaidEligible } = await esmock(
        '../../src/support/chatgpt-paid-eligibility.js',
        { '../../src/support/prompt-suggestion-schedules.js': { isPayingLlmoSite } },
      ));

      context = { log: { info: sandbox.stub() } };
      site = { getId: () => SITE_ID };
    });

    afterEach(() => {
      sandbox.restore();
    });

    it('includes ChatGPT Paid for paying sites', async () => {
      expect(await isChatgptPaidEligible(site, context)).to.be.true;
      expect(isPayingLlmoSite.calledOnceWith(site, context)).to.be.true;
      expect(context.log.info.called).to.be.false;
    });

    it('excludes ChatGPT Paid for non-paying sites', async () => {
      isPayingLlmoSite.resolves(false);
      expect(await isChatgptPaidEligible(site, context)).to.be.false;
      expect(context.log.info.calledWithMatch(/LLMO tier is not paid/)).to.be.true;
    });
  });
});
