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

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esmock from 'esmock';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import * as brandsStorage from '../../../src/support/brands-storage.js';
import { runActivateMarkets } from '../../../src/support/serenity/handlers/activate-markets-orchestration.js';
import { ensureSubworkspace } from '../../../src/support/serenity/workspace-lifecycle.js';

// This suite deliberately does not import the shared-host Compose harness.
const runner = fileURLToPath(new URL('./run.py', import.meta.url));
const log = {
  debug() {},
  info() {},
  warn() {},
  error(message, error) {
    if (typeof error?.message === 'string') {
      console.error(message, error.message);
    }
  },
};
const requiredFixtures = [
  'BINDING_SQL', 'BINDING_POSTGREST_URL', 'BINDING_WRITER_JWT', 'BINDING_PYTHON',
];
const missingFixtures = requiredFixtures.filter((key) => !process.env[key]);
if (missingFixtures.length) {
  throw new Error(
    `Qualified-binding fixtures required (${missingFixtures.join(', ')}). `
    + 'Run test/it/qualified-binding/run.py with the approved database worktree.',
  );
}
const PostgrestClient = createDataAccess({ postgrestUrl: 'http://127.0.0.1:1' })
  .services.postgrestClient.constructor;

function bindingEnv() {
  return {
    AWS_ENV: 'test',
    POSTGREST_URL: process.env.BINDING_POSTGREST_URL,
    POSTGREST_SCHEMA: 'public',
    POSTGREST_API_KEY: process.env.BINDING_WRITER_JWT,
  };
}

