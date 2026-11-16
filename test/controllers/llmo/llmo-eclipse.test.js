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
import { ErrorWithStatusCode } from '../../../src/support/utils.js';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const SITE_ID = '22222222-2222-4222-8222-222222222222';
const BRAND_ID = '33333333-3333-4333-8333-333333333333';

describe('Eclipse URL Inspector owned URLs', () => {
  let createHandler;
  let sandbox;
  let reader;
  let authorize;
  let client;
  let siteQuery;
  let context;

  before(async () => {
    ({ createEclipseUrlInspectorOwnedUrlsHandler: createHandler } = await esmock(
      '../../../src/controllers/llmo/llmo-eclipse.js',
      {
        '../../../src/support/hlx-url-citations.js': {
          readHlxOwnedUrls: (...args) => reader(...args),
        },
      },
    ));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    reader = sandbox.stub().resolves({
      dataSource: 'hlx',
      urls: [],
      totalCount: 0,
      limitations: ['traffic-unavailable', 'url-prompt-drilldown-unavailable'],
    });
    authorize = sandbox.stub().resolves({ organization: { getId: () => ORG_ID } });
    siteQuery = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      limit: sandbox.stub().resolves({ data: [{ id: SITE_ID }], error: null }),
    };
    client = {
      from: sandbox.stub().returns(siteQuery),
      rpc: sandbox.stub().throws(new Error('The HLX endpoint must not query a PG RPC')),
    };
    context = {
      params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
      data: { siteId: SITE_ID },
      log: { error: sandbox.stub(), info: sandbox.stub(), warn: sandbox.stub() },
      attributes: { authInfo: { isS2SConsumer: () => false } },
      dataAccess: {
        Site: { postgrestService: client },
        Organization: {
          findById: sandbox.stub().resolves({ getId: () => ORG_ID, getImsOrgId: () => 'ims-org' }),
        },
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('returns HLX results with normalized filters and pagination without a PG RPC', async () => {
    Object.assign(context.data, {
      platform: 'openai',
      startDate: '2026-10-12',
      endDate: '2026-11-08',
      categoryId: 'Coffee',
      regionCode: 'US',
      page: 2,
      pageSize: 10,
    });
    const result = {
      dataSource: 'hlx', urls: [{ url: 'https://example.com/Guide', citations: 42 }], totalCount: 1,
    };
    reader.resolves(result);
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal(result);
    expect(reader.calledOnce).to.equal(true);
    expect(reader.firstCall.args[0]).to.equal(context);
    expect(reader.firstCall.args[1]).to.equal(client);
    expect(reader.firstCall.args[2]).to.include({
      model: 'chatgpt-paid',
      siteId: SITE_ID,
      startDate: '2026-10-12',
      endDate: '2026-11-08',
    });
    expect(reader.firstCall.args[2].categoryNames).to.deep.equal(['Coffee']);
    expect(reader.firstCall.args[2].regionCodesList).to.deep.equal(['US']);
    expect(reader.firstCall.args[3]).to.include({ page: 2, pageSize: 10 });
    expect(client.rpc.called).to.equal(false);
  });

  it('uses the existing default date window, page size and no platform filter', async () => {
    sandbox.useFakeTimers({ now: new Date('2026-11-09T12:00:00Z'), toFake: ['Date'] });
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(200);
    expect(reader.firstCall.args[2]).to.include({
      model: null, startDate: '2026-10-12', endDate: '2026-11-09',
    });
    expect(reader.firstCall.args[3]).to.include({ page: 0, pageSize: 50 });
  });

  it('authorizes the organization before any site lookup or HLX read', async () => {
    authorize.rejects(new Error('Only users belonging to the organization'));
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(403);
    expect(client.from.called).to.equal(false);
    expect(reader.called).to.equal(false);
  });

  it('rejects all-brand selections rather than inferring an HLX brand', async () => {
    context.params.brandId = 'all';
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(400);
    expect(reader.called).to.equal(false);
  });

  it('rejects a missing or malformed site ID before querying site membership', async () => {
    delete context.data.siteId;
    expect((await createHandler(authorize)(context)).status).to.equal(400);
    context.data.siteId = 'not-a-uuid';
    expect((await createHandler(authorize)(context)).status).to.equal(400);
    expect(client.from.called).to.equal(false);
    expect(reader.called).to.equal(false);
  });

  it('rejects a foreign site before invoking the HLX reader', async () => {
    siteQuery.limit.resolves({ data: [], error: null });
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(403);
    expect(siteQuery.eq.firstCall.args).to.deep.equal(['id', SITE_ID]);
    expect(siteQuery.eq.secondCall.args).to.deep.equal(['organization_id', ORG_ID]);
    expect(reader.called).to.equal(false);
  });

  it('rejects an invalid platform before invoking the reader', async () => {
    context.data.platform = 'not-a-platform';
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(400);
    expect(reader.called).to.equal(false);
  });

  it('surfaces disabled enrollment without falling back to PostgreSQL', async () => {
    reader.rejects(new ErrorWithStatusCode('HLX citations are not enabled', 404));
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(404);
    expect(await response.json()).to.deep.equal({ message: 'HLX citations are not enabled' });
    expect(client.rpc.called).to.equal(false);
    expect(context.log.error.calledOnce).to.equal(true);
  });

  it('maps upstream timeouts to 504 without partial citation totals or PG fallback', async () => {
    reader.rejects(Object.assign(new Error('Request timeout'), { isTimeout: true }));
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(504);
    expect(client.rpc.called).to.equal(false);
  });

  it('logs unexpected failures without exposing internal details', async () => {
    reader.rejects(new Error('private database details'));
    const response = await createHandler(authorize)(context);
    expect(response.status).to.equal(500);
    expect(JSON.stringify(await response.json())).not.to.include('private database details');
    expect(context.log.error.calledOnce).to.equal(true);
    expect(client.rpc.called).to.equal(false);
  });
});
