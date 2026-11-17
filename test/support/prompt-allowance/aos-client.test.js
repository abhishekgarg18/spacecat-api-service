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

/* eslint-env mocha */
import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  createAosClient, isValidCpaId, MAX_CPA_IDS_PER_REQUEST,
} from '../../../src/support/prompt-allowance/aos-client.js';

use(chaiAsPromised);
use(sinonChai);

describe('aos-client', () => {
  let fetchImpl;
  const client = (timeoutMs = 1000) => createAosClient({
    baseUrl: 'https://aos-stage.adobe.io',
    apiKey: 'cid',
    getToken: async () => 'tok',
    timeoutMs,
    fetchImpl,
  });
  const ok = (body) => ({ status: 200, json: async () => body });
  const paths = () => fetchImpl.getCalls().map((c) => new URL(c.args[0]).pathname);
  const manyIds = () => Array.from({ length: MAX_CPA_IDS_PER_REQUEST + 1 }, (_, i) => `C${i}`);

  beforeEach(() => {
    fetchImpl = sinon.stub();
  });

  it('accepts CPA ids made of letters, digits, _ and -', () => {
    expect(isValidCpaId('l9JxO-rrm9R1Tn3IJhm9wIBsEAZ7472mmO5Z_w1uaqc')).to.equal(true);
  });

  ['a.b', 'a:b', 'a,b', 'a/b', '', 42, null].forEach((id) => {
    it(`rejects CPA id ${JSON.stringify(id)}`, () => {
      expect(isValidCpaId(id)).to.equal(false);
    });
  });

  [[], ['ok', 'a.b'], 'CPA_1'].forEach((ids) => {
    it(`rejects ${JSON.stringify(ids)} without a request`, async () => {
      const err = await expect(client().getProductArrangements(ids)).to.be.rejected;
      expect(err.code).to.equal('BAD_INPUT');
      expect(fetchImpl).to.not.have.been.called;
    });
  });

  it('fetches de-duplicated ids comma-separated in one call', async () => {
    fetchImpl.resolves(ok([{ requested_cpa_id: 'A' }, { requested_cpa_id: 'B' }]));
    const res = await client().getProductArrangements(['A', 'B', 'A']);
    expect(paths()).to.deep.equal(['/product_arrangements/A,B']);
    expect(res.arrangements).to.have.length(2);
  });

  it('treats 404 as no arrangements', async () => {
    fetchImpl.resolves({ status: 404 });
    expect((await client().getProductArrangements(['A'])).arrangements).to.deep.equal([]);
  });

  it('batches more than MAX_CPA_IDS_PER_REQUEST ids', async () => {
    const ids = manyIds();
    fetchImpl.onFirstCall().resolves(ok([{ requested_cpa_id: 'C0' }]));
    fetchImpl.onSecondCall().resolves(ok([{ requested_cpa_id: 'C20' }]));
    const res = await client().getProductArrangements(ids);
    expect(paths()).to.deep.equal([
      `/product_arrangements/${ids.slice(0, MAX_CPA_IDS_PER_REQUEST).join(',')}`,
      `/product_arrangements/${ids[MAX_CPA_IDS_PER_REQUEST]}`,
    ]);
    expect(res.arrangements.map((a) => a.requested_cpa_id)).to.deep.equal(['C0', 'C20']);
  });

  it('fails the whole read when a later batch fails', async () => {
    fetchImpl.onFirstCall().resolves(ok([]));
    fetchImpl.onSecondCall().resolves({ status: 503 });
    const err = await expect(client().getProductArrangements(manyIds())).to.be.rejected;
    expect(err.code).to.equal('TRANSIENT');
  });

  it('gives later batches only the remaining shared budget', async () => {
    const clock = sinon.useFakeTimers({ now: 0, toFake: ['Date'] });
    try {
      // Each batch takes 600 ms, within the 1000 ms per-call budget but not twice.
      fetchImpl.callsFake(async (url, { timeout }) => {
        if (timeout < 600) {
          clock.tick(timeout);
          throw Object.assign(new Error('timed out'), { code: 'ETIMEOUT' });
        }
        clock.tick(600);
        return ok([]);
      });
      const err = await expect(client(1000).getProductArrangements(manyIds())).to.be.rejected;
      expect(err.code).to.equal('TIMEOUT');
      expect(fetchImpl).to.have.been.calledTwice;
      expect(fetchImpl.firstCall.args[1].timeout).to.equal(1000);
      expect(fetchImpl.secondCall.args[1].timeout).to.equal(400);
    } finally {
      clock.restore();
    }
  });
});
