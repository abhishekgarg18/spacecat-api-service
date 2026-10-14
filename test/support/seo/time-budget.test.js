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

/* eslint-disable max-len -- test names and assertion messages are clearer on one line */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import { SeoError } from '../../../src/support/seo/errors.js';
import { createTimeBudget, requestArrivalMs } from '../../../src/support/seo/time-budget.js';
import { HANDLER_BUDGET_MS, LEG_TIMEOUT_MS, MIN_CALL_BUDGET_MS } from '../../../src/support/seo/constants.js';

use(chaiAsPromised);

const NOW = 1_800_000_000_000;

describe('seo time budget', () => {
  let sandbox;
  let clock;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clock = sandbox.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('has a 22 s request budget, a 20 s call cap and a 1.5 s floor', () => {
    expect(HANDLER_BUDGET_MS).to.equal(22_000);
    expect(LEG_TIMEOUT_MS).to.equal(20_000);
    expect(MIN_CALL_BUDGET_MS).to.equal(1_500);
  });

  describe('requestArrivalMs', () => {
    const ctxWith = (requestContext) => ({ invocation: { event: { requestContext } } });

    it('is the API Gateway request time of a REST API event', () => {
      expect(requestArrivalMs(ctxWith({ requestTimeEpoch: NOW - 4_000 }), NOW)).to.equal(NOW - 4_000);
    });

    it('is the request time of an HTTP API event', () => {
      expect(requestArrivalMs(ctxWith({ timeEpoch: NOW - 2_500 }), NOW)).to.equal(NOW - 2_500);
    });

    it('falls back to the handler start when the event carries no request time', () => {
      [undefined, {}, { invocation: {} }, { invocation: { event: {} } }, ctxWith({}), ctxWith({ requestTimeEpoch: 'soon' }),
        ctxWith({ requestTimeEpoch: 0 }), ctxWith({ requestTimeEpoch: null }), ctxWith({ requestTimeEpoch: -5 })]
        .forEach((ctx) => expect(requestArrivalMs(ctx, NOW), JSON.stringify(ctx)).to.equal(NOW));
    });

    it('defaults the handler start to now', () => {
      expect(requestArrivalMs({})).to.equal(NOW);
    });

    it('cannot be ahead of the handler start: a gateway clock in front of ours grants no extra time', () => {
      expect(requestArrivalMs(ctxWith({ requestTimeEpoch: NOW + 9_000 }), NOW)).to.equal(NOW);
    });

    it('cannot be older than the budget: such a request is simply out of time', () => {
      expect(requestArrivalMs(ctxWith({ requestTimeEpoch: NOW - 60_000 }), NOW)).to.equal(NOW - HANDLER_BUDGET_MS);
    });
  });

  describe('createTimeBudget', () => {
    it('gives a call min(20 s, what remains) and 20 s at the start', () => {
      const budget = createTimeBudget({ startedAt: NOW });
      expect(budget.remainingMs()).to.equal(22_000);
      expect(budget.callBudgetMs()).to.equal(20_000);
      clock.tick(1_000);
      expect(budget.callBudgetMs()).to.equal(20_000);
      clock.tick(4_000);
      expect(budget.remainingMs()).to.equal(17_000);
      expect(budget.callBudgetMs()).to.equal(17_000);
    });

    it('starts its clock at the given arrival, not at its creation', () => {
      const budget = createTimeBudget({ startedAt: NOW - 9_000 });
      expect(budget.remainingMs()).to.equal(13_000);
      expect(budget.callBudgetMs()).to.equal(13_000);
    });

    it('defaults its arrival to now', () => {
      expect(createTimeBudget().remainingMs()).to.equal(22_000);
    });

    it('answers a typed upstreamTimeout instead of starting a call with less than the 1.5 s floor left', () => {
      const budget = createTimeBudget({ startedAt: NOW });
      clock.tick(20_500);
      expect(budget.callBudgetMs()).to.equal(1_500);
      clock.tick(1);
      expect(() => budget.callBudgetMs()).to.throw(SeoError).with.property('code', 'upstreamTimeout');
      expect(() => budget.assertRemaining()).to.throw(SeoError).with.property('status', 504);
      clock.tick(5_000);
      expect(() => budget.callBudgetMs()).to.throw(SeoError).with.property('status', 504);
    });

    it('assertRemaining passes while the floor is met', () => {
      const budget = createTimeBudget({ startedAt: NOW });
      expect(() => budget.assertRemaining()).to.not.throw();
    });

    describe('bound', () => {
      it('returns what the phase returns and leaves no timer behind', async () => {
        const budget = createTimeBudget({ startedAt: NOW });
        expect(await budget.bound('phase', async () => 'done')).to.equal('done');
        expect(clock.countTimers()).to.equal(0);
      });

      it('passes through the error the phase raises, and leaves no timer behind', async () => {
        const budget = createTimeBudget({ startedAt: NOW });
        const failure = new Error('boom');
        await expect(budget.bound('phase', async () => {
          throw failure;
        })).to.be.rejectedWith(failure);
        await expect(budget.bound('phase', () => {
          throw failure;
        })).to.be.rejectedWith(failure);
        expect(clock.countTimers()).to.equal(0);
      });

      it('answers a typed upstreamTimeout when the phase outlives what remains, naming the phase for the log only', async () => {
        const budget = createTimeBudget({ startedAt: NOW });
        clock.tick(3_000);
        const outcome = budget.bound('promise-token exchange', () => new Promise(() => {})).catch((e) => e);
        await clock.tickAsync(18_999);
        expect(clock.countTimers()).to.equal(1);
        await clock.tickAsync(1);
        const error = await outcome;
        expect(error).to.be.instanceOf(SeoError);
        expect(error).to.include({ status: 504, code: 'upstreamTimeout' });
        expect(error.detail).to.equal('promise-token exchange did not finish within the 19000ms left of the request budget');
        expect(error.message).to.equal('The data source did not answer in time');
        expect(clock.countTimers()).to.equal(0);
      });

      it('caps a phase at 20 s even when more remains', async () => {
        const budget = createTimeBudget({ startedAt: NOW });
        const outcome = budget.bound('phase', () => new Promise(() => {})).catch((e) => e);
        await clock.tickAsync(19_999);
        expect(clock.countTimers()).to.equal(1);
        await clock.tickAsync(1);
        expect(await outcome).to.include({ code: 'upstreamTimeout' });
      });

      it('does not start the phase when less than the floor remains', async () => {
        const budget = createTimeBudget({ startedAt: NOW - 20_600 });
        const start = sandbox.stub().resolves('x');
        await expect(budget.bound('phase', start)).to.be.rejectedWith(SeoError)
          .and.eventually.include({ status: 504, code: 'upstreamTimeout' });
        expect(start.called).to.equal(false);
        expect(clock.countTimers()).to.equal(0);
      });
    });
  });
});
