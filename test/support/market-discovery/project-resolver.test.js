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
import { lookupBrand24Project } from '../../../src/support/market-discovery/project-resolver.js';

const ORG_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const BRAND_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
// The embedded brand24_entitlements row of an entitled brand.
const ENTITLED = { brand_id: BRAND_ID };

describe('Brand24 project lookup', () => {
  let sandbox;
  let calls;
  let result;
  let args;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    calls = [];
    result = { data: { id: BRAND_ID, brand24_project_id: '1234567', brand24_entitlements: ENTITLED }, error: null };
    const builder = {
      select: (columns) => {
        calls.push(['select', columns]);
        return builder;
      },
      eq: (column, value) => {
        calls.push(['eq', column, value]);
        return builder;
      },
      maybeSingle: () => Promise.resolve(result),
    };
    args = {
      postgrestClient: {
        from: (table) => {
          calls.push(['from', table]);
          return builder;
        },
      },
      log: { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() },
    };
  });

  afterEach(() => sandbox.restore());

  it('reads the brand and its project id from brands in one query', async () => {
    expect(await lookupBrand24Project(ORG_ID, BRAND_ID, args))
      .to.deep.equal({ ok: true, brandUuid: BRAND_ID, projectId: '1234567' });
    expect(calls).to.deep.equal([
      ['from', 'brands'],
      ['select', 'id, brand24_project_id, brand24_entitlements(brand_id)'],
      ['eq', 'organization_id', ORG_ID],
      ['eq', 'id', BRAND_ID],
    ]);
  });

  it('returns 404 and logs at info when the brand is not in the organization', async () => {
    result = { data: null, error: null };
    const out = await lookupBrand24Project(ORG_ID, BRAND_ID, args);
    expect(out).to.deep.equal({ ok: false, status: 404, message: `Brand not found: ${BRAND_ID}` });
    expect(args.log.info).to.have.been.calledOnce;
    expect(args.log.error).to.not.have.been.called;
  });

  it('returns 403 when the brand lacks the Brand24 entitlement, even with a linked project', async () => {
    result = {
      data: { id: BRAND_ID, brand24_project_id: '1234567', brand24_entitlements: null },
      error: null,
    };
    const out = await lookupBrand24Project(ORG_ID, BRAND_ID, args);
    expect(out).to.deep.equal({
      ok: false, status: 403, message: 'Market Signals is not enabled for this brand',
    });
    expect(args.log.info).to.have.been.calledOnceWithExactly(
      `[market-discovery] Brand24 entitlement missing for brand=${BRAND_ID} org=${ORG_ID} reason=brand24_entitlement`,
    );
  });

  [null, undefined].forEach((missing) => {
    it(`returns 404 with a warning, not an error, when the project id is ${missing}`, async () => {
      result = {
        data: { id: BRAND_ID, brand24_project_id: missing, brand24_entitlements: ENTITLED },
        error: null,
      };
      const out = await lookupBrand24Project(ORG_ID, BRAND_ID, args);
      expect(out).to.deep.include({ ok: false, status: 404 });
      expect(out.message).to.include('not configured for this brand');
      expect(args.log.warn).to.have.been.calledOnce;
      expect(args.log.error).to.not.have.been.called;
    });
  });

  it('wraps a PostgREST error so the caller can log it and answer with its own 500', async () => {
    result = { data: null, error: new Error('private database details') };
    await expect(lookupBrand24Project(ORG_ID, BRAND_ID, args))
      .to.be.rejectedWith('Failed to get brand Brand24 project: private database details');
  });

  it('rejects a stored project id that cannot safely form a vendor path', async () => {
    result = { data: { id: BRAND_ID, brand24_project_id: '../other-project', brand24_entitlements: ENTITLED }, error: null };
    const out = await lookupBrand24Project(ORG_ID, BRAND_ID, args);
    expect(out.status).to.equal(500);
    expect(JSON.stringify(out)).to.not.include('other-project');
    expect(args.log.error).to.have.been.calledOnce;
    expect(args.log.error.firstCall.args[0]).to.not.include('other-project');
  });
});
