/*
 * Copyright 2025 Adobe. All rights reserved.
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
import { expect } from 'chai';
import sinon from 'sinon';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { stubProvisioningEnqueue, SEMRUSH_AUDIENCE_HEADERS as SEMRUSH_AUDIENCE } from '../shared/helpers/provisioning-enqueue-stub.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';

import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import { POSTGRES_CONTAINER, resetSemrushMocks } from './setup.js';
import { clearSerenityFlagCache } from '../../../src/support/serenity/serenity-active.js';
import { admitPrimarySiteBinding, writePrimarySiteBinding } from '../../../src/support/primary-site-admission.js';
import siteTests from '../shared/tests/sites.js';
import {
  ORG_1_ID, ORG_2_ID, SITE_1_ID, SITE_1_BASE_URL, SITE_2_ID, SITE_2_BASE_URL, BRAND_1_ID,
} from '../shared/seed-ids.js';

siteTests(() => ctx.httpClient, resetPostgres);

const query = (sql) => execFileSync('docker', [
  'exec', POSTGRES_CONTAINER, 'psql', '-U', 'postgres', '-d', 'mysticat',
  '-v', 'ON_ERROR_STOP=1', '-At', '-c', sql,
], { encoding: 'utf8', timeout: 10_000 }).trim();

function assertOwnedDatabase() {
  const project = execFileSync('docker', [
    'inspect', POSTGRES_CONTAINER, '--format',
    '{{index .Config.Labels "com.docker.compose.project"}}',
  ], { encoding: 'utf8', timeout: 10_000 }).trim();
  expect(project).to.equal(process.env.COMPOSE_PROJECT_NAME || 'spacecat-api-service-it');
}

async function vendorState() {
  return Promise.all([
    `https://localhost:${process.env.IT_PE_MOCK_PORT || '8443'}/enterprise/projects/api/__dump`,
    `https://localhost:${process.env.IT_UM_MOCK_PORT || '8444'}/enterprise/users/api/__dump`,
  ].map(async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    expect(response.status).to.equal(200);
    return response.json();
  }));
}

describe('Shared primary-site URL safety (LLMO-8295)', () => {
  const siblingId = 'af829500-0000-4000-8000-000000000001';
  let fixtureCreated;

  before(() => {
    assertOwnedDatabase();
  });

  beforeEach(async () => {
    fixtureCreated = false;
    await resetPostgres();
    clearSerenityFlagCache();
    query(`BEGIN;
      INSERT INTO brands
        (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
         origin, regions, updated_by)
      VALUES
        ('${siblingId}', '${ORG_1_ID}', 'AAA Shared Sibling', '${SITE_1_ID}', 'pending',
         'af829500-0000-4000-8000-000000000002', 'human', ARRAY['us'], 'it');
      COMMIT;`);
    fixtureCreated = true;
  });

  afterEach(() => {
    try {
      if (fixtureCreated) {
        query(`DELETE FROM brands WHERE id = '${siblingId}'`);
        fixtureCreated = false;
      }
    } finally {
      clearSerenityFlagCache();
    }
  });

  ['pending', 'active'].forEach((status) => {
    it(`rejects URL changes with a ${status} primary sibling without persisting them`, async () => {
      if (status === 'active') {
        query(`UPDATE brands SET status = 'active' WHERE id = '${siblingId}'`);
      }
      const response = await ctx.httpClient.admin.patch(`/sites/${SITE_1_ID}`, {
        baseURL: 'https://shared-site-rename.example.com',
      });
      expect(response.status).to.equal(409);
      expect(response.body.code).to.equal('shared_site_url_immutable');
      const after = await ctx.httpClient.admin.get(`/sites/${SITE_1_ID}`);
      expect(after.body.baseURL).to.equal(SITE_1_BASE_URL);
    });
  });

  it('rejects status-route promotion on an occupied site while sharing is disabled', async () => {
    const statusPath = `/v2/orgs/${ORG_1_ID}/brands/${siblingId}/status`;
    query(`UPDATE feature_flags SET flag_value = true
      WHERE organization_id = '${ORG_1_ID}' AND flag_name = 'serenity'`);
    clearSerenityFlagCache();
    const serenityResponse = await ctx.httpClient.admin.patch(statusPath, { status: 'active' });
    expect(serenityResponse.status).to.equal(409);
    expect(serenityResponse.body.error).to.equal('serenityActivationRequired');

    query(`UPDATE feature_flags SET flag_value = false
      WHERE organization_id = '${ORG_1_ID}' AND flag_name = 'serenity'`);
    clearSerenityFlagCache();
    const response = await ctx.httpClient.admin.patch(statusPath, { status: 'active' });
    expect(response.status).to.equal(409);
    expect(response.body.code).to.equal('shared_sites_not_enabled');
    expect(query(`SELECT status FROM brands WHERE id = '${siblingId}'`)).to.equal('pending');
  });

  it('preserves an unchanged shared upsert after disabling sharing', async () => {
    const http = ctx.httpClient.admin;
    const gate = `/organizations/${ORG_1_ID}/feature-flags/llmo/shared_primary_sites`;
    const enabled = await http.put(gate, { value: true });
    expect(enabled.status).to.be.oneOf([200, 201]);
    const disabled = await http.delete(gate);
    expect(disabled.status).to.equal(200);
    expect(query(`SELECT flag_value FROM feature_flags
      WHERE organization_id = '${ORG_1_ID}' AND flag_name = 'shared_primary_sites'
      AND brand_id IS NULL`)).to.equal('f');
    const before = query(`SELECT site_id, status, semrush_sub_workspace_id
      FROM brands WHERE id = '${siblingId}'`);

    const response = await http.post(`/v2/orgs/${ORG_1_ID}/brands`, {
      name: 'AAA Shared Sibling', status: 'pending', baseSiteId: SITE_1_ID,
    });
    expect(response.status).to.equal(201);
    expect(response.body.id).to.equal(siblingId);
    expect(response.body.baseSiteId).to.equal(SITE_1_ID);
    expect(response.body.status).to.equal('pending');
    expect(query(`SELECT site_id, status, semrush_sub_workspace_id
      FROM brands WHERE id = '${siblingId}'`)).to.equal(before);

    const newBinding = await http.post(`/v2/orgs/${ORG_1_ID}/brands`, {
      name: 'Rejected After Backout', status: 'pending', baseSiteId: SITE_1_ID,
    });
    expect(newBinding.status).to.equal(409);
    expect(newBinding.body.code).to.equal('shared_sites_not_enabled');
    expect(query("SELECT count(*) FROM brands WHERE name = 'Rejected After Backout'")).to.equal('0');
  });

  it('allows other fields to change while the primary site is shared', async () => {
    const response = await ctx.httpClient.admin.patch(`/sites/${SITE_1_ID}`, {
      name: 'Shared Site Metadata Edit',
    });
    expect(response.status).to.equal(200);
    expect(response.body.name).to.equal('Shared Site Metadata Edit');
    expect(response.body.baseURL).to.equal(SITE_1_BASE_URL);
  });

  it('allows a normalized no-op URL alongside another field update', async () => {
    const response = await ctx.httpClient.admin.patch(`/sites/${SITE_1_ID}`, {
      baseURL: 'https://SITE1.EXAMPLE.COM/',
      name: 'Shared Site No-op URL',
    });
    expect(response.status).to.equal(200);
    expect(response.body.baseURL).to.equal(SITE_1_BASE_URL);
  });

  [true, false].forEach((withMarket) => {
    it(`preserves an active shared re-POST after backout without ${withMarket ? 'market' : 'bare'} provisioning`, async () => {
      const http = ctx.httpClient.admin;
      query(`UPDATE brands SET status = 'active' WHERE id = '${siblingId}'`);
      const serenity = await http.put(`/organizations/${ORG_1_ID}/feature-flags/llmo/serenity`, { value: true });
      expect(serenity.status).to.be.oneOf([200, 201]);
      const gate = `/organizations/${ORG_1_ID}/feature-flags/llmo/shared_primary_sites`;
      expect((await http.put(gate, { value: true })).status).to.be.oneOf([200, 201]);
      expect((await http.delete(gate)).status).to.equal(200);
      clearSerenityFlagCache();
      const bindingSql = `SELECT id, site_id, status, semrush_sub_workspace_id
        FROM brands WHERE id = '${BRAND_1_ID}'`;
      const beforeBinding = query(bindingSql);
      const beforeVendors = await vendorState();
      const response = await http.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Test Brand',
        status: 'active',
        baseSiteId: SITE_1_ID,
        ...(withMarket ? {
          urls: [{ value: SITE_1_BASE_URL }],
          semrushMarket: { market: 'us', languageCode: 'en' },
        } : {}),
      });
      expect(response.status).to.equal(201);
      expect(response.body).to.include({ id: BRAND_1_ID, baseSiteId: SITE_1_ID, status: 'active' });
      expect(query(bindingSql)).to.equal(beforeBinding);
      expect(await vendorState()).to.deep.equal(beforeVendors);
      clearSerenityFlagCache();
    });
  });

  it('allows URL changes after the only sibling is deleted', async () => {
    query(`UPDATE brands SET status = 'deleted' WHERE id = '${siblingId}'`);
    const response = await ctx.httpClient.admin.patch(`/sites/${SITE_1_ID}`, {
      baseURL: 'https://single-site-rename.example.com',
    });
    expect(response.status).to.equal(200);
    expect(response.body.baseURL).to.equal('https://single-site-rename.example.com');
  });
});

describe('Qualified primary-site admission (LLMO-8301)', () => {
  let candidateId;

  before(() => assertOwnedDatabase());

  beforeEach(async () => {
    await resetPostgres();
    const enabled = await ctx.httpClient.admin.put(
      `/organizations/${ORG_1_ID}/feature-flags/llmo/shared_primary_sites`,
      { value: true },
    );
    expect(enabled.status).to.be.oneOf([200, 201]);
    const created = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
      name: 'Qualified Shared Candidate', status: 'pending',
    });
    expect(created.status, JSON.stringify(created.body)).to.equal(201);
    candidateId = created.body.id;
    query(`UPDATE brands SET semrush_sub_workspace_id = 'qualified-candidate-workspace'
      WHERE id = '${candidateId}'`);
    const owners = [BRAND_1_ID, candidateId];
    const evidence = Object.fromEntries(owners.map((owner) => [
      owner,
      Object.fromEntries(['weekly', 'daily', 'manual', 'queued', 'retry'].map((slot) => [
        slot, { disposition: 'disabled', evidence: `it/${owner}/${slot}` },
      ])),
    ]));
    query(`INSERT INTO brand_primary_binding_qualifications
      (environment, organization_id, site_id, revision, owner_brand_ids,
       classic_workload_evidence, approvals)
      VALUES ('test', '${ORG_1_ID}', '${SITE_1_ID}', 'it-qualified-r1',
        ARRAY['${BRAND_1_ID}', '${candidateId}']::uuid[],
        '${JSON.stringify(evidence)}'::jsonb,
        '[{"owner":"it-classic-owner","decision":"approved","evidence":"it/approval"}]'::jsonb)`);
  });

  it('persists a qualified shared binding through the HTTP handler without changing its sibling', async () => {
    const siblingSql = `SELECT site_id, status, semrush_sub_workspace_id
      FROM brands WHERE id = '${BRAND_1_ID}'`;
    const before = query(siblingSql);
    const response = await ctx.httpClient.admin.patch(
      `/v2/orgs/${ORG_1_ID}/brands/${candidateId}`,
      { baseSiteId: SITE_1_ID },
    );
    expect(response.status, JSON.stringify(response.body)).to.equal(200);
    expect(response.body).to.include({ baseSiteId: SITE_1_ID, status: 'pending' });
    expect(query(`SELECT site_id FROM brands WHERE id = '${candidateId}'`)).to.equal(SITE_1_ID);
    expect(query(siblingSql)).to.equal(before);
  });

  ['revoked', 'superseded'].forEach((change) => {
    it(`rejects the final write when its pinned qualification is ${change}`, async () => {
      const { postgrestClient } = createDataAccess({
        postgrestUrl: `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`,
        postgrestApiKey: POSTGREST_WRITER_JWT,
      }).services;
      const current = await postgrestClient.from('brands').select('updated_at')
        .eq('id', candidateId).single();
      expect(current.error).to.equal(null);
      const params = {
        organizationId: ORG_1_ID,
        brandId: candidateId,
        siteId: SITE_1_ID,
        status: 'pending',
        expectedUpdatedAt: current.data.updated_at,
        environment: 'test',
        postgrestClient,
        log: console,
      };
      const qualificationScope = `WHERE environment = 'test'
        AND organization_id = '${ORG_1_ID}' AND site_id = '${SITE_1_ID}'
        AND revision = 'it-qualified-r1'`;
      query(`INSERT INTO brand_primary_binding_qualifications
        (environment, organization_id, site_id, revision, owner_brand_ids,
         classic_workload_evidence, approvals)
        SELECT 'test-unrelated', organization_id, site_id, revision, owner_brand_ids,
          classic_workload_evidence, approvals FROM brand_primary_binding_qualifications
          ${qualificationScope}`);
      const unrelatedSql = `SELECT jsonb_agg(to_jsonb(q) ORDER BY publication_order)
        FROM brand_primary_binding_qualifications q WHERE environment = 'test-unrelated'`;
      const unrelatedBefore = query(unrelatedSql);
      const admission = await admitPrimarySiteBinding(params);
      expect(admission.qualification_revision).to.equal('it-qualified-r1');
      expect(admission.expected_updated_at).to.be.a('string');
      if (change === 'revoked') {
        query(`UPDATE brand_primary_binding_qualifications SET revoked_at = now()
          ${qualificationScope}`);
      } else {
        query(`INSERT INTO brand_primary_binding_qualifications
          (environment, organization_id, site_id, revision, owner_brand_ids,
           classic_workload_evidence, approvals)
          SELECT environment, organization_id, site_id, 'it-qualified-r2', owner_brand_ids,
            classic_workload_evidence, approvals FROM brand_primary_binding_qualifications
            ${qualificationScope}`);
      }
      expect(query(unrelatedSql)).to.equal(unrelatedBefore);
      const before = query(`SELECT to_jsonb(b) FROM brands b WHERE id = '${candidateId}'`);
      let error;
      try {
        await writePrimarySiteBinding({
          ...params,
          expectedUpdatedAt: admission.expected_updated_at,
          qualificationRevision: admission.qualification_revision,
          operation: 'update',
        });
      } catch (cause) {
        error = cause;
      }
      expect(error).to.include({ status: 503, code: 'shared_site_qualification_unavailable' });
      expect(query(`SELECT to_jsonb(b) FROM brands b WHERE id = '${candidateId}'`)).to.equal(before);
    });
  });
});

describe('Occupied primary-site pre-vendor admission (LLMO-8295)', () => {
  const targetOwnerId = 'af829500-0000-4000-8000-000000000004';
  let enqueueSandbox;

  before(() => {
    assertOwnedDatabase();
  });

  beforeEach(async () => {
    enqueueSandbox = sinon.createSandbox();
    stubProvisioningEnqueue(enqueueSandbox);
    await resetPostgres();
    await resetSemrushMocks();
    for (const flag of ['serenity', 'shared_primary_sites']) {
      // eslint-disable-next-line no-await-in-loop
      const response = await ctx.httpClient.admin.put(
        `/organizations/${ORG_1_ID}/feature-flags/llmo/${flag}`,
        { value: true },
      );
      expect(response.status).to.be.oneOf([200, 201]);
    }
    clearSerenityFlagCache();
  });

  afterEach(() => {
    enqueueSandbox.restore();
    clearSerenityFlagCache();
    query(`DELETE FROM brands WHERE id = '${targetOwnerId}'`);
  });

  [true, false].forEach((withMarket) => {
    it(`rejects an occupied create before ${withMarket ? 'market' : 'bare'} provisioning with the gate on`, async () => {
      const before = await vendorState();
      const data = {
        name: 'Occupied Anchor Rejected',
        baseSiteId: SITE_1_ID,
        urls: [{ value: SITE_1_BASE_URL }],
      };
      if (withMarket) {
        data.semrushMarket = { market: 'us', languageCode: 'en' };
      }
      const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, data);
      expect(response.status).to.equal(503);
      expect(response.body.code).to.equal('shared_site_qualification_unavailable');
      expect(query("SELECT count(*) FROM brands WHERE name = 'Occupied Anchor Rejected'")).to.equal('0');
      expect(await vendorState()).to.deep.equal(before);
    });

    it(`rejects an occupied active unprovisioned anchor before ${withMarket ? 'market' : 'bare'} vendor work`, async () => {
      query(`INSERT INTO brands
          (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
           origin, regions, updated_by)
          VALUES ('${targetOwnerId}', '${ORG_1_ID}', 'Active Anchored Unprovisioned',
            '${SITE_1_ID}', 'active', NULL, 'human', ARRAY['us'], 'it')`);
      const before = await vendorState();
      const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Active Anchored Unprovisioned',
        status: 'active',
        ...(withMarket ? {
          urls: [{ value: SITE_1_BASE_URL }],
          semrushMarket: { market: 'us', languageCode: 'en' },
        } : {}),
      });
      expect(response.status).to.equal(503);
      expect(response.body.code).to.equal('shared_site_qualification_unavailable');
      expect(query(`SELECT site_id FROM brands WHERE id = '${targetOwnerId}'`)).to.equal(SITE_1_ID);
      expect(query(`SELECT semrush_sub_workspace_id IS NULL FROM brands
        WHERE id = '${targetOwnerId}'`)).to.equal('t');
      expect(await vendorState()).to.deep.equal(before);
    });
  });

  [true, false].forEach((withMarket) => {
    it(`provisions an active own-only anchor under its persisted UUID (${withMarket ? 'market' : 'bare'})`, async () => {
      const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
      query(`UPDATE brands SET semrush_sub_workspace_id = NULL WHERE id = '${BRAND_1_ID}'`);
      const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name,
        ...(withMarket ? {
          baseSiteId: SITE_2_ID,
          urls: [{ value: SITE_2_BASE_URL }],
          semrushMarket: { market: 'us', languageCode: 'en' },
        } : {}),
      }, withMarket ? undefined : SEMRUSH_AUDIENCE);
      expect(response.body.id).to.equal(BRAND_1_ID);
      expect(response.body.baseSiteId).to.equal(SITE_1_ID);
      expect(query(`SELECT site_id FROM brands WHERE id = '${BRAND_1_ID}'`)).to.equal(SITE_1_ID);
      if (withMarket) {
        expect(response.status).to.equal(201);
        expect(response.body.status).to.equal('active');
        expect(response.body.semrushSubWorkspaceId).to.be.a('string').and.not.equal('');
        expect(query(`SELECT semrush_sub_workspace_id FROM brands WHERE id = '${BRAND_1_ID}'`))
          .to.equal(response.body.semrushSubWorkspaceId);
      } else {
        // The bare anchor is provisioned asynchronously: 202, workspace not yet bound. The
        // already-active row is not demoted while the attempt runs.
        expect(response.status).to.equal(202);
        expect(response.body).to.include({ status: 'active', semrushSubWorkspaceId: null });
        expect(response.body.jobId).to.be.a('string').and.not.equal('');
        expect(query(`SELECT status, semrush_sub_workspace_id IS NULL, semrush_provisioning_status
          FROM brands WHERE id = '${BRAND_1_ID}'`)).to.equal('active|t|pending');
      }
    });

    it(`rejects a saved anchor moved to another org before ${withMarket ? 'market' : 'bare'} provisioning`, async () => {
      const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
      query(`BEGIN;
        UPDATE brands SET semrush_sub_workspace_id = NULL WHERE id = '${BRAND_1_ID}';
        UPDATE sites SET organization_id = '${ORG_2_ID}' WHERE id = '${SITE_1_ID}';
        COMMIT`);
      try {
        const before = await vendorState();
        const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name,
          status: 'active',
          ...(withMarket ? {
            urls: [{ value: SITE_1_BASE_URL }],
            semrushMarket: { market: 'us', languageCode: 'en' },
          } : {}),
        });
        expect(response.status).to.equal(409);
        expect(response.body.code).to.equal('brand_site_org_mismatch');
        expect(response.body.message).to.include(`brand "${name}"`);
        expect(query(`SELECT site_id FROM brands WHERE id = '${BRAND_1_ID}'`)).to.equal(SITE_1_ID);
        expect(query(`SELECT semrush_sub_workspace_id IS NULL FROM brands WHERE id = '${BRAND_1_ID}'`))
          .to.equal('t');
        expect(await vendorState()).to.deep.equal(before);
      } finally {
        query(`UPDATE sites SET organization_id = '${ORG_1_ID}' WHERE id = '${SITE_1_ID}'`);
      }
    });
  });

  [undefined, 'active', 'pending'].forEach((status) => {
    [true, false].forEach((withMarket) => {
      [false, true].forEach((shared) => {
        it(`preserves Slack draft enrichment without ${withMarket ? 'market' : 'bare'} vendor mutations (status=${status}, shared=${shared})`, async () => {
          const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
          query(`UPDATE brands SET status = 'pending', created_by = 'llmo-slack-onboarding',
            semrush_sub_workspace_id = NULL WHERE id = '${BRAND_1_ID}'`);
          if (shared) {
            query(`INSERT INTO brands
                (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
                 origin, regions, updated_by)
              VALUES ('${targetOwnerId}', '${ORG_1_ID}', 'Slack Enrichment Sibling',
                '${SITE_1_ID}', 'active', 'af829500-0000-4000-8000-000000000005',
                'human', ARRAY['us'], 'it')`);
          }
          const bindingSql = `SELECT id, site_id, status, semrush_sub_workspace_id, created_by
            FROM brands WHERE id = '${BRAND_1_ID}'`;
          const persistedBefore = query(bindingSql);
          const vendorsBefore = await vendorState();
          const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
            name,
            baseSiteId: SITE_2_ID,
            ...(status === undefined ? {} : { status }),
            ...(withMarket ? {
              urls: [{ value: SITE_1_BASE_URL }],
              semrushMarket: { market: 'us', languageCode: 'en' },
              generatePrompts: true,
              semrushModelIds: ['chatgpt'],
            } : {}),
          });
          expect(response.status).to.equal(201);
          expect(response.body).to.include({
            id: BRAND_1_ID,
            baseSiteId: SITE_1_ID,
            status: 'pending',
            semrushSubWorkspaceId: null,
            createdBy: 'llmo-slack-onboarding',
          }).and.not.have.property('promptGeneration');
          expect(response.body).to.not.have.property('provisioningDeferred');
          expect(query(bindingSql)).to.equal(persistedBefore);
          expect(await vendorState()).to.deep.equal(vendorsBefore);
        });
      });
    });
  });

  [undefined, 'active', 'pending'].forEach((status) => {
    [true, false].forEach((withMarket) => {
      ['none', 'free', 'occupied'].forEach((anchor) => {
        it(`keeps unanchored Slack enrichment pending with ${anchor} requested site (${withMarket ? 'market' : 'bare'}, status=${status})`, async () => {
          const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
          query(`UPDATE brands SET status = 'pending', created_by = 'llmo-slack-onboarding',
            site_id = NULL, semrush_sub_workspace_id = NULL WHERE id = '${BRAND_1_ID}'`);
          if (anchor === 'occupied') {
            query(`INSERT INTO brands
              (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
               origin, regions, updated_by)
              VALUES ('${targetOwnerId}', '${ORG_1_ID}', 'Requested Site Owner',
                '${SITE_1_ID}', 'active', 'af829500-0000-4000-8000-000000000005',
                'human', ARRAY['us'], 'it')`);
          }
          const bindingSql = `SELECT id, site_id, status, semrush_sub_workspace_id, created_by
            FROM brands WHERE id = '${BRAND_1_ID}'`;
          const persistedBefore = query(bindingSql);
          const vendorsBefore = await vendorState();
          const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
            name,
            ...(status === undefined ? {} : { status }),
            ...(anchor === 'none' ? {} : { baseSiteId: SITE_1_ID }),
            ...(withMarket ? {
              urls: [{ value: SITE_1_BASE_URL }],
              semrushMarket: { market: 'us', languageCode: 'en' },
              generatePrompts: true,
              semrushModelIds: ['chatgpt'],
            } : {}),
          });
          expect(response.status).to.equal(anchor === 'occupied' ? 503 : 201);
          if (anchor === 'occupied') {
            expect(response.body.code).to.equal('shared_site_qualification_unavailable');
            expect(query(bindingSql)).to.equal(persistedBefore);
          } else {
            expect(response.body).to.include({
              id: BRAND_1_ID,
              status: 'pending',
              baseSiteId: anchor === 'none' ? null : SITE_1_ID,
              semrushSubWorkspaceId: null,
              createdBy: 'llmo-slack-onboarding',
            }).and.not.have.property('provisioningDeferred');
            expect(query(`SELECT status, site_id, semrush_sub_workspace_id, created_by
              FROM brands WHERE id = '${BRAND_1_ID}'`))
              .to.equal(`pending|${anchor === 'none' ? '' : SITE_1_ID}||llmo-slack-onboarding`);
          }
          expect(await vendorState()).to.deep.equal(vendorsBefore);
        });
      });
    });
  });

  [undefined, 'active'].forEach((status) => {
    [true, false].forEach((withMarket) => {
      it(`provisions ordinary pending enrichment (${withMarket ? 'market' : 'bare'}, status=${status})`, async () => {
        const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
        query(`UPDATE brands SET status = 'pending', created_by = 'human',
          semrush_sub_workspace_id = NULL WHERE id = '${BRAND_1_ID}'`);
        const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name,
          ...(status === undefined ? {} : { status }),
          ...(withMarket ? {
            urls: [{ value: SITE_1_BASE_URL }],
            semrushMarket: { market: 'us', languageCode: 'en' },
            generatePrompts: false,
          } : {}),
        }, withMarket ? undefined : SEMRUSH_AUDIENCE);
        if (!withMarket) {
          // Bare enrichment of a pending brand is provisioned asynchronously.
          expect(response.status).to.equal(202);
          expect(response.body).to.include({
            id: BRAND_1_ID,
            status: 'pending',
            baseSiteId: SITE_1_ID,
            createdBy: 'human',
            semrushSubWorkspaceId: null,
          });
          expect(response.body.jobId).to.be.a('string').and.not.equal('');
          expect(query(`SELECT status, site_id, semrush_sub_workspace_id IS NULL FROM brands
            WHERE id = '${BRAND_1_ID}'`)).to.equal(`pending|${SITE_1_ID}|t`);
          return;
        }
        expect(response.status).to.equal(201);
        expect(response.body).to.include({
          id: BRAND_1_ID, status: 'active', baseSiteId: SITE_1_ID, createdBy: 'human',
        }).and.not.have.property('provisioningDeferred');
        expect(response.body.semrushSubWorkspaceId).to.be.a('string').and.not.equal('');
        expect(query(`SELECT status, site_id, semrush_sub_workspace_id FROM brands
          WHERE id = '${BRAND_1_ID}'`))
          .to.equal(`active|${SITE_1_ID}|${response.body.semrushSubWorkspaceId}`);
        expect(JSON.stringify(await vendorState())).to.include(response.body.semrushSubWorkspaceId);
      });
    });
  });

  [false, true].forEach((provisioned) => {
    it(`rejects pending demotion of an active brand without vendor mutations (provisioned=${provisioned})`, async () => {
      const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
      if (!provisioned) {
        query(`UPDATE brands SET semrush_sub_workspace_id = NULL WHERE id = '${BRAND_1_ID}'`);
      }
      const persistedSql = `SELECT status, site_id, semrush_sub_workspace_id FROM brands
        WHERE id = '${BRAND_1_ID}'`;
      const persistedBefore = query(persistedSql);
      const vendorsBefore = await vendorState();
      const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name,
        status: 'pending',
        urls: [{ value: SITE_1_BASE_URL }],
        semrushMarket: { market: 'us', languageCode: 'en' },
        generatePrompts: true,
        semrushModelIds: ['chatgpt'],
      });
      expect(response.status).to.equal(409);
      expect(response.body.code).to.equal('brand_status_demotion_not_allowed');
      expect(query(persistedSql)).to.equal(persistedBefore);
      expect(await vendorState()).to.deep.equal(vendorsBefore);
    });
  });

  [undefined, 'active'].forEach((status) => {
    [
      ['missing URL', { urls: [] }, 'A primary URL is required'],
      ['missing models', { semrushModelIds: [] }, 'semrushModelIds must list'],
    ].forEach(([label, invalid, message]) => {
      it(`retains strict Slack draft validation for ${label} (status=${status})`, async () => {
        const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
        query(`UPDATE brands SET status = 'pending', created_by = 'llmo-slack-onboarding',
          semrush_sub_workspace_id = NULL WHERE id = '${BRAND_1_ID}'`);
        const persistedSql = `SELECT status, site_id, semrush_sub_workspace_id FROM brands
          WHERE id = '${BRAND_1_ID}'`;
        const persistedBefore = query(persistedSql);
        const vendorsBefore = await vendorState();
        const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name,
          ...(status === undefined ? {} : { status }),
          urls: [{ value: SITE_1_BASE_URL }],
          semrushMarket: { market: 'us', languageCode: 'en' },
          generatePrompts: true,
          semrushModelIds: ['chatgpt'],
          ...invalid,
        });
        expect(response.status).to.equal(400);
        expect(response.body.message).to.include(message);
        expect(query(persistedSql)).to.equal(persistedBefore);
        expect(await vendorState()).to.deep.equal(vendorsBefore);
      });
    });
  });

  ['deleted', 'Active'].forEach((status) => {
    [true, false].forEach((withMarket) => {
      it(`rejects status=${status} before ${withMarket ? 'market' : 'bare'} work without changing persisted bindings`, async () => {
        const name = query(`SELECT name FROM brands WHERE id = '${BRAND_1_ID}'`);
        const bindingSql = `SELECT status, site_id, semrush_sub_workspace_id
          FROM brands WHERE id = '${BRAND_1_ID}'`;
        const persistedBefore = query(bindingSql);
        const vendorsBefore = await vendorState();
        const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name,
          status,
          ...(withMarket ? {
            urls: [{ value: SITE_1_BASE_URL }],
            semrushMarket: { market: 'us', languageCode: 'en' },
          } : {}),
        });
        expect(response.status).to.equal(400);
        expect(response.body.message).to.equal("status must be one of 'active' or 'pending'");
        expect(query(bindingSql)).to.equal(persistedBefore);
        expect(await vendorState()).to.deep.equal(vendorsBefore);
      });
    });
  });

  it('keeps the demotion 409 without provisioning an occupied active anchor', async () => {
    query(`INSERT INTO brands
        (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
         origin, regions, updated_by)
      VALUES ('${targetOwnerId}', '${ORG_1_ID}', 'Active Anchored Unprovisioned',
        '${SITE_1_ID}', 'active', NULL, 'human', ARRAY['us'], 'it')`);
    const before = await vendorState();
    const response = await ctx.httpClient.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
      name: 'Active Anchored Unprovisioned', status: 'pending',
    });
    expect(response.status).to.equal(409);
    expect(response.body.code).to.equal('brand_status_demotion_not_allowed');
    expect(query(`SELECT status FROM brands WHERE id = '${targetOwnerId}'`)).to.equal('active');
    expect(query(`SELECT semrush_sub_workspace_id IS NULL FROM brands WHERE id = '${targetOwnerId}'`))
      .to.equal('t');
    expect(await vendorState()).to.deep.equal(before);
  });

  it('rejects an eligible active repoint before changing vendors or persisted bindings', async () => {
    query(`INSERT INTO brands
      (id, organization_id, name, site_id, status, semrush_sub_workspace_id,
       origin, regions, updated_by)
      VALUES
      ('${targetOwnerId}', '${ORG_1_ID}', 'Eligible Target Owner', '${SITE_2_ID}', 'active',
       'af829500-0000-4000-8000-000000000005', 'human', ARRAY['us'], 'it')`);
    const bindingSql = `SELECT site_id FROM brands WHERE id = '${BRAND_1_ID}'`;
    const mappingsSql = `SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.id), '[]'::jsonb)
      FROM brand_to_semrush_projects p WHERE p.brand_id = '${BRAND_1_ID}'`;
    const beforeBinding = query(bindingSql);
    const beforeMappings = query(mappingsSql);
    const beforeVendors = await vendorState();
    const response = await ctx.httpClient.admin.patch(
      `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`,
      { baseSiteId: SITE_2_ID },
    );
    expect(response.status).to.equal(503);
    expect(response.body.code).to.equal('shared_site_qualification_unavailable');
    expect(query(bindingSql)).to.equal(beforeBinding);
    expect(query(mappingsSql)).to.equal(beforeMappings);
    expect(await vendorState()).to.deep.equal(beforeVendors);
  });
});
