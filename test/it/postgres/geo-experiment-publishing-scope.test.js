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
import { ctx } from './harness.js';
import { resetPostgres, seedGeoExperimentPublishingScopeFixture } from './seed.js';
import {
  BRAND_1_ID,
  GEO_EXP_PUBLISHING_SCOPE_ID,
  MARKET_SITE_1_ID,
  ORG_1_ID,
  SITE_1_ID,
} from '../shared/seed-ids.js';

describe('Geo experiment publishing authority', () => {
  const path = `/sites/${MARKET_SITE_1_ID}/geo-experiments/${GEO_EXP_PUBLISHING_SCOPE_ID}`;

  before(async () => {
    await resetPostgres();
    await seedGeoExperimentPublishingScopeFixture();
  });
  after(resetPostgres);

  it('proves raw secondary membership through the deployed HTTP middleware', async () => {
    const response = await ctx.httpClient.user.get(`${path}?includePublishingScope=true`);
    expect(response.status).to.equal(200);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    expect(response.body.publishingScope).to.deep.equal({
      organizationId: ORG_1_ID,
      brandId: BRAND_1_ID,
      isMember: true,
    });
  });

  it('derives selection from the experiment rather than a caller brand hint', async () => {
    const response = await ctx.httpClient.user.get(
      `${path}?includePublishingScope=true&brandId=${SITE_1_ID}`,
    );
    expect(response.status).to.equal(200);
    expect(response.body.publishingScope.brandId).to.equal(BRAND_1_ID);
  });

  it('keeps the ordinary response unchanged', async () => {
    const response = await ctx.httpClient.user.get(path);
    expect(response.status).to.equal(200);
    expect(response.body).not.to.have.property('publishingScope');
  });

  it('cannot read the experiment through another site', async () => {
    const response = await ctx.httpClient.user.get(
      `/sites/${SITE_1_ID}/geo-experiments/${GEO_EXP_PUBLISHING_SCOPE_ID}?includePublishingScope=true`,
    );
    expect(response.status).to.equal(404);
    expect(response.headers.get('cache-control')).to.equal('no-store');
  });

  it('matches uppercase experiment metadata to PostgreSQL canonical brand UUIDs', async () => {
    await resetPostgres();
    await seedGeoExperimentPublishingScopeFixture(BRAND_1_ID.toUpperCase());
    const response = await ctx.httpClient.user.get(`${path}?includePublishingScope=true`);
    expect(response.status).to.equal(200);
    expect(response.body.publishingScope).to.deep.equal({
      organizationId: ORG_1_ID,
      brandId: BRAND_1_ID.toUpperCase(),
      isMember: true,
    });
  });
});

describe('Geo experiment deployment requester', () => {
  const path = `/sites/${MARKET_SITE_1_ID}/geo-experiments/${GEO_EXP_PUBLISHING_SCOPE_ID}`;
  const deploymentRequestedBy = 'requester@example.com';

  before(async () => {
    await resetPostgres();
    await seedGeoExperimentPublishingScopeFixture(BRAND_1_ID, { deploymentRequestedBy });
  });
  after(resetPostgres);

  it('retains the authenticated requester across a metadata replacement and reload', async () => {
    const response = await ctx.httpClient.user.patch(path, { metadata: { note: 'updated' } });
    expect(response.status).to.equal(200);
    expect(response.body.metadata).to.deep.equal({ note: 'updated', deploymentRequestedBy });
    const stored = await ctx.httpClient.user.get(path);
    expect(stored.status).to.equal(200);
    expect(stored.body.metadata).to.deep.equal(response.body.metadata);
  });

  it('rejects requester impersonation without persisting other changes', async () => {
    const before = await ctx.httpClient.user.get(path);
    const response = await ctx.httpClient.user.patch(path, {
      name: 'Must not change',
      metadata: { deploymentRequestedBy: 'spoofed@example.com' },
    });
    expect(response.status).to.equal(400);
    const stored = await ctx.httpClient.user.get(path);
    expect(stored.body).to.deep.equal(before.body);
  });
});
