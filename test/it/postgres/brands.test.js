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

import { randomUUID } from 'node:crypto';
import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { ctx } from './harness.js';
import {
  resetPostgres,
  seedBrandCandidateLifecycleFixture,
  seedBrandContextFixture,
  seedBrandContextDetailsFixture,
  seedBrandContextSuggestionFixture,
  seedBrandReviewCandidatesFixture,
  seedBrandBoundConfigurationFixture,
  withCompetitorWriteBlocked,
} from './seed.js';
import brandsTests from '../shared/tests/brands.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { BRAND_1_ID, ORG_1_ID } from '../shared/seed-ids.js';
import {
  getBrandAliases, getBrandById, getBrandCompetitors, persistSemrushBrandBinding,
  getBrandCompetitorRecoveryState, updateBrand, upsertBrand,
  cancelProvisioningAttempt, clearAbandonedProvisioningCandidate, getBrandProvisioningState,
  persistProvisioningCandidate,
  promoteProvisioningFailed, rotateProvisioningAttemptForReplacement,
  startProvisioningAttempt, updateProvisioningJobId,
} from '../../../src/support/brands-storage.js';
import { createWriterPostgrestClient } from '../../../src/support/data-access.js';

use(chaiAsPromised);

brandsTests(() => ctx.httpClient, resetPostgres, {
  reviewCandidates: seedBrandReviewCandidatesFixture,
  candidateLifecycle: seedBrandCandidateLifecycleFixture,
  brandContext: seedBrandContextFixture,
  brandContextDetails: seedBrandContextDetailsFixture,
  brandContextSuggestion: seedBrandContextSuggestionFixture,
  boundConfiguration: seedBrandBoundConfigurationFixture,
  withCompetitorWriteBlocked,
});

