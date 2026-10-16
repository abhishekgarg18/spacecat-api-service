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
import { triggerBrandClaimsEnrich } from '../../src/support/brand-claims-enrichment.js';

describe('triggerBrandClaimsEnrich', () => {
  const SITE = '22222222-2222-4222-8222-222222222222';
  const ORG = '11111111-1111-4111-8111-111111111111';
  const BRAND = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  let sandbox;
  let context;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const row = {
      id: BRAND, organization_id: ORG, site_id: SITE, status: 'active',
    };
    const from = sandbox.stub().callsFake((table) => {
      expect(table).to.equal('brands');
      const filters = [];
      const query = {
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().callsFake((key, value) => {
          filters.push([key, value]);
          return query;
        }),
        or: sandbox.stub().callsFake((filter) => {
          expect(filter).to.equal('status.is.null,status.neq.deleted');
          return query;
        }),
        limit: sandbox.stub().callsFake(async (limit) => {
          expect(limit).to.equal(2);
          const matches = filters.every(([key, value]) => row[key] === value) ? [row] : [];
          return { data: matches, count: matches.length, error: null };
        }),
      };
      return query;
    });
    context = {
      env: { AUDIT_JOBS_QUEUE_URL: 'https://sqs.example.com/queue' },
      sqs: { sendMessage: sandbox.stub().resolves({ MessageId: 'queue-response' }) },
      dataAccess: { services: { postgrestClient: { from } } },
    };
  });

  afterEach(() => sandbox.restore());

  it('publishes a canonical brand-claims target with top-level mode=enrich', async () => {
    const site = { getId: () => SITE, getOrganizationId: () => ORG };
    const slackContext = { channelId: 'C1', threadTs: 'T1' };

    const brandId = await triggerBrandClaimsEnrich(site, slackContext, context);

    expect(brandId).to.equal(BRAND);
    sinon.assert.calledTwice(context.dataAccess.services.postgrestClient.from);
    sinon.assert.calledOnceWithExactly(context.sqs.sendMessage, 'https://sqs.example.com/queue', {
      type: 'brand-claims',
      siteId: SITE,
      mode: 'enrich',
      auditContext: { brandId: BRAND, slackContext: { channelId: 'C1', threadTs: 'T1' } },
    });
  });
});