function sql(statement, params = []) {
  const result = spawnSync(process.env.BINDING_PYTHON, [runner, '--query'], {
    env: process.env,
    input: JSON.stringify({ sql: statement, params }),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function qualify(org, site, owners, revision = 'r1') {
  const evidence = Object.fromEntries(owners.map((id) => [id, Object.fromEntries(
    ['weekly', 'daily', 'manual', 'queued', 'retry'].map((slot) => [
      slot, { disposition: 'disabled', evidence: `fixture/${id}/${slot}` },
    ]),
  )]));
  sql(
    `INSERT INTO brand_primary_binding_qualifications
    (environment,organization_id,site_id,revision,owner_brand_ids,
     classic_workload_evidence,approvals) VALUES ('test',%s,%s,%s,%s,%s::jsonb,%s::jsonb)`,
    [org, site, revision, owners, JSON.stringify(evidence),
      JSON.stringify([{ owner: 'fixture', decision: 'approved', evidence: 'LLMO-8301' }])],
  );
}

function cohort({ candidate = true, pending = false } = {}) {
  const org = sql("INSERT INTO organizations(name,semrush_workspace_id) VALUES ('it','org-workspace') RETURNING id")[0][0];
  const site = sql(
    'INSERT INTO sites(organization_id,base_url) VALUES (%s,%s) RETURNING id',
    [org, `https://${randomUUID()}.example`],
  )[0][0];
  const oldSite = sql(
    'INSERT INTO sites(organization_id,base_url) VALUES (%s,%s) RETURNING id',
    [org, `https://${randomUUID()}.example`],
  )[0][0];
  sql(`INSERT INTO feature_flags(organization_id,product,flag_name,flag_value)
    VALUES (%s,'LLMO','serenity',true),(%s,'LLMO','shared_primary_sites',true)`, [org, org]);
  const owner = sql(`INSERT INTO brands(organization_id,name,site_id,status,semrush_sub_workspace_id)
    VALUES (%s,'owner',%s,'active','owner-workspace') RETURNING id`, [org, site])[0][0];
  let brand;
  if (candidate) {
    [[brand]] = sql(
      `INSERT INTO brands(organization_id,name,site_id,status,semrush_sub_workspace_id)
      VALUES (%s,'candidate',%s,%s,%s) RETURNING id`,
      [org, pending ? site : oldSite, pending ? 'pending' : 'active',
        pending ? null : 'candidate-workspace'],
    );
  }
  qualify(org, site, candidate ? [owner, brand] : [owner]);
  return {
    org, site, oldSite, owner, brand,
  };
}

function sharingRollout(org, enabled) {
  if (enabled === null) {
    sql(`DELETE FROM feature_flags WHERE organization_id=%s AND product='LLMO'
      AND flag_name='shared_primary_sites' AND brand_id IS NULL`, [org]);
  } else {
    sql(`UPDATE feature_flags SET flag_value=%s WHERE organization_id=%s AND product='LLMO'
      AND flag_name='shared_primary_sites' AND brand_id IS NULL`, [enabled, org]);
  }
}

describe('Qualified primary binding: controller → storage → real RPC', () => {
  let vendorCalls;
  let cleanupCalls;
  let vendorEffect;
  let authorized;
  let capabilityAuthorized;
  let BrandsController;
  let client;
  let startAndEnqueueProvisioning;
  let queuedJobs;

  before(async () => {
    sql(`ALTER TABLE brands
      ADD COLUMN IF NOT EXISTS semrush_provisioning_job_id uuid,
      ADD COLUMN IF NOT EXISTS semrush_provisioning_replacement_attempt_id uuid`);
    ({ startAndEnqueueProvisioning } = await esmock(
      '../../../src/support/serenity/start-provisioning.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob: async (context, options) => {
            const id = randomUUID();
            const job = {
              getId: () => id,
              getStatus: () => 'IN_PROGRESS',
              getMetadata: () => options.metadata,
            };
            queuedJobs.push(job);
            return job;
          },
        },
      },
    ));
    BrandsController = await esmock('../../../src/controllers/brands.js', {
      '../../../src/support/serenity/start-provisioning.js': { startAndEnqueueProvisioning },
      '../../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({
            hasAccess: async () => authorized,
            hasOrgCapability: async (organization, capability) => ({
              allowed: capabilityAuthorized, capability, reason: 'fixture',
            }),
          }),
        },
      },
      '../../../src/support/serenity/brand-provisioning.js': {
        emptyProvisionedWorkspace: async () => {
          cleanupCalls += 1;
        },
        provisionBrandSubworkspaceBare: async () => ({
          needsProvisioning: true, parentWorkspaceId: 'org-workspace', title: 'candidate',
        }),
        provisionBrandSubworkspace: async () => {
          vendorCalls += 1;
          await vendorEffect();
          return { semrushSubWorkspaceId: 'new-workspace', createdByThisRequest: true };
        },
      },
      '../../../src/support/serenity/site-url-propagation.js': {
        propagateSiteUrlToSemrush: async () => {
          vendorCalls += 1;
          await vendorEffect();
          return {};
        },
      },
      '../../../src/support/serenity/mapping-rows.js': {
        projectsForSite: async () => [],
        relinkSiteForRows: async () => {},
      },
      '../../../src/support/utils.js': { resolveSemrushImsToken: async () => 'fixture-token' },
      '../../../src/support/serenity/rest-transport.js': { createSerenityTransport: () => ({}) },
    });
  });

  beforeEach(() => {
    sql(`TRUNCATE brand_primary_binding_qualifications, feature_flags,
      brand_aliases,brand_social_accounts,brand_earned_sources,competitors,
      brand_associated_brands,brand_urls,brand_sites,brands,sites,organizations`);
    vendorCalls = 0;
    queuedJobs = [];
    cleanupCalls = 0;
    vendorEffect = async () => {};
    authorized = true;
    capabilityAuthorized = true;
    client = new PostgrestClient(process.env.BINDING_POSTGREST_URL, {
      headers: { authorization: `Bearer ${process.env.BINDING_WRITER_JWT}` },
      fetch: (url, options) => fetch(url, { ...options, signal: AbortSignal.timeout(10000) }),
    });
  });

  async function invoke(state, handler, data) {
    const context = {
      log,
      env: bindingEnv(),
      pathInfo: { headers: { 'x-promise-audience': 'semrush' } },
      params: { spaceCatId: state.org, brandId: state.brand },
      data,
      attributes: { authInfo: { profile: { email: 'fixture@example.com' } } },
      dataAccess: {
        services: { postgrestClient: client },
        Organization: {
          findById: async (id) => {
            const { data: row, error } = await client.from('organizations')
              .select('*').eq('id', id).maybeSingle();
            if (error) {
              throw error;
            }
            return row ? { getId: () => row.id, getImsOrgId: () => row.id } : null;
          },
        },
      },
    };
    const response = await BrandsController(context, log, context.env)[handler](context);
    const body = await response.json();
    return { status: response.status, body };
  }

  function persisted(id) {
    return sql('SELECT site_id,status,semrush_sub_workspace_id FROM brands WHERE id=%s', [id])[0];
  }

  function invokeMarketCreate(state, data) {
    return invoke(state, 'createBrandForOrg', {
      urls: [{ value: 'https://example.com' }],
      semrushMarket: { market: 'US', languageCode: 'en' },
      ...data,
    });
  }

  function activation(state, {
    afterVendor = async () => {},
    afterPointer = async () => {},
    afterSiteRead = async () => {},
  } = {}) {
    const calls = {
      ensure: 0, vendor: 0, save: 0, pointerWrites: [],
    };
    const context = {
      env: bindingEnv(),
      params: { spaceCatId: state.org, brandId: state.brand },
      data: {},
      dataAccess: { services: { postgrestClient: client } },
    };
    const read = async () => {
      const { data, error } = await client.from('brands')
        .select('*').eq('organization_id', state.org).eq('id', state.brand)
        .single();
      assert.equal(error, null);
      return data;
    };
    const run = async () => {
      const outcome = await runActivateMarkets({
        ctx: context,
        onUnresolvedWorkspace: 'enqueue',
        auth: { brandUuid: state.brand, parentWorkspaceId: 'org-workspace' },
        transport: {
          listWorkspaceFamily: async () => ({ items: [] }),
          createSubworkspace: async () => {
            calls.vendor += 1;
            await afterVendor();
            return { id: 'activation-workspace', status: 'created' };
          },
          getWorkspaceStatus: async () => ({ status: 'created' }),
        },
        log,
        deps: {
          ...brandsStorage,
          getBrandBaseSiteId: async (...args) => {
            const siteId = await brandsStorage.getBrandBaseSiteId(...args);
            await afterSiteRead();
            return siteId;
          },
          loadBrand: async () => {
            const row = await read();
            return {
              getId: () => row.id,
              getName: () => row.name,
              getStatus: () => row.status,
              getSemrushSubWorkspaceId: () => row.semrush_sub_workspace_id,
              setSemrushSubWorkspaceId: (id) => { row.semrush_sub_workspace_id = id; },
              save: async () => {
                calls.save += 1;
                throw new Error('Model.save must never bypass the binding writer');
              },
            };
          },
          brandPointerReloader: () => async () => (await read()).semrush_sub_workspace_id,
          isAsyncPromptGenEnabled: () => false,
          ensureSubworkspace: async (...args) => {
            calls.ensure += 1;
            return ensureSubworkspace(...args);
          },
          persistSemrushBrandBinding: async (...args) => {
            assert.equal(args[3].organizationId, state.org);
            assert.equal(args[3].qualificationRevision, 'r1');
            assert.ok(args[3].expectedUpdatedAt);
            const snapshot = await brandsStorage.persistSemrushBrandBinding(...args);
            assert.ok(snapshot.updated_at);
            calls.pointerWrites.push(snapshot);
            await afterPointer();
            return snapshot;
          },
        },
      });
      if (outcome.status) {
        return outcome;
      }
      const attemptId = randomUUID();
      sql(`UPDATE brands SET semrush_provisioning_status='pending',
        semrush_provisioning_attempt_id=%s,semrush_provisioning_started_at=now(),
        semrush_provisioning_candidate_workspace_id=NULL WHERE id=%s`, [attemptId, state.brand]);
      const { provisionWorkspaceHandler } = await esmock(
        '../../../src/support/serenity/handlers/provision-workspace-job.js',
        {
          '../../../src/support/serenity/rest-transport.js': {
            createSerenityTransport: () => ({ getWorkspaceStatus: async () => ({ status: 'ready' }) }),
          },
          '../../../src/support/serenity/workspace-lifecycle.js': {
            createOrAdoptSubworkspaceCandidate: async () => {
              calls.vendor += 1;
              await afterVendor();
              return { workspaceId: 'activation-workspace', freshlyCreated: true };
            },
            emptyWorkspaceBestEffort: async () => {},
          },
          '../../../src/support/brands-storage.js': {
            promoteProvisioningReady: async (params) => {
              const result = await brandsStorage.promoteProvisioningReady(params);
              if (result === 'promoted') {
                calls.pointerWrites.push(persisted(state.brand));
                await afterPointer();
              }
              return result;
            },
          },
        },
      );
      return provisionWorkspaceHandler({ ...context, log }, {
        getId: () => randomUUID(),
        getMetadata: () => ({
          organizationId: state.org,
          brandId: state.brand,
          attemptId,
          parentWorkspaceId: 'org-workspace',
          title: 'candidate',
        }),
      }, 'fixture-token');
    };
    return { calls, run };
  }

  it('rejects a capability-denied re-point before vendor or binding mutations', async () => {
    const state = cohort();
    const before = sql('SELECT * FROM brands ORDER BY id');
    capabilityAuthorized = false;
    const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
    assert.equal(response.status, 403);
    assert.equal(response.body.message, 'Missing required capability: llmo/can_configure');
    assert.equal(vendorCalls, 0);
    assert.deepEqual(sql('SELECT * FROM brands ORDER BY id'), before);
  });

  it('does not adopt a by-name row inserted after create-only admission', async () => {
    const state = cohort({ candidate: false });
    const prepared = await brandsStorage.assertPrimarySiteAvailable({
      organizationId: state.org,
      brandName: 'candidate',
      brandStatus: 'pending',
      siteId: state.oldSite,
      postgrestClient: client,
      environment: 'test',
      log,
      withAdmission: true,
    });
    assert.equal(prepared.admission.expected_updated_at, null);
    const [[id]] = sql(`INSERT INTO brands(organization_id,name,status,description)
      VALUES (%s,'candidate','pending','concurrent') RETURNING id`, [state.org]);
    const before = sql('SELECT * FROM brands WHERE id=%s', [id]);
    await assert.rejects(brandsStorage.upsertBrand({
      organizationId: state.org,
      brand: {
        name: 'candidate', status: 'pending', baseSiteId: state.oldSite, description: 'overwrite',
      },
      admission: prepared.admission,
      environment: 'test',
      postgrestClient: client,
      log,
    }), { status: 409, code: 'brand_stale_write' });
    assert.deepEqual(sql('SELECT * FROM brands WHERE id=%s', [id]), before);
  });

  it('rejects create-only admission at the update boundary without mutating the later row', async () => {
    const state = cohort({ pending: true });
    const before = sql('SELECT * FROM brands WHERE id=%s', [state.brand]);
    await assert.rejects(brandsStorage.updateBrand({
      organizationId: state.org,
      brandId: state.brand,
      updates: { status: 'pending', description: 'overwrite' },
      admission: { expected_updated_at: null, qualification_revision: null },
      environment: 'test',
      postgrestClient: client,
      log,
    }), { status: 409, code: 'brand_stale_write' });
    assert.deepEqual(sql('SELECT * FROM brands WHERE id=%s', [state.brand]), before);
  });

  it('preflights and restores the exact deleted identity on an unshared primary site', async () => {
    const state = cohort();
    sql("UPDATE brands SET status='deleted' WHERE id=%s", [state.brand]);
    const prepared = await brandsStorage.assertPrimarySiteAvailable({
      organizationId: state.org,
      brandName: 'candidate',
      brandStatus: 'active',
      siteId: state.oldSite,
      postgrestClient: client,
      environment: 'test',
      log,
      withAdmission: true,
    });
    assert.equal(prepared.candidateId, null);
    assert.equal(prepared.siteId, state.oldSite);
    assert.equal(typeof prepared.admission.expected_updated_at, 'string');
    const restored = await brandsStorage.upsertBrand({
      organizationId: state.org,
      brand: { name: 'candidate', baseSiteId: state.oldSite },
      admission: prepared.admission,
      postgrestClient: client,
      environment: 'test',
      log,
    });
    assert.equal(restored.id, state.brand);
    assert.deepEqual(persisted(state.brand), [state.oldSite, 'active', 'candidate-workspace']);
    assert.deepEqual(persisted(state.owner), [state.site, 'active', 'owner-workspace']);
  });

  it('rejects restoring a deleted identity onto an occupied site before persistence', async () => {
    const state = cohort();
    sql("UPDATE brands SET status='deleted' WHERE id=%s", [state.brand]);
    await assert.rejects(brandsStorage.assertPrimarySiteAvailable({
      organizationId: state.org,
      brandName: 'candidate',
      siteId: state.site,
      brandStatus: 'active',
      postgrestClient: client,
      environment: 'test',
      log,
      withAdmission: true,
    }), { status: 409, code: 'shared_site_not_eligible' });
    assert.equal(vendorCalls, 0);
    assert.deepEqual(persisted(state.brand), [state.oldSite, 'deleted', 'candidate-workspace']);
    assert.deepEqual(persisted(state.owner), [state.site, 'active', 'owner-workspace']);
  });

  it('activates a qualified pending sibling through the real async worker and atomic RPC', async () => {
    const state = cohort({ pending: true });
    const probe = activation(state);
    const response = await probe.run();
    assert.equal(response.provisioningStatus, 'ready', JSON.stringify(response));
    assert.equal(probe.calls.ensure, 0);
    assert.equal(probe.calls.vendor, 1);
    assert.equal(probe.calls.pointerWrites.length, 1);
    assert.equal(probe.calls.save, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', 'activation-workspace']);
  });

  it('denies unqualified Serenity activation before ensureSubworkspace or vendor allocation', async () => {
    const state = cohort({ pending: true });
    sql('UPDATE brand_primary_binding_qualifications SET revoked_at=now()');
    const probe = activation(state);
    await assert.rejects(probe.run, (error) => error.status === 503);
    assert.equal(probe.calls.ensure, 0);
    assert.equal(probe.calls.vendor, 0);
    assert.equal(probe.calls.save, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'pending', null]);
  });

  it('types concurrent deletion between activation site read and admission before vendor work', async () => {
    const state = cohort({ pending: true });
    const probe = activation(state, {
      afterSiteRead: async () => sql('DELETE FROM brands WHERE id=%s', [state.brand]),
    });
    await assert.rejects(probe.run, { status: 404, code: 'brand_not_found' });
    assert.equal(probe.calls.ensure, 0);
    assert.equal(probe.calls.vendor, 0);
    assert.equal(probe.calls.save, 0);
    assert.equal(persisted(state.brand), undefined);
  });

  it('commits activation and readiness atomically before a later qualification revocation', async () => {
    const state = cohort({ pending: true });
    const probe = activation(state, {
      afterPointer: async () => {
        sql('UPDATE brand_primary_binding_qualifications SET revoked_at=now()');
      },
    });
    const response = await probe.run();
    assert.equal(response.provisioningStatus, 'ready', JSON.stringify(response));
    assert.equal(probe.calls.vendor, 1);
    assert.equal(probe.calls.pointerWrites.length, 1);
    assert.equal(probe.calls.save, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', 'activation-workspace']);
  });

  it('rejects atomic promotion when qualification is revoked after vendor allocation', async () => {
    const state = cohort({ pending: true });
    const probe = activation(state, {
      afterVendor: async () => {
        sql('UPDATE brand_primary_binding_qualifications SET revoked_at=now()');
      },
    });
    await assert.rejects(probe.run, { status: 503, code: 'shared_site_qualification_unavailable' });
    assert.equal(probe.calls.vendor, 1);
    assert.equal(probe.calls.pointerWrites.length, 0);
    assert.equal(probe.calls.save, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'pending', null]);
  });

  it('rejects a newer valid qualification revision published after worker admission', async () => {
    const state = cohort({ pending: true });
    const probe = activation(state, {
      afterVendor: async () => {
        sql('UPDATE brand_primary_binding_qualifications SET revoked_at=now()');
        qualify(state.org, state.site, [state.owner, state.brand], 'reviewed-r2');
      },
    });
    await assert.rejects(probe.run, { status: 503, code: 'shared_site_qualification_unavailable' });
    assert.equal(probe.calls.vendor, 1);
    assert.equal(probe.calls.pointerWrites.length, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'pending', null]);
    assert.equal(sql('SELECT semrush_provisioning_status FROM brands WHERE id=%s', [state.brand])[0][0], 'failed');
  });

  it('holds a new shared create before vendor work until reviewed enrollment and explicit retry', async () => {
    const state = cohort({ candidate: false });
    const response = await invoke(state, 'createBrandForOrg', {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    state.brand = response.body.id;
    assert.deepEqual(persisted(state.brand), [state.site, 'pending', null]);
    assert.equal(queuedJobs.length, 1);
    const originalJob = queuedJobs[0];
    const { provisionWorkspaceHandler } = await esmock(
      '../../../src/support/serenity/handlers/provision-workspace-job.js',
      {
        '../../../src/support/serenity/rest-transport.js': {
          createSerenityTransport: () => ({ getWorkspaceStatus: async () => ({ status: 'ready' }) }),
        },
        '../../../src/support/serenity/workspace-lifecycle.js': {
          createOrAdoptSubworkspaceCandidate: async () => {
            vendorCalls += 1;
            return { workspaceId: 'enrolled-workspace', freshlyCreated: true };
          },
          emptyWorkspaceBestEffort: async () => {},
        },
      },
    );
    const context = {
      env: bindingEnv(),
      log,
      pathInfo: { headers: { 'x-promise-audience': 'semrush' } },
      dataAccess: { services: { postgrestClient: client } },
    };
    await assert.rejects(
      provisionWorkspaceHandler(context, originalJob, 'fixture-token'),
      { status: 503, code: 'shared_site_qualification_unavailable' },
    );
    assert.equal(vendorCalls, 0);
    assert.equal(queuedJobs.length, 1);
    assert.deepEqual(persisted(state.brand), [state.site, 'pending', null]);
    assert.equal(sql('SELECT semrush_provisioning_status FROM brands WHERE id=%s', [state.brand])[0][0], 'failed');

    // Fixture-only publication stands in for separately reviewed operator evidence.
    sql('UPDATE brand_primary_binding_qualifications SET revoked_at=now()');
    qualify(state.org, state.site, [state.owner, state.brand], 'reviewed-enrollment-r2');
    await startAndEnqueueProvisioning(context, {
      postgrestClient: client,
      organizationId: state.org,
      brandId: state.brand,
      parentWorkspaceId: 'org-workspace',
      sentinel: { title: 'candidate' },
      updatedBy: 'fixture-operator',
    });
    assert.equal(queuedJobs.length, 2);
    assert.notEqual(queuedJobs[1].getMetadata().attemptId, originalJob.getMetadata().attemptId);
    const result = await provisionWorkspaceHandler(context, queuedJobs[1], 'fixture-token');
    assert.equal(result.provisioningStatus, 'ready');
    assert.equal(vendorCalls, 1);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', 'enrolled-workspace']);
  });

  it('creates a qualified sibling through bare Serenity provisioning without a market', async () => {
    const state = cohort({ candidate: false });
    const response = await invoke(state, 'createBrandForOrg', {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal(vendorCalls, 0);
    assert.deepEqual(persisted(response.body.id), [state.site, 'pending', null]);
    assert.equal(sql(
      'SELECT count(*) FROM brand_sites WHERE brand_id=%s AND site_id=%s',
      [response.body.id, state.site],
    )[0][0], 1);
  });

  it('stages an unshared bare create without allocating a workspace in the request', async () => {
    const state = cohort({ candidate: false });
    sql("UPDATE brands SET status='deleted' WHERE id=%s", [state.owner]);
    const response = await invoke(state, 'createBrandForOrg', {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal(vendorCalls, 0);
    assert.deepEqual(persisted(response.body.id), [state.site, 'pending', null]);
  });

  it('stages an existing qualified pending sibling through bare create/upsert', async () => {
    const state = cohort({ pending: true });
    const response = await invoke(state, 'createBrandForOrg', {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal(vendorCalls, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'pending', null]);
  });

  it('preserves active status when an existing pointerless brand enqueues provisioning', async () => {
    const state = cohort({ pending: true });
    sql("UPDATE brands SET status='active' WHERE id=%s", [state.brand]);
    const response = await invoke(state, 'createBrandForOrg', {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal(vendorCalls, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', null]);
  });

  it('does not admit pointerless shared creates without the explicit async stage operation', async () => {
    const state = cohort({ candidate: false });
    await assert.rejects(brandsStorage.upsertBrand({
      organizationId: state.org,
      brand: { name: 'ordinary draft', baseSiteId: state.site, status: 'pending' },
      environment: 'test',
      postgrestClient: client,
      log,
    }), { status: 409, code: 'shared_site_not_eligible' });
    assert.equal(sql("SELECT count(*) FROM brands WHERE name='ordinary draft'")[0][0], 0);
    assert.equal(vendorCalls, 0);
  });

  [false, null].forEach((enabled) => {
    const rollout = enabled === false ? 'disabled' : 'absent';

    it(`rejects create with ${rollout} sharing rollout before vendor allocation`, async () => {
      const state = cohort({ candidate: false });
      sharingRollout(state.org, enabled);
      const response = await invoke(state, 'createBrandForOrg', {
        name: 'candidate', baseSiteId: state.site, status: 'active',
      });
      assert.equal(response.status, 409, JSON.stringify(response.body));
      assert.equal(response.body.code, 'shared_sites_not_enabled');
      assert.equal(vendorCalls, 0);
      assert.equal(cleanupCalls, 0);
      assert.equal(sql("SELECT count(*) FROM brands WHERE name='candidate'")[0][0], 0);
    });

    it(`rejects re-point with ${rollout} sharing rollout before vendor propagation`, async () => {
      const state = cohort();
      sharingRollout(state.org, enabled);
      const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
      assert.equal(response.status, 409, JSON.stringify(response.body));
      assert.equal(response.body.code, 'shared_sites_not_enabled');
      assert.equal(vendorCalls, 0);
      assert.deepEqual(persisted(state.brand), [state.oldSite, 'active', 'candidate-workspace']);
    });

    it(`rejects activation with ${rollout} sharing rollout before workspace mutation`, async () => {
      const state = cohort({ pending: true });
      sharingRollout(state.org, enabled);
      const probe = activation(state);
      await assert.rejects(probe.run, (error) => error.status === 409
        && error.code === 'shared_sites_not_enabled');
      assert.equal(probe.calls.ensure, 0);
      assert.equal(probe.calls.vendor, 0);
      assert.equal(probe.calls.save, 0);
      assert.deepEqual(persisted(state.brand), [state.site, 'pending', null]);
    });
  });

  it('does not let a brand override enable an organization-disabled sharing rollout', async () => {
    const state = cohort();
    sharingRollout(state.org, false);
    sql(`INSERT INTO feature_flags(organization_id,product,flag_name,flag_value,brand_id)
      VALUES (%s,'LLMO','shared_primary_sites',true,%s)`, [state.org, state.brand]);
    const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, 'shared_sites_not_enabled');
    assert.equal(vendorCalls, 0);
  });

  it('checks rollout before first workspace provisioning on an existing active shared anchor', async () => {
    const state = cohort({ pending: true });
    sql("UPDATE brands SET status='active' WHERE id=%s", [state.brand]);
    sharingRollout(state.org, false);
    const response = await invoke(state, 'createBrandForOrg', {
      name: 'candidate', baseSiteId: state.oldSite, status: 'active',
    });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, 'shared_sites_not_enabled');
    assert.equal(vendorCalls, 0);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', null]);
  });

  it('activates an existing qualified pending sibling through create/upsert', async () => {
    const state = cohort({ pending: true });
    const response = await invokeMarketCreate(state, {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal(vendorCalls, 1);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', 'new-workspace']);
    assert.equal(sql("SELECT count(*) FROM brands WHERE name='candidate'")[0][0], 1);
  });

  it('re-points an existing workspace without replacing its identity', async () => {
    const state = cohort();
    const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(vendorCalls, 1);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', 'candidate-workspace']);
  });

  it('rejects revoked create admission before allocating a workspace', async () => {
    const state = cohort({ candidate: false });
    sql('UPDATE brand_primary_binding_qualifications SET revoked_at=now()');
    const response = await invoke(state, 'createBrandForOrg', {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 503, JSON.stringify(response.body));
    assert.equal(vendorCalls, 0);
    assert.equal(cleanupCalls, 0);
    assert.equal(sql("SELECT count(*) FROM brands WHERE name='candidate'")[0][0], 0);
  });

  it('reports late create rejection without deleting the prepared upstream workspace', async () => {
    const state = cohort({ candidate: false });
    vendorEffect = async () => {
      qualify(state.org, state.site, [state.owner], 'r2');
    };
    const response = await invokeMarketCreate(state, {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 503, JSON.stringify(response.body));
    assert.equal(vendorCalls, 1);
    assert.equal(response.body.provisioningPending, true);
    assert.equal(response.body.recovery.semrushSubWorkspaceId, 'new-workspace');
    assert.equal(sql("SELECT count(*) FROM brands WHERE name='candidate'")[0][0], 0);
    assert.equal(cleanupCalls, 0);
  });

  it('reports late create rollout rejection without deleting a prepared workspace', async () => {
    const state = cohort({ candidate: false });
    vendorEffect = async () => sharingRollout(state.org, false);
    const response = await invokeMarketCreate(state, {
      name: 'candidate', baseSiteId: state.site, status: 'active',
    });
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(response.body.code, 'shared_sites_not_enabled');
    assert.equal(response.body.provisioningPending, true);
    assert.equal(response.body.recovery.semrushSubWorkspaceId, 'new-workspace');
    assert.equal(vendorCalls, 1);
    assert.equal(cleanupCalls, 0);
    assert.equal(sql("SELECT count(*) FROM brands WHERE name='candidate'")[0][0], 0);
  });

  it('reports SQL rollout rejection after vendor creation and retains pending activation recovery', async () => {
    const state = cohort({ pending: true });
    const before = persisted(state.brand);
    const probe = activation(state, {
      afterVendor: async () => sharingRollout(state.org, false),
    });
    await assert.rejects(probe.run(), {
      code: 'shared_sites_not_enabled', status: 409, retryable: false,
    });
    assert.equal(probe.calls.vendor, 1);
    assert.equal(probe.calls.save, 0);
    assert.equal(probe.calls.pointerWrites.length, 0);
    assert.deepEqual(persisted(state.brand), before);
    assert.equal(sql(
      'SELECT semrush_provisioning_status FROM brands WHERE id=%s',
      [state.brand],
    )[0][0], 'failed');
  });

  [
    ['serenity', 409, 'shared_sites_not_enabled'],
    ['sharing-rollout', 409, 'shared_sites_not_enabled'],
    ['qualification', 503, 'shared_site_qualification_unavailable', true],
    ['identity', 409, 'shared_site_not_eligible'],
  ].forEach(([mutation, expectedStatus, expectedCode, expectedRetryable]) => {
    it(`rejects final re-point after independent SQL changes ${mutation} during vendor work`, async () => {
      const state = cohort();
      vendorEffect = async () => {
        if (mutation === 'serenity') {
          sql(`UPDATE feature_flags SET flag_value=false WHERE organization_id=%s
            AND flag_name='serenity'`, [state.org]);
        } else if (mutation === 'sharing-rollout') {
          sharingRollout(state.org, false);
        } else if (mutation === 'qualification') {
          qualify(state.org, state.site, [state.owner, state.brand], 'r2');
        } else {
          sql('UPDATE brands SET semrush_sub_workspace_id=NULL WHERE id=%s', [state.owner]);
        }
      };
      const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
      assert.equal(response.status, expectedStatus, JSON.stringify(response));
      assert.equal(response.body.code, expectedCode);
      assert.equal(response.body.retryable, expectedRetryable);
      assert.equal(vendorCalls, 1);
      assert.equal(response.body.primarySiteUpdateIncomplete, true);
      assert.equal(response.body.semrushSyncPending, true);
      assert.deepEqual(persisted(state.brand), [state.oldSite, 'active', 'candidate-workspace']);
    });
  });

  [
    ['flag', 409, 'shared_sites_not_enabled'],
    ['classic', 409, 'shared_site_not_eligible'],
    ['qualification', 503, 'shared_site_qualification_unavailable', true],
    ['cross-org', 409, 'brand_site_org_mismatch'],
    ['nonmember', 403, undefined],
  ].forEach(([mutation, expectedStatus, expectedCode, expectedRetryable]) => {
    it(`rejects ${mutation} before issuing vendor preparation`, async () => {
      const state = cohort();
      if (mutation === 'flag') {
        sql(`UPDATE feature_flags SET flag_value=false WHERE organization_id=%s
          AND flag_name='serenity'`, [state.org]);
      } else if (mutation === 'classic') {
        sql('UPDATE brands SET semrush_sub_workspace_id=NULL WHERE id=%s', [state.owner]);
      } else if (mutation === 'qualification') {
        sql('UPDATE brand_primary_binding_qualifications SET revoked_at=now()');
      } else if (mutation === 'cross-org') {
        const other = sql("INSERT INTO organizations(name) VALUES ('other') RETURNING id")[0][0];
        [[state.site]] = sql(
          'INSERT INTO sites(organization_id,base_url) VALUES (%s,%s) RETURNING id',
          [other, 'https://other.example'],
        );
      } else {
        authorized = false;
      }
      const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
      assert.equal(response.status, expectedStatus, JSON.stringify(response));
      assert.equal(response.body.code, expectedCode);
      assert.equal(response.body.retryable, expectedRetryable);
      assert.equal(vendorCalls, 0);
      assert.deepEqual(persisted(state.brand), [state.oldSite, 'active', 'candidate-workspace']);
    });
  });

  it('does not let a deleted owner block an otherwise unshared re-point', async () => {
    const state = cohort();
    sql("UPDATE brands SET status='deleted' WHERE id=%s", [state.owner]);
    sql('DELETE FROM brand_primary_binding_qualifications');
    const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(persisted(state.brand)[0], state.site);
  });

  it('preserves the old binding when the authorized vendor preparation fails', async () => {
    const state = cohort();
    vendorEffect = async () => {
      throw new Error('fixture vendor unavailable');
    };
    const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
    assert.equal(response.status, 500, JSON.stringify(response.body));
    assert.equal(vendorCalls, 1);
    assert.equal(response.body.primarySiteUpdateIncomplete, true);
    assert.deepEqual(persisted(state.brand), [state.oldSite, 'active', 'candidate-workspace']);
  });

  it('reports partial preparation when actual storage fails after vendor success', async () => {
    const state = cohort();
    vendorEffect = async () => {
      sql(`CREATE FUNCTION fixture_reject_binding() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'fixture transaction cancelled' USING ERRCODE='57014'; END $$`);
      sql(`CREATE TRIGGER fixture_reject_binding BEFORE UPDATE ON brands
        FOR EACH ROW EXECUTE FUNCTION fixture_reject_binding()`);
    };
    try {
      const response = await invoke(state, 'updateBrandForOrg', { baseSiteId: state.site });
      assert.equal(response.status, 503, JSON.stringify(response.body));
      assert.equal(response.body.code, 'shared_site_admission_unavailable');
      assert.equal(response.body.retryable, true);
      assert.equal(vendorCalls, 1);
      assert.equal(response.body.primarySiteUpdateIncomplete, true);
      assert.equal(response.body.semrushSyncPending, true);
      assert.deepEqual(persisted(state.brand), [state.oldSite, 'active', 'candidate-workspace']);
    } finally {
      sql('DROP TRIGGER IF EXISTS fixture_reject_binding ON brands');
      sql('DROP FUNCTION IF EXISTS fixture_reject_binding()');
    }
  });

  it('disconnects a shared repair pointer atomically without requiring new-sharing rollout', async () => {
    const state = cohort();
    const attemptId = randomUUID();
    const jobId = randomUUID();
    sql(
      `UPDATE brands SET site_id=%s,semrush_provisioning_status='pending',
      semrush_provisioning_attempt_id=%s,semrush_provisioning_job_id=%s,
      semrush_provisioning_candidate_workspace_id='candidate-workspace' WHERE id=%s`,
      [state.site, attemptId, jobId, state.brand],
    );
    sharingRollout(state.org, false);
    const result = await brandsStorage.disconnectProvisioningPointer({
      organizationId: state.org,
      brandId: state.brand,
      attemptId,
      workspaceId: 'candidate-workspace',
      reason: 'replacement',
      postgrestClient: client,
      log,
    });
    assert.equal(result, true);
    assert.deepEqual(persisted(state.brand), [state.site, 'active', null]);
    assert.deepEqual(sql(
      `SELECT semrush_provisioning_candidate_workspace_id,
      semrush_provisioning_attempt_id,semrush_provisioning_job_id FROM brands WHERE id=%s`,
      [state.brand],
    )[0], [null, attemptId, jobId]);
  });

  ['ready', 'disconnect'].forEach((operation) => {
    it(`preserves a superseding attempt when ${operation} loses the real RPC CAS`, async () => {
      const state = cohort({ pending: true });
      const attemptId = randomUUID();
      const replacementAttempt = randomUUID();
      const pointer = operation === 'disconnect' ? 'candidate-workspace' : null;
      sql(
        `UPDATE brands SET semrush_sub_workspace_id=%s,
        semrush_provisioning_status='pending',semrush_provisioning_attempt_id=%s,
        semrush_provisioning_candidate_workspace_id='candidate-workspace' WHERE id=%s`,
        [pointer, attemptId, state.brand],
      );
      const racingClient = {
        from: client.from.bind(client),
        rpc: (name, params) => {
          sql(
            `UPDATE brands SET semrush_provisioning_attempt_id=%s,
            updated_at=updated_at+interval '1 second' WHERE id=%s`,
            [replacementAttempt, state.brand],
          );
          return client.rpc(name, params);
        },
      };
      const params = {
        organizationId: state.org,
        brandId: state.brand,
        attemptId,
        workspaceId: 'candidate-workspace',
        parentWorkspaceId: 'org-workspace',
        hasSiteAnchor: true,
        reason: 'replacement',
        environment: 'test',
        postgrestClient: racingClient,
        log,
      };
      const result = operation === 'ready'
        ? await brandsStorage.promoteProvisioningReady(params)
        : await brandsStorage.disconnectProvisioningPointer(params);
      assert.equal(result, operation === 'ready' ? 'superseded' : false);
      assert.deepEqual(persisted(state.brand), [state.site, 'pending', pointer]);
      assert.equal(sql(
        'SELECT semrush_provisioning_attempt_id FROM brands WHERE id=%s',
        [state.brand],
      )[0][0], replacementAttempt);
    });
  });
});
