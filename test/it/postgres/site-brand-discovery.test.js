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

import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { expect } from 'chai';
import sinon from 'sinon';
import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import { createBrandManagerToken, createS2SConsumerToken } from '../shared/auth.js';
import { createHttpClient } from '../shared/http-client.js';
import {
  ORG_1_ID, ORG_1_IMS_ORG_ID, BRAND_1_ID, SITE_1_ID, SITE_2_ID, SITE_3_ID,
  MARKET_SITE_1_ID, BRAND_MANAGER_SUBJECT, CONSUMER_2_CLIENT_ID, ORG_2_ID,
} from '../shared/seed-ids.js';

describe('Primary-site brand discovery (LLMO-8295 / LLMO-8308)', () => {
  const siblingId = 'af830800-0000-4000-8000-000000000001';
  const endpoint = `/v2/orgs/${ORG_1_ID}/sites/${SITE_1_ID}`;
  let indexDefinition;
  let fixtureCreated;
  let internalOrgs;
  let ldStub;
  let LaunchDarklyClient;
  const query = (sql) => execFileSync('docker', [
    'exec', 'spacecat-it-db', 'psql', '-U', 'postgres', '-d', 'mysticat',
    '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql,
  ], { encoding: 'utf8', timeout: 10_000 }).trim();

  before(async () => {
    // Resolve the wrapper's copy, which may differ from the API's direct dependency.
    const require = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
    ({ LaunchDarklyClient } = await import(require.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client')));
    const project = execFileSync('docker', [
      'inspect', 'spacecat-it-db', '--format',
      '{{index .Config.Labels "com.docker.compose.project"}}',
    ], { encoding: 'utf8', timeout: 10_000 }).trim();
    expect(project).to.equal(process.env.COMPOSE_PROJECT_NAME || 'spacecat-api-service-it');
    indexDefinition = query("SELECT pg_get_indexdef('public.brands_base_site_unique'::regclass)");
    expect(indexDefinition).to.include('CREATE UNIQUE INDEX brands_base_site_unique');
  });

  beforeEach(async () => {
    fixtureCreated = false;
    internalOrgs = process.env.FACS_EXCEPTION_INTERNAL_ORGS;
    await resetPostgres();
    // Shared ownership is represented only inside the harness's disposable database.
    query(`BEGIN;
      DROP INDEX public.brands_base_site_unique;
      INSERT INTO brands
        (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
         origin, regions, updated_by)
      VALUES
        ('${siblingId}', '${ORG_1_ID}', 'Discovery Sibling', '${SITE_1_ID}', 'active',
         'af830800-0000-4000-8000-000000000002', 'human', ARRAY['us'], 'it');
      INSERT INTO feature_flags (organization_id, product, flag_name, flag_value, updated_by)
        VALUES ('${ORG_1_ID}', 'LLMO', 'brandalf', true, 'it') ON CONFLICT DO NOTHING;
      COMMIT;`);
    fixtureCreated = true;
  });

  afterEach(() => {
    process.env.FACS_EXCEPTION_INTERNAL_ORGS = internalOrgs;
    ldStub?.restore();
    ldStub = undefined;
    if (fixtureCreated) {
      query(`BEGIN; DELETE FROM brands WHERE id = '${siblingId}'; ${indexDefinition}; COMMIT;`);
      fixtureCreated = false;
    }
  });

  after(() => resetPostgres());

  function enableRestrictedVisibility() {
    process.env.FACS_EXCEPTION_INTERNAL_ORGS = '';
    // Stub only the external flag service; authorization and grant reads stay real.
    ldStub = sinon.stub(LaunchDarklyClient, 'createFrom').returns({
      init: async () => {},
      isFlagEnabledForIMSOrg: async () => true,
    });
    query(`INSERT INTO facs_access_mappings
      (subject_type, subject_id, resource_type, resource_id, ims_org_id,
       product, granted_capabilities, created_by)
      VALUES ('user', '${BRAND_MANAGER_SUBJECT}', 'brand', '${BRAND_1_ID}',
        '${ORG_1_IMS_ORG_ID}', 'LLMO', ARRAY['llmo/can_view'], 'it');`);
  }

  for (const reversed of [false, true]) {
    it(`discovers both UUIDs and rejects singular ambiguity with reversed order=${reversed}`, async () => {
      query(`UPDATE brands SET name = CASE WHEN id = '${BRAND_1_ID}'
        THEN '${reversed ? 'Z Primary' : 'A Primary'}'
        ELSE '${reversed ? 'A Sibling' : 'Z Sibling'}' END,
        created_at = CASE WHEN id = '${BRAND_1_ID}'
        THEN '${reversed ? '2026-02-01' : '2026-01-01'}'::timestamptz
        ELSE '${reversed ? '2026-01-01' : '2026-02-01'}'::timestamptz END
        WHERE id IN ('${BRAND_1_ID}', '${siblingId}');`);
      const plural = await ctx.httpClient.admin.get(`${endpoint}/brands`);
      expect(plural.status).to.equal(200);
      expect(plural.body.brands.map((brand) => brand.id)).to.have.members([BRAND_1_ID, siblingId]);
      expect(plural.body.brands.every((brand) => brand.baseSiteId === SITE_1_ID)).to.equal(true);
      const singular = await ctx.httpClient.admin.get(`${endpoint}/brand`);
      expect(singular.status).to.equal(409);
      expect(singular.body.code).to.equal('brand_site_ambiguous');
      expect(JSON.stringify(singular.body)).to.not.include(BRAND_1_ID).and.not.include(siblingId);
    });
  }

  for (const status of ['pending', 'deleted']) {
    it(`excludes a ${status} primary owner and preserves unique identity`, async () => {
      query(`UPDATE brands SET status = '${status}' WHERE id = '${siblingId}'`);
      const plural = await ctx.httpClient.admin.get(`${endpoint}/brands`);
      expect(plural.status).to.equal(200);
      expect(plural.body.brands.map((brand) => brand.id)).to.deep.equal([BRAND_1_ID]);
      const singular = await ctx.httpClient.admin.get(`${endpoint}/brand`);
      expect(singular.status).to.equal(200);
      expect(singular.body.id).to.equal(BRAND_1_ID);
    });
  }

  it('preserves shared-site URL immutability ahead of singular discovery ambiguity', async () => {
    const path = `/sites/${SITE_1_ID}`;
    const before = await ctx.httpClient.admin.get(path);
    expect(before.status).to.equal(200);
    const response = await ctx.httpClient.admin.patch(path, {
      baseURL: 'https://discovery-ambiguous-update.example.com',
    });
    const message = 'Updating the URL of a shared primary site is not allowed';
    expect(response.status).to.equal(409);
    expect(response.body).to.deep.equal({ message, code: 'shared_site_url_immutable' });
    expect(response.headers.get('x-error')).to.equal(null);
    const after = await ctx.httpClient.admin.get(path);
    expect(after.status).to.equal(200);
    expect(after.body.baseURL).to.equal(before.body.baseURL);
  });

  it('distinguishes a valid empty site from missing singular identity', async () => {
    query(`UPDATE brands SET status = 'pending' WHERE id IN ('${BRAND_1_ID}', '${siblingId}')`);
    const plural = await ctx.httpClient.admin.get(`${endpoint}/brands`);
    expect(plural.status).to.equal(200);
    expect(plural.body).to.deep.equal({ brands: [] });
    expect((await ctx.httpClient.admin.get(`${endpoint}/brand`)).status).to.equal(404);
  });

  it('does not infer primary ownership from citation or market-mirror links', async () => {
    query(`UPDATE brands SET site_id = '${SITE_2_ID}' WHERE id = '${siblingId}';
      INSERT INTO brand_sites (organization_id, brand_id, site_id, paths, updated_by)
      VALUES ('${ORG_1_ID}', '${siblingId}', '${SITE_1_ID}', '{}', 'it');`);
    const plural = await ctx.httpClient.admin.get(`${endpoint}/brands`);
    expect(plural.status).to.equal(200);
    expect(plural.body.brands.map((brand) => brand.id)).to.deep.equal([BRAND_1_ID]);
    const mirror = await ctx.httpClient.admin.get(
      `/v2/orgs/${ORG_1_ID}/sites/${MARKET_SITE_1_ID}/brands`,
    );
    expect(mirror.status).to.equal(200);
    expect(mirror.body).to.deep.equal({ brands: [] });
  });

  it('rejects a site belonging to another organization', async () => {
    const response = await ctx.httpClient.admin.get(
      `/v2/orgs/${ORG_1_ID}/sites/${SITE_3_ID}/brands`,
    );
    expect(response.status).to.equal(403);
    expect(response.body).to.not.have.property('brands');
  });

  it('rejects invalid and missing site identities instead of returning empty discovery', async () => {
    expect((await ctx.httpClient.admin.get(`/v2/orgs/${ORG_1_ID}/sites/invalid/brands`)).status)
      .to.equal(400);
    const missing = await ctx.httpClient.admin.get(
      `/v2/orgs/${ORG_1_ID}/sites/af830800-0000-4000-8000-000000000099/brands`,
    );
    expect(missing.status).to.equal(404);
  });

  it('filters plural visibility without converting singular ambiguity into a winner', async () => {
    enableRestrictedVisibility();
    const plural = await ctx.httpClient.brandManager.get(`${endpoint}/brands`);
    expect(plural.status).to.equal(200);
    expect(ldStub.called).to.equal(true);
    expect(plural.body.brands.map((brand) => brand.id)).to.deep.equal([BRAND_1_ID]);
    const singular = await ctx.httpClient.brandManager.get(`${endpoint}/brand`);
    expect(singular.status).to.equal(409);
    expect(singular.body.code).to.equal('brand_site_ambiguous');
  });

  it('does not lose an older relevant user grant behind more than 500 unrelated grants', async () => {
    enableRestrictedVisibility();
    query(`INSERT INTO facs_access_mappings
      (subject_type, subject_id, resource_type, resource_id, ims_org_id,
       product, granted_capabilities, created_by)
      SELECT 'user', '${BRAND_MANAGER_SUBJECT}', 'brand', gen_random_uuid()::text,
        '${ORG_1_IMS_ORG_ID}', 'LLMO', ARRAY['llmo/can_view'], 'it'
      FROM generate_series(1, 501);`);
    const response = await ctx.httpClient.brandManager.get(`${endpoint}/brands`);
    expect(response.status).to.equal(200);
    expect(response.body.brands.map((brand) => brand.id)).to.deep.equal([BRAND_1_ID]);
  });

  it('includes organization-scoped visibility grants', async () => {
    enableRestrictedVisibility();
    query(`INSERT INTO facs_access_mappings
      (subject_type, subject_id, resource_type, resource_id, ims_org_id,
       product, granted_capabilities, created_by)
      VALUES ('org', '${ORG_1_IMS_ORG_ID}', 'brand', '${siblingId}',
        '${ORG_1_IMS_ORG_ID}', 'LLMO', ARRAY['llmo/can_view'], 'it');`);
    const response = await ctx.httpClient.brandManager.get(`${endpoint}/brands`);
    expect(response.status).to.equal(200);
    expect(response.body.brands.map((brand) => brand.id)).to.have.members([BRAND_1_ID, siblingId]);
  });

  it('includes group-scoped visibility grants from the authenticated session', async () => {
    enableRestrictedVisibility();
    query(`INSERT INTO facs_access_mappings
      (subject_type, subject_id, resource_type, resource_id, ims_org_id,
       product, granted_capabilities, created_by)
      VALUES ('group', '123', 'brand', '${siblingId}',
        '${ORG_1_IMS_ORG_ID}', 'LLMO', ARRAY['llmo/can_view'], 'it');`);
    const token = await createBrandManagerToken({ subjectGroupIds: ['123'] });
    const http = createHttpClient(ctx.baseUrl, { ...ctx.tokens, brandManager: token });
    const response = await http.brandManager.get(`${endpoint}/brands`);
    expect(response.status).to.equal(200);
    expect(response.body.brands.map((brand) => brand.id)).to.have.members([BRAND_1_ID, siblingId]);
  });

  it('fails explicitly when the authenticated group set exceeds the supported limit', async () => {
    enableRestrictedVisibility();
    const token = await createBrandManagerToken({
      subjectGroupIds: Array.from({ length: 101 }, (_, i) => String(i + 1)),
    });
    const http = createHttpClient(ctx.baseUrl, { ...ctx.tokens, brandManager: token });
    const response = await http.brandManager.get(`${endpoint}/brands`);
    expect(response.status).to.equal(500);
    expect(response.body).to.deep.equal({
      message: 'Incomplete FACS group discovery: subject group limit exceeded',
      code: 'brand_discovery_group_limit_exceeded',
    });
    expect(response.headers.get('x-error')).to.equal(response.body.message);
    query(`UPDATE brands SET status = 'pending' WHERE id = '${siblingId}'`);
    const singular = await http.brandManager.get(`${endpoint}/brand`);
    expect(singular.status).to.equal(500);
    expect(singular.body).to.deep.equal(response.body);
    const orgList = await http.brandManager.get(`/v2/orgs/${ORG_1_ID}/brands`);
    expect(orgList.status).to.equal(200);
    expect(orgList.body.brands.map((brand) => brand.id)).to.include(BRAND_1_ID);
  });

  for (const suffix of ['brands', 'brand']) {
    it(`sanitizes the Serenity flag failure on /${suffix}`, async () => {
      query(`UPDATE brands SET status = 'pending' WHERE id = '${siblingId}'`);
      query('ALTER TABLE public.feature_flags RENAME TO discovery_private_flag_marker');
      try {
        // On /brand, failed onboarding flag reads fall back to the harness's
        // default v2 mode; the later Serenity read produces this 500. A v1
        // harness default would instead stop at the mode gate with 404.
        const response = await ctx.httpClient.admin.get(`${endpoint}/${suffix}`);
        expect(response.status).to.equal(500);
        expect(JSON.stringify(response.body)).to.not.include('feature_flags')
          .and.not.include('discovery_private_flag_marker');
        expect(response.headers.get('x-error')).to.not.include('feature_flags')
          .and.not.include('discovery_private_flag_marker');
        expect(response.body).to.deep.equal({ message: 'Failed to resolve brand for site' });
        expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
      } finally {
        query('ALTER TABLE public.discovery_private_flag_marker RENAME TO feature_flags');
      }
    });
  }

  it('does not return success-shaped discovery when the grant database lookup fails', async () => {
    enableRestrictedVisibility();
    query('ALTER TABLE public.facs_access_mappings RENAME TO discovery_unavailable_grants');
    try {
      const response = await ctx.httpClient.brandManager.get(`${endpoint}/brands`);
      expect(response.status).to.equal(500);
      expect(response.body).to.deep.equal({ message: 'Failed to resolve brand for site' });
      expect(JSON.stringify(response.body)).to.not.include('facs_access_mappings');
      expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
    } finally {
      query('ALTER TABLE public.discovery_unavailable_grants RENAME TO facs_access_mappings');
    }
  });

  it('preserves deferred restricted-user tenant and site-ownership checks', async () => {
    enableRestrictedVisibility();
    expect((await ctx.httpClient.brandManager.get(
      `/v2/orgs/${ORG_2_ID}/sites/${SITE_3_ID}/brands`,
    )).status).to.equal(403);
    expect((await ctx.httpClient.brandManager.get(
      `/v2/orgs/${ORG_1_ID}/sites/${SITE_3_ID}/brands`,
    )).status).to.equal(403);
  });

  it('returns 404 for a unique owner outside the restricted grant', async () => {
    enableRestrictedVisibility();
    query(`UPDATE brands SET status = 'pending' WHERE id = '${BRAND_1_ID}'`);
    const plural = await ctx.httpClient.brandManager.get(`${endpoint}/brands`);
    expect(plural.status).to.equal(200);
    expect(plural.body).to.deep.equal({ brands: [] });
    expect((await ctx.httpClient.brandManager.get(`${endpoint}/brand`)).status).to.equal(404);
  });

  it('allows an organization member to discover an empty site without a site-level brand grant', async () => {
    enableRestrictedVisibility();
    query(`UPDATE brands SET status = 'pending' WHERE id IN ('${BRAND_1_ID}', '${siblingId}')`);
    const plural = await ctx.httpClient.brandManager.get(`${endpoint}/brands`);
    expect(plural.status).to.equal(200);
    expect(plural.body).to.deep.equal({ brands: [] });
  });

  it('wires organization-read discovery for an authorized S2S consumer', async () => {
    const token = await createS2SConsumerToken({
      clientId: CONSUMER_2_CLIENT_ID,
      imsOrgId: ORG_1_IMS_ORG_ID,
      tenantImsOrgId: ORG_1_IMS_ORG_ID,
    });
    const http = createHttpClient(ctx.baseUrl, { ...ctx.tokens, s2sConsumerReadAll: token });
    const plural = await http.s2sConsumerReadAll.get(`${endpoint}/brands`);
    expect(plural.status).to.equal(200);
    expect(plural.body.brands.map((brand) => brand.id)).to.have.members([BRAND_1_ID, siblingId]);
    const singular = await http.s2sConsumerReadAll.get(`${endpoint}/brand`);
    expect(singular.status).to.equal(409);
    expect(singular.body.code).to.equal('brand_site_ambiguous');
    expect((await http.s2sConsumerReadAll.get(
      `/v2/orgs/${ORG_2_ID}/sites/${SITE_3_ID}/brands`,
    )).status).to.equal(403);
  });

  it('requires tenant access even when an S2S consumer holds organization-read', async () => {
    expect((await ctx.httpClient.s2sConsumerReadAll.get(`${endpoint}/brands`)).status).to.equal(403);
  });

  it('rejects an S2S consumer without organization-read capability', async () => {
    expect((await ctx.httpClient.s2sConsumerReadOnly.get(`${endpoint}/brands`)).status).to.equal(403);
  });
});
