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

import { createClamClient, isValidImsOrgId } from '../../../src/support/prompt-allowance/clam-client.js';

use(chaiAsPromised);
use(sinonChai);

describe('clam-client', () => {
  let fetchImpl;
  const client = () => createClamClient({
    baseUrl: 'https://clam-stage.adobe.io',
    apiKey: 'cid',
    getToken: async () => 'tok',
    timeoutMs: 1000,
    fetchImpl,
  });

  beforeEach(() => {
    fetchImpl = sinon.stub();
  });

  it('accepts IMS org ids', () => {
    expect(isValidImsOrgId('ABC123@AdobeOrg')).to.equal(true);
  });

  ['ABC123', 'A.B@AdobeOrg', '', undefined].forEach((id) => {
    it(`rejects IMS org id ${JSON.stringify(id)}`, () => {
      expect(isValidImsOrgId(id)).to.equal(false);
    });
  });

  it('rejects an invalid IMS org id without a request', async () => {
    const err = await expect(client().getLicenses('nope')).to.be.rejected;
    expect(err.code).to.equal('BAD_INPUT');
    expect(fetchImpl).to.not.have.been.called;
  });

  it('requests active licences with FI and legacy data and the CLAM scope header', async () => {
    fetchImpl.resolves({ status: 200, json: async () => [{ license_id: 'L1' }] });
    const res = await client().getLicenses('ABC@AdobeOrg');
    expect(res.status).to.equal(200);
    expect(res.licenses).to.deep.equal([{ license_id: 'L1' }]);
    const url = new URL(fetchImpl.firstCall.args[0]);
    expect(url.pathname).to.equal('/licenses');
    expect(Object.fromEntries(url.searchParams)).to.deep.equal({
      owner_id: 'ABC@AdobeOrg',
      include_legacy_data: 'true',
      include_fulfillable_items: 'true',
      include_inactive_licenses: 'false',
    });
    expect(fetchImpl.firstCall.args[1].headers['x-gw-ims-scope']).to.equal('CLAM_READ');
  });

  it('returns no licences on 404', async () => {
    fetchImpl.resolves({ status: 404 });
    const res = await client().getLicenses('ABC@AdobeOrg');
    expect(res.status).to.equal(404);
    expect(res.licenses).to.deep.equal([]);
  });
});