describe('Brands v2 competitor URL validation boundaries', () => {
  const client = () => createWriterPostgrestClient({
    env: {
      AWS_ENV: 'test',
      POSTGREST_URL: `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`,
      POSTGREST_API_KEY: POSTGREST_WRITER_JWT,
    },
  });
  before(() => resetPostgres());

  it('retains competitor identity and URL on HTTP re-upsert and omitted-collection PATCH', async () => {
    const path = `/v2/orgs/${ORG_1_ID}/brands`;
    const created = await ctx.httpClient.admin.post(path, {
      name: 'HTTP competitor URL identity',
      status: 'pending',
      competitors: [{
        name: 'Rival', url: ' HTTPS://RIVAL.EXAMPLE:0443/A?Q=%2f#Frag ', aliases: ['Original'],
      }],
    });
    expect(created.status).to.equal(201);
    const stored = () => client().from('competitors').select('id,url,aliases')
      .eq('brand_id', created.body.id)
      .single();
    const before = await stored();
    expect(before.error).to.equal(null);
    const upserted = await ctx.httpClient.admin.post(path, {
      name: created.body.name,
      status: 'pending',
      competitors: [{ name: 'Rival' }],
    });
    expect(upserted.status).to.equal(201);
    expect(upserted.body.id).to.equal(created.body.id);
    const patched = await ctx.httpClient.admin.patch(`${path}/${created.body.id}`, {
      description: 'Collection omitted',
    });
    expect(patched.status).to.equal(200);
    expect(patched.body.description).to.equal('Collection omitted');
    expect(patched.body.competitors).to.deep.equal(created.body.competitors);
    const after = await stored();
    expect(after.error).to.equal(null);
    expect(after.data).to.deep.equal(before.data);
    expect(after.data.url).to.equal('https://rival.example:0443/A?Q=%2f#Frag');
  });

  it('rejects invalid active-create competitors before provisioning or brand persistence', async () => {
    const path = `/v2/orgs/${ORG_1_ID}/brands`;
    for (const url of [null, '', 'https://user:password@rival.example']) {
      // eslint-disable-next-line no-await-in-loop
      const rejected = await ctx.httpClient.admin.post(path, {
        name: 'Invalid active competitor URL',
        status: 'active',
        urls: [{ value: 'https://brand.example' }],
        semrushMarket: { location: 'US', language: 'en' },
        competitors: [{ name: 'Invalid Rival', url }],
      });
      expect(rejected.status).to.equal(400);
      expect(rejected.body.message).to.include('Competitor "Invalid Rival"');
    }
    const listed = await ctx.httpClient.admin.get(path);
    expect(listed.status).to.equal(200);
    expect(listed.body.brands.map((brand) => brand.name))
      .not.to.include('Invalid active competitor URL');
  });

  // The data service requires a non-blank URL (llmo8429_competitors_url_present), so historical
  // candidates carry a stored URL that fails the API's URL policy instead of none at all.
  it('rejects approval of historical candidates with invalid URLs but still permits rejection', async () => {
    const path = `/v2/orgs/${ORG_1_ID}/brands`;
    const created = await ctx.httpClient.admin.post(path, {
      name: 'Historical competitor URL review', status: 'pending',
    });
    expect(created.status).to.equal(201);
    const brandId = created.body.id;
    const writer = client();
    const candidates = [
      { name: 'Credential URL Rival', url: 'https://user:password@rival.example' },
      { name: 'Schemeless URL Rival', url: 'rival.example' },
    ];
    const { error } = await writer.from('competitors').insert(candidates.map((candidate) => ({
      ...candidate,
      organization_id: ORG_1_ID,
      brand_id: brandId,
      source: 'discovered',
      status: 'pending',
    })));
    expect(error).to.equal(null);
    const brandPath = `${path}/${brandId}`;
    for (const { name } of candidates) {
      // eslint-disable-next-line no-await-in-loop
      const approved = await ctx.httpClient.admin.patch(`${brandPath}/competitors/status`, {
        name, status: 'active',
      });
      expect(approved.status).to.equal(400);
      expect(approved.body.message).to.include(name);
      // eslint-disable-next-line no-await-in-loop
      const unchanged = await writer.from('competitors').select('url,status')
        .eq('brand_id', brandId)
        .eq('name', name)
        .single();
      expect(unchanged.error).to.equal(null);
      expect(unchanged.data.status).to.equal('pending');
      // eslint-disable-next-line no-await-in-loop
      const rejected = await ctx.httpClient.admin.patch(`${brandPath}/competitors/status`, {
        name, status: 'ignored',
      });
      expect(rejected.status).to.equal(200);
      expect(rejected.body).to.include({ name, status: 'ignored' });
    }
    const after = await ctx.httpClient.admin.get(brandPath);
    expect(after.status).to.equal(200);
    expect(after.body.updatedAt).to.equal(created.body.updatedAt);
    expect(after.body.competitors).to.deep.equal([]);
  });
});

