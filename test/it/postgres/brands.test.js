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
import { expect } from 'chai';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { ctx } from './harness.js';
import {
  resetPostgres,
  seedBrandCandidateLifecycleFixture,
  seedBrandContextFixture,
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
} from '../../../src/support/brands-storage.js';
import { createWriterPostgrestClient } from '../../../src/support/data-access.js';

brandsTests(() => ctx.httpClient, resetPostgres, {
  reviewCandidates: seedBrandReviewCandidatesFixture,
  candidateLifecycle: seedBrandCandidateLifecycleFixture,
  brandContext: seedBrandContextFixture,
  boundConfiguration: seedBrandBoundConfigurationFixture,
  withCompetitorWriteBlocked,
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
        env: { POSTGREST_URL: baseUrl, POSTGREST_API_KEY: POSTGREST_WRITER_JWT },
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
    })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
    const kept = await getBrandById(ORG_1_ID, winner.id, client());
    expect(kept.updatedAt).to.equal(before.updatedAt);
    expect(kept.brandAliases).to.deep.equal(before.brandAliases);
    expect(kept.semrushSubWorkspaceId).to.equal(before.semrushSubWorkspaceId);
  });

  it('preserves by-name upsert scopes despite an unbound replica snapshot', async () => {
    const writes = [];
    const lagging = client((url, options) => {
      const query = new URL(url);
      if (options.method === 'GET' && query.searchParams.has('name')) {
        return Promise.resolve(new Response(JSON.stringify([{
          id: winner.id, site_id: null, status: 'pending', semrush_sub_workspace_id: null,
        }]), { status: 200, headers: { 'content-type': 'application/json' } }));
      }
      if (options.method === 'PATCH' && query.pathname.endsWith('/brands')) {
        writes.push(query.searchParams.get('semrush_sub_workspace_id'));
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
    expect(writes).to.deep.equal(['is.null', 'not.is.null']);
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
            }, `snapshot-${table}`, client());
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