describe('Brand configuration writer predicates', () => {
  const baseUrl = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;
  const PostgrestClient = createDataAccess({ postgrestUrl: baseUrl })
    .services.postgrestClient.constructor;
  const client = (fetcher = fetch) => new PostgrestClient(baseUrl, {
    headers: { authorization: `Bearer ${POSTGREST_WRITER_JWT}` },
    fetch: (url, options) => fetcher(url, {
      ...options, signal: AbortSignal.timeout(10000),
    }),
  });
  let winner;

  before(async () => {
    await resetPostgres();
    winner = await upsertBrand({
      organizationId: ORG_1_ID,
      brand: {
        name: 'Writer predicate winner',
        status: 'pending',
        brandAliases: [{ name: 'Winner alias', regions: ['US'] }],
      },
      forceBrandId: randomUUID(),
      semrushSubWorkspaceId: 'writer-predicate-workspace',
      postgrestClient: client(),
    });
  });

  it('competitor URL re-upserts retain identity and omitted URLs while aliases remain editable', async () => {
    const brand = await upsertBrand({
      organizationId: ORG_1_ID,
      brand: {
        name: 'Competitor URL identity',
        status: 'pending',
        competitors: [{
          name: 'Rival',
          url: ' HTTPS://RIVAL.EXAMPLE:0443/A/../B?Q=X#Frag ',
          regions: ['US'],
          aliases: ['Rival alias'],
        }],
      },
      postgrestClient: client(),
    });
    const stored = () => client().from('competitors').select('*')
      .eq('organization_id', ORG_1_ID)
      .eq('brand_id', brand.id)
      .single();
    const { data: before, error: beforeError } = await stored();
    expect(beforeError).to.equal(null);
    await upsertBrand({
      organizationId: ORG_1_ID,
      brand: {
        name: brand.name, status: 'pending', competitors: [{ name: 'Rival', regions: ['GB'] }],
      },
      postgrestClient: client(),
    });
    const { data: retained, error: retainedError } = await stored();
    expect(retainedError).to.equal(null);
    expect(retained.id).to.equal(before.id);
    expect(retained.url).to.equal('https://rival.example:0443/A/../B?Q=X#Frag');
    expect(retained.source).to.equal('customer');
    expect(retained.status).to.equal('active');
    expect(retained.regions).to.deep.equal(['GB']);
    expect(retained.aliases).to.deep.equal(['Rival alias']);
    await updateBrand({
      organizationId: ORG_1_ID,
      brandId: brand.id,
      updates: { competitors: [{ name: 'Rival', aliases: [] }] },
      postgrestClient: client(),
    });
    const { data: cleared, error: clearedError } = await stored();
    expect(clearedError).to.equal(null);
    expect(cleared.id).to.equal(before.id);
    expect(cleared.url).to.equal(retained.url);
    expect(cleared.aliases).to.deep.equal([]);
  });

  it('competitor URL validation rejects explicit invalid duplicates before the parent mutation', async () => {
    const before = await getBrandById(ORG_1_ID, winner.id, client());
    await expect(updateBrand({
      organizationId: ORG_1_ID,
      brandId: winner.id,
      updates: {
        description: 'Must not be persisted',
        competitors: [
          { name: 'Rival', url: 'https://rival.example' },
          { name: 'Rival', url: null },
        ],
      },
      postgrestClient: client(),
    })).to.be.rejected.and.eventually.include({ status: 400, code: 'invalid_competitor_url' });
    const after = await getBrandById(ORG_1_ID, winner.id, client());
    expect(after.updatedAt).to.equal(before.updatedAt);
    expect(after.description).to.equal(before.description);
  });

  it('competitor URL omission cannot overwrite a concurrent URL change', async () => {
    const brand = await upsertBrand({
      organizationId: ORG_1_ID,
      brand: {
        name: 'Competitor URL race',
        status: 'pending',
        competitors: [{ name: 'Rival', url: 'https://rival.example', aliases: ['Original'] }],
      },
      postgrestClient: client(),
    });
    let changed = false;
    const racing = client(async (url, options) => {
      if (!changed && options.method === 'PATCH' && new URL(url).pathname.endsWith('/competitors')) {
        changed = true;
        expect(JSON.parse(options.body)).not.to.have.property('url');
        const { error } = await client().from('competitors')
          .update({ url: 'https://rival.example/concurrent' })
          .eq('organization_id', ORG_1_ID)
          .eq('brand_id', brand.id);
        expect(error).to.equal(null);
      }
      return fetch(url, options);
    });
    await expect(updateBrand({
      organizationId: ORG_1_ID,
      brandId: brand.id,
      updates: { competitors: [{ name: 'Rival', aliases: ['Losing edit'] }] },
      postgrestClient: racing,
    })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
    expect(changed).to.equal(true);
    const { data: retained, error } = await client().from('competitors').select('url,aliases')
      .eq('organization_id', ORG_1_ID)
      .eq('brand_id', brand.id)
      .single();
    expect(error).to.equal(null);
    expect(retained.url).to.equal('https://rival.example/concurrent');
    expect(retained.aliases).to.deep.equal(['Original']);
  });

  it('keeps the winning save token usable after two primary recovery snapshots', async () => {
    const owned = await getBrandById(ORG_1_ID, BRAND_1_ID, client());
    await seedBrandBoundConfigurationFixture(owned.id);
    const saved = await updateBrand({
      organizationId: ORG_1_ID,
      brandId: owned.id,
      updates: { description: 'Winning ordinary save' },
      postgrestClient: client(),
    });
    const stateArgs = {
      organizationId: ORG_1_ID,
      brandId: owned.id,
      semrushSubWorkspaceId: saved.semrushSubWorkspaceId,
      postgrestClient: createWriterPostgrestClient({
        env: { AWS_ENV: 'test', POSTGREST_URL: baseUrl, POSTGREST_API_KEY: POSTGREST_WRITER_JWT },
      }),
    };
    const first = await getBrandCompetitorRecoveryState(stateArgs);
    const second = await getBrandCompetitorRecoveryState({
      ...stateArgs, expectedUpdatedAt: first.updatedAt,
    });
    expect(first.updatedAt).to.equal(saved.updatedAt);
    expect(second.updatedAt).to.equal(saved.updatedAt);
    expect(second.competitors.map((entry) => entry.name)).to.deep.equal(['Accepted discovery']);
    expect((await getBrandById(ORG_1_ID, owned.id, client())).updatedAt).to.equal(saved.updatedAt);
    const followUp = await updateBrand({
      organizationId: ORG_1_ID,
      brandId: owned.id,
      updates: { description: 'Winning follow-up', expectedUpdatedAt: saved.updatedAt },
      postgrestClient: client(),
    });
    expect(followUp.description).to.equal('Winning follow-up');
    expect(await getBrandCompetitorRecoveryState({
      ...stateArgs, expectedUpdatedAt: first.updatedAt,
    })).to.equal(null);
  });

  it('rejects a fresh provisioning identity without replacing the existing name winner', async () => {
    await expect(upsertBrand({
      organizationId: ORG_1_ID,
      brand: { name: winner.name, status: 'pending', brandAliases: [] },
      forceBrandId: randomUUID(),
      semrushSubWorkspaceId: 'writer-predicate-loser',
      postgrestClient: client(),
    })).to.be.rejectedWith('already exists');
    const kept = await getBrandById(ORG_1_ID, winner.id, client());
    expect(kept.semrushSubWorkspaceId).to.equal(winner.semrushSubWorkspaceId);
    expect(kept.brandAliases.map((alias) => alias.name)).to.deep.equal(['Winner alias']);
  });

  it('uses INSERT so a replica-hidden name winner cannot have its identity or binding replaced', async () => {
    let hidden = false;
    const lagging = client((url, options) => {
      const query = new URL(url);
      if (!hidden && options.method === 'GET' && query.searchParams.has('name')) {
        hidden = true;
        return Promise.resolve(new Response('[]', {
          status: 200, headers: { 'content-type': 'application/json' },
        }));
      }
      return fetch(url, options);
    });
    await expect(upsertBrand({
      organizationId: ORG_1_ID,
      brand: { name: winner.name, status: 'pending', brandAliases: [] },
      forceBrandId: randomUUID(),
      semrushSubWorkspaceId: 'writer-predicate-loser',
      postgrestClient: lagging,
    })).to.be.rejectedWith('already exists');
    const kept = await getBrandById(ORG_1_ID, winner.id, client());
    expect(kept.id).to.equal(winner.id);
    expect(kept.semrushSubWorkspaceId).to.equal(winner.semrushSubWorkspaceId);
    expect(kept.brandAliases.map((alias) => alias.name)).to.deep.equal(['Winner alias']);
  });

  it('tries the opposite binding on the real writer while retaining CAS on both requests', async () => {
    const before = await getBrandById(ORG_1_ID, winner.id, client());
    const writes = [];
    let stale = true;
    const lagging = client((url, options) => {
      const query = new URL(url);
      if (stale && options.method === 'GET' && query.searchParams.has('id')) {
        stale = false;
        return Promise.resolve(new Response(JSON.stringify([{
          name: before.name,
          site_id: null,
          status: 'pending',
          updated_at: before.updatedAt,
          semrush_sub_workspace_id: null,
        }]), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (options.method === 'PATCH') {
        writes.push(query.searchParams);
      }
      return fetch(url, options);
    });
    const saved = await updateBrand({
      organizationId: ORG_1_ID,
      brandId: winner.id,
      updates: { description: 'Writer-authoritative edit', expectedUpdatedAt: before.updatedAt },
      postgrestClient: lagging,
    });
    expect(writes.map((query) => query.get('semrush_sub_workspace_id')))
      .to.deep.equal(['is.null', 'not.is.null']);
    expect(writes.map((query) => query.get('updated_at')))
      .to.deep.equal([`eq.${before.updatedAt}`, `eq.${before.updatedAt}`]);
    expect(saved.description).to.equal('Writer-authoritative edit');
    expect(saved.region).to.deep.equal([]);
    await expect(updateBrand({
      organizationId: ORG_1_ID,
      brandId: winner.id,
      updates: { description: 'Stale edit', expectedUpdatedAt: before.updatedAt },
      postgrestClient: client(),
    })).to.be.rejectedWith('changed since it was loaded');
    expect((await getBrandById(ORG_1_ID, winner.id, client())).description)
      .to.equal('Writer-authoritative edit');
  });

  it('rejects an ordinary create when the replica hides a bound name winner', async () => {
    const before = await getBrandById(ORG_1_ID, winner.id, client());
    const lagging = client((url, options) => {
      if (options.method === 'GET' && new URL(url).searchParams.has('name')) {
        return Promise.resolve(new Response('[]', {
          status: 200, headers: { 'content-type': 'application/json' },
        }));
      }
      return fetch(url, options);
    });
    await expect(upsertBrand({
      organizationId: ORG_1_ID,
      brand: {
        name: winner.name, status: 'pending', region: ['US'], brandAliases: [],
      },
      postgrestClient: lagging,
    })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_name_conflict' });
    const kept = await getBrandById(ORG_1_ID, winner.id, client());
    expect(kept.updatedAt).to.equal(before.updatedAt);
    expect(kept.brandAliases).to.deep.equal(before.brandAliases);
    expect(kept.semrushSubWorkspaceId).to.equal(before.semrushSubWorkspaceId);
  });

  it('preserves a bound by-name winner through the writer RPC despite an unbound replica snapshot', async () => {
    const before = await getBrandById(ORG_1_ID, winner.id, client());
    const writes = [];
    const lagging = client((url, options) => {
      const query = new URL(url);
      if (options.method === 'GET' && query.searchParams.has('name')) {
        return Promise.resolve(new Response(JSON.stringify([{
          id: winner.id,
          site_id: null,
          status: 'pending',
          semrush_sub_workspace_id: null,
          updated_at: before.updatedAt,
        }]), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (options.method === 'POST' && query.pathname.endsWith('/rpc/wrpc_write_brand_primary_binding')) {
        writes.push(JSON.parse(options.body));
      }
      return fetch(url, options);
    });
    const saved = await upsertBrand({
      organizationId: ORG_1_ID,
      brand: {
        name: winner.name,
        status: 'pending',
        region: ['US'],
        brandAliases: [{ name: 'US-tagged writer alias', regions: ['US'] }],
      },
      postgrestClient: lagging,
    });
    expect(writes).to.have.lengthOf(1);
    expect(writes[0]).to.include({
      p_organization_id: ORG_1_ID,
      p_brand_id: winner.id,
      p_expected_updated_at: before.updatedAt,
      p_operation: 'update',
    });
    expect(saved.region).to.deep.equal(['US']);
    expect(saved.brandAliases).to.deep.equal([{ name: 'US-tagged writer alias', regions: ['US'] }]);
    expect(saved.semrushSubWorkspaceId).to.equal(winner.semrushSubWorkspaceId);
    const kept = await getBrandById(ORG_1_ID, winner.id, client());
    expect(kept.updatedAt).to.equal(saved.updatedAt);
    expect(kept.region).to.deep.equal(['US']);
    expect(kept.brandAliases).to.deep.equal(saved.brandAliases);
  });

  for (const [table, getter] of [
    ['brand_aliases', getBrandAliases], ['competitors', getBrandCompetitors],
  ]) {
    it(`preserves ${table} regions when activation occurs during its read`, async () => {
      const brand = await upsertBrand({
        organizationId: ORG_1_ID,
        forceBrandId: randomUUID(),
        brand: {
          name: `Snapshot ${table}`,
          status: 'pending',
          region: ['US'],
          brandAliases: [{ name: 'Snapshot alias', regions: ['US'] }],
          competitors: [{
            name: 'Snapshot rival', url: 'https://rival.example', regions: ['US'],
          }],
        },
        postgrestClient: client(),
      });
      expect((await getter(brand.id, client()))[0].regions).to.deep.equal(['US']);
      const reads = [];
      let activated = false;
      const activating = client(async (url, options) => {
        if (options.method === 'GET') {
          reads.push(new URL(url).pathname.split('/').pop());
          if (!activated && reads.at(-1) === table) {
            await persistSemrushBrandBinding({
              getId: () => brand.id,
              setSemrushSubWorkspaceId: () => {},
            }, `snapshot-${table}`, client(), { organizationId: ORG_1_ID });
            activated = true;
          }
        }
        return fetch(url, options);
      });
      expect((await getter(brand.id, activating))[0].regions).to.deep.equal(['US']);
      expect(reads).to.deep.equal([table]);
      const saved = await getBrandById(ORG_1_ID, brand.id, client());
      expect(saved.semrushSubWorkspaceId).to.equal(`snapshot-${table}`);
      expect(saved.region).to.deep.equal(['US']);
    });
  }
});

// Needs Docker Postgres + the data-service image >= v5.161.0 (carries the
// semrush_provisioning_* columns): real-database pins for the attempt-id CAS fences. The unit
// suite (test/support/brands-storage-provisioning.test.js) evaluates the same predicates against
// an in-memory fake; these confirm the PostgREST/Postgres semantics (.or(), .is(null), CHECKs).
describe('Brand provisioning CAS fences', () => {
  const baseUrl = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;
  const PostgrestClient = createDataAccess({ postgrestUrl: baseUrl })
    .services.postgrestClient.constructor;
  const client = () => new PostgrestClient(baseUrl, {
    headers: { authorization: `Bearer ${POSTGREST_WRITER_JWT}` },
    fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(10000) }),
  });
  let brandId;

  beforeEach(async () => {
    await resetPostgres();
    const brand = await upsertBrand({
      organizationId: ORG_1_ID,
      brand: { name: `Provisioning CAS ${randomUUID()}`, status: 'pending' },
      postgrestClient: client(),
    });
    brandId = brand.id;
  });

  it('start -> rotate -> stale writes fail -> promote with the new attempt id', async () => {
    const a1 = randomUUID();
    const a2 = randomUUID();
    await startProvisioningAttempt({
      organizationId: ORG_1_ID, brandId, attemptId: a1, postgrestClient: client(),
    });
    const second = await startProvisioningAttempt({
      organizationId: ORG_1_ID, brandId, attemptId: randomUUID(), postgrestClient: client(),
    }).catch((e) => e);
    expect(second.code).to.equal('semrushProvisioningInProgress');
    expect(await persistProvisioningCandidate({
      organizationId: ORG_1_ID, brandId, attemptId: a1, candidateWorkspaceId: 'c1', postgrestClient: client(),
    })).to.equal(true);
    expect(await rotateProvisioningAttemptForReplacement({
      organizationId: ORG_1_ID,
      brandId,
      oldAttemptId: a1,
      newAttemptId: a2,
      replacementConsumed: false,
      postgrestClient: client(),
    })).to.equal(true);
    expect(await updateProvisioningJobId({
      organizationId: ORG_1_ID,
      brandId,
      attemptId: a1,
      jobId: randomUUID(),
      postgrestClient: client(),
    })).to.equal(false);
    const state = await getBrandProvisioningState(brandId, client());
    expect(state).to.include({ provisioningAttemptId: a2, provisioningStatus: 'pending' });
    expect(state.provisioningCandidateWorkspaceId).to.equal(null);
  });

  it('cancel stops a later promotion and keeps the brand pending', async () => {
    const a1 = randomUUID();
    await startProvisioningAttempt({
      organizationId: ORG_1_ID, brandId, attemptId: a1, postgrestClient: client(),
    });
    expect(await cancelProvisioningAttempt({
      organizationId: ORG_1_ID, brandId, postgrestClient: client(),
    })).to.equal(true);
    expect(await promoteProvisioningFailed({
      organizationId: ORG_1_ID, brandId, attemptId: a1, error: 'late', postgrestClient: client(),
    })).to.equal(false);
  });

  // GAP 2 / AC8: begin leaves the previous attempt's candidate in place and hop 0 drains it. The
  // in-memory fake only ANDs predicates, so only real PostgREST/Postgres can confirm that the
  // `.or(is.null, eq.W)` persist and the value-scoped drain keep the double-delivery mutex.
  describe('candidate mutex across begin / drain / persist', () => {
    const ids = () => ({ organizationId: ORG_1_ID, brandId });
    const candidateOf = async () => (
      await getBrandProvisioningState(brandId, client())
    ).provisioningCandidateWorkspaceId;
    const persist = (attemptId, candidateWorkspaceId) => persistProvisioningCandidate({
      ...ids(), attemptId, candidateWorkspaceId, postgrestClient: client(),
    });
    const drain = (attemptId, staleCandidateWorkspaceId) => clearAbandonedProvisioningCandidate({
      ...ids(), attemptId, staleCandidateWorkspaceId, postgrestClient: client(),
    });

    it('begin keeps the stale candidate; persist refuses until it is drained', async () => {
      const a1 = randomUUID();
      const a2 = randomUUID();
      await startProvisioningAttempt({ ...ids(), attemptId: a1, postgrestClient: client() });
      expect(await persist(a1, 'stale')).to.equal(true);
      expect(await promoteProvisioningFailed({
        ...ids(), attemptId: a1, error: 'x', postgrestClient: client(),
      })).to.equal(true);
      await startProvisioningAttempt({ ...ids(), attemptId: a2, postgrestClient: client() });

      expect(await candidateOf()).to.equal('stale');
      expect(await persist(a2, 'fresh')).to.equal(false);
      expect(await drain(a2, 'stale')).to.equal(true);
      expect(await persist(a2, 'fresh')).to.equal(true);
      expect(await candidateOf()).to.equal('fresh');
    });

    it('start reports the stale candidate; a late sibling drain of it never wipes the fresh candidate', async () => {
      const a1 = randomUUID();
      const a2 = randomUUID();
      await startProvisioningAttempt({ ...ids(), attemptId: a1, postgrestClient: client() });
      await persist(a1, 'stale');
      await promoteProvisioningFailed({
        ...ids(), attemptId: a1, error: 'x', postgrestClient: client(),
      });
      const { staleCandidateWorkspaceId } = await startProvisioningAttempt({
        ...ids(), attemptId: a2, postgrestClient: client(),
      });
      expect(staleCandidateWorkspaceId).to.equal('stale');
      expect(await drain(a2, staleCandidateWorkspaceId)).to.equal(true);
      expect(await persist(a2, 'sibling')).to.equal(true);
      expect(await drain(a2, staleCandidateWorkspaceId)).to.equal(false);
      expect(await candidateOf()).to.equal('sibling');
    });

    it('a drain scoped to a different value, or a superseded attempt, wipes nothing', async () => {
      const a1 = randomUUID();
      await startProvisioningAttempt({ ...ids(), attemptId: a1, postgrestClient: client() });
      expect(await persist(a1, 'sibling')).to.equal(true);
      expect(await drain(a1, 'stale')).to.equal(false);
      expect(await drain(randomUUID(), 'sibling')).to.equal(false);
      expect(await candidateOf()).to.equal('sibling');
    });

    it('two concurrent drains of the same stale id: exactly one clears it', async () => {
      const a1 = randomUUID();
      await startProvisioningAttempt({ ...ids(), attemptId: a1, postgrestClient: client() });
      await persist(a1, 'stale');
      const results = await Promise.all(Array.from({ length: 6 }, () => drain(a1, 'stale')));
      expect(results.filter(Boolean)).to.have.length(1);
      expect(await candidateOf()).to.equal(null);
    });

    it('same attempt, NULL candidate, different ids raced: exactly one wins and it sticks', async () => {
      const a1 = randomUUID();
      await startProvisioningAttempt({ ...ids(), attemptId: a1, postgrestClient: client() });
      const contenders = ['ws-a', 'ws-b', 'ws-c', 'ws-d'];
      const results = await Promise.all(contenders.map((w) => persist(a1, w)));
      expect(results.filter(Boolean)).to.have.length(1);
      expect(await candidateOf()).to.equal(contenders[results.indexOf(true)]);
    });

    it('a redelivered hop re-persisting its OWN id is idempotent, a rival id is refused', async () => {
      const a1 = randomUUID();
      await startProvisioningAttempt({ ...ids(), attemptId: a1, postgrestClient: client() });
      expect(await persist(a1, 'mine')).to.equal(true);
      expect(await persist(a1, 'mine')).to.equal(true);
      expect(await persist(a1, 'rival')).to.equal(false);
      expect(await candidateOf()).to.equal('mine');
    });
  });
});
