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

import { use, expect } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import { assertChainedJobStillApplies } from '../../../../src/support/serenity/handlers/chained-job-guard.js';
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';

use(sinonChai);

const BRAND_ID = 'brand-1';
const WORKSPACE_ID = 'sub-ws-1';
const ORG_ID = 'org-1';

// The real getBrandProvisioningState runs against a minimal PostgREST chain stub, so no module
// mocking is needed: `row` is the brands row, `error` a PostgREST error.
function makePostgrest({ row = null, error = null, throws = null } = {}) {
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => {
      if (throws) {
        throw throws;
      }
      return { data: row, error };
    },
  };
  return { from: () => query };
}

describe('handlers/chained-job-guard.js', () => {
  let log;

  beforeEach(() => {
    clearSerenityFlagCache();
    log = {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    };
  });

  afterEach(() => sinon.restore());

  const call = (postgrestClient) => assertChainedJobStillApplies({
    brandId: BRAND_ID,
    workspaceId: WORKSPACE_ID,
    organizationId: ORG_ID,
    postgrestClient,
    log,
    jobName: 'test-job',
  });

  const row = (status, workspaceId) => ({
    id: BRAND_ID, organization_id: ORG_ID, status, semrush_sub_workspace_id: workspaceId,
  });

  it('allows the job when the brand is live and still bound to the same workspace', async () => {
    expect(await call(makePostgrest({ row: row('active', WORKSPACE_ID) })))
      .to.deep.equal({ ok: true });
  });

  it('allows a pending brand (the normal first-market state)', async () => {
    expect(await call(makePostgrest({ row: row('pending', WORKSPACE_ID) })))
      .to.deep.equal({ ok: true });
  });

  it('stops when the pointer was CLEARED (deactivated mid-chain)', async () => {
    expect(await call(makePostgrest({ row: row('active', null) })))
      .to.deep.equal({ ok: false, reason: 'workspace-repointed-or-cleared' });
  });

  it('stops when the brand was REPOINTED to a different workspace', async () => {
    const result = await call(makePostgrest({ row: row('active', 'other-ws') }));
    expect(result).to.deep.equal({ ok: false, reason: 'workspace-repointed-or-cleared' });
    expect(log.info.firstCall.args[1]).to.include({ currentWorkspaceId: 'other-ws' });
  });

  it('stops when the brand belongs to a different organization', async () => {
    const other = { ...row('active', WORKSPACE_ID), organization_id: 'org-2' };
    expect(await call(makePostgrest({ row: other })))
      .to.deep.equal({ ok: false, reason: 'organization-mismatch' });
  });

  [['deleted', 'deleted'], ['offboarded', 'ignored']].forEach(([label, status]) => {
    it(`stops when the brand is ${label} even though the pointer still matches`, async () => {
      expect(await call(makePostgrest({ row: row(status, WORKSPACE_ID) })))
        .to.deep.equal({ ok: false, reason: 'brand-not-live' });
    });
  });

  it('stops when the brand no longer exists', async () => {
    expect(await call(makePostgrest({ row: null })))
      .to.deep.equal({ ok: false, reason: 'brand-deleted' });
  });

  it('fails CLOSED with a retryable error when the state read errors', async () => {
    let caught;
    try {
      await call(makePostgrest({ error: { message: 'blip', code: 'XX000' } }));
    } catch (e) {
      caught = e;
    }
    expect(caught.code).to.equal('RETRY_JOB');
    expect(caught.retryJob).to.equal(true);
    expect(log.warn).to.have.been.calledOnce;
  });

  it('fails closed without a log when the read throws', async () => {
    let caught;
    try {
      await assertChainedJobStillApplies({
        brandId: BRAND_ID,
        workspaceId: WORKSPACE_ID,
        postgrestClient: makePostgrest({ throws: new Error('net') }),
        jobName: 'test-job',
      });
    } catch (e) {
      caught = e;
    }
    expect(caught.code).to.equal('RETRY_JOB');
  });

  describe('current v2 bindings', () => {
    const root = '11111111-1111-4111-8111-111111111111';
    const workspace = '22222222-2222-4222-8222-222222222222';
    const second = '33333333-3333-4333-8333-333333333333';
    const project = '44444444-4444-4444-8444-444444444444';
    const brand = '55555555-5555-4555-8555-555555555555';
    let rows;
    let failure;
    let modeFailure;
    let inventoryReads;
    let status;
    let organizationId;
    let serenityV2;
    let brandWorkspaceId;
    let transport;
    let client;
    let context;

    beforeEach(() => {
      rows = [{
        brand_id: brand, semrush_workspace_id: workspace, semrush_project_id: project,
      }];
      failure = null;
      modeFailure = null;
      inventoryReads = 0;
      status = 'active';
      organizationId = ORG_ID;
      serenityV2 = true;
      brandWorkspaceId = null;
      transport = {
        listWorkspaceFamily: sinon.stub().resolves([
          { id: root, parent_id: null }, { id: workspace, parent_id: root, title: 'Target' },
          { id: second, parent_id: root, title: 'Second' },
        ]),
        getWorkspaceRole: sinon.stub().resolves({ role: 'editor' }),
      };
      client = {
        from(table) {
          const query = {
            select() { return this; },
            eq() { return this; },
            is() { return this; },
            maybeSingle: async () => ({
              data: {
                id: brand,
                organization_id: organizationId,
                status,
                semrush_sub_workspace_id: brandWorkspaceId,
              },
            }),
            then: (resolve, reject) => {
              if (table === 'feature_flags') {
                return Promise.resolve({
                  data: [{ brand_id: null, flag_value: serenityV2 }], error: modeFailure,
                }).then(resolve, reject);
              }
              inventoryReads += 1;
              return Promise.resolve({
                data: rows, count: rows.length, error: failure,
              }).then(resolve, reject);
            },
          };
          return query;
        },
      };
      context = {
        dataAccess: {
          Organization: { findById: sinon.stub().resolves({ getSemrushWorkspaceId: () => root }) },
          services: { postgrestClient: client },
        },
      };
    });

    const run = (extra = {}) => assertChainedJobStillApplies({
      brandId: brand,
      workspaceId: workspace,
      organizationId: ORG_ID,
      postgrestClient: client,
      context,
      getTransport: () => transport,
      jobName: 'v2-test',
      ...extra,
    });

    it('admits a pointerless live target among multiple workspaces and returns internal binding scope', async () => {
      rows.push({ ...rows[0], semrush_workspace_id: second, semrush_project_id: second });
      expect(await run()).to.include({ ok: true, serenityV2: true });
      expect((await run()).projectIds).to.deep.equal([project]);
    });

    it('stands down after removal, reassignment, tombstoning, root or malformed identity', async () => {
      expect((await run()).ok).to.equal(true);
      for (const replacement of [
        [], [{ ...rows[0], semrush_workspace_id: second }],
        [{ ...rows[0], deleted_at: '2026-01-01' }],
        [{ ...rows[0], semrush_workspace_id: root }],
        [{ ...rows[0], brand_id: second }], [{ ...rows[0], semrush_workspace_id: null }],
      ]) {
        rows = replacement;
        // eslint-disable-next-line no-await-in-loop
        expect(await run()).to.deep.equal({ ok: false, reason: 'project-binding-no-longer-eligible' });
      }
    });

    it('keeps lifecycle and organization checks ahead of v2 binding admission', async () => {
      status = 'deleted';
      expect(await run()).to.deep.equal({ ok: false, reason: 'brand-not-live' });
      status = 'active';
      organizationId = 'foreign-org';
      expect(await run()).to.deep.equal({ ok: false, reason: 'organization-mismatch' });
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
    });

    it('does not recreate a removed selected project while another project keeps its workspace live', async () => {
      const job = { getMetadata: () => ({ projectId: second }) };
      expect(await run({ job })).to.deep.equal({
        ok: false, reason: 'project-binding-no-longer-eligible',
      });
    });

    it('supersedes legacy markets-only activation even when an unrelated project survives', async () => {
      const job = {
        getMetadata: () => ({
          requestBody: { markets: [{ market: 'DE', languageCode: 'de' }] },
        }),
      };
      expect(await run({ job, jobType: 'serenity-activate-markets' })).to.deep.equal({
        ok: false, reason: 'legacy-activation-superseded-by-v2',
      });
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
      expect(transport.getWorkspaceRole).not.to.have.been.called;
      const result = await run({ job, jobType: 'serenity-activate-markets', log });
      expect(log.info).to.have.been.calledWith(sinon.match.string, {
        brandId: brand, jobName: 'v2-test', reason: result.reason,
      });
    });

    it('preserves canonical workspace admission for legacy activation while v1 remains active', async () => {
      serenityV2 = false;
      brandWorkspaceId = workspace;
      expect(await run({ jobType: 'serenity-activate-markets' })).to.deep.equal({ ok: true });
      brandWorkspaceId = null;
      expect(await run({ jobType: 'serenity-activate-markets' })).to.deep.equal({
        ok: false, reason: 'workspace-repointed-or-cleared',
      });
      expect(transport.listWorkspaceFamily).not.to.have.been.called;
    });

    ['current bindings', 'organization mode'].forEach((boundary) => {
      it(`retries unreadable ${boundary} four times and fails terminally on the fifth`, async () => {
        if (boundary === 'current bindings') {
          failure = { message: 'unreadable' };
        } else {
          modeFailure = { message: 'unreadable' };
        }
        let metadata = {};
        const job = {
          getMetadata: () => metadata,
          setMetadata: (value) => { metadata = value; },
          save: sinon.stub().resolves(),
        };
        for (let attempt = 1; attempt <= 4; attempt += 1) {
          // eslint-disable-next-line no-await-in-loop
          await expect(run({ job })).to.be.rejectedWith('brand state unreadable')
            .and.eventually.have.property('retryJob', true);
          expect(inventoryReads).to.equal(boundary === 'current bindings' ? attempt : 0);
        }
        await expect(run({ job })).to.be.rejectedWith('after 5 attempts')
          .and.eventually.have.property('code', 'brand_state_unreadable');
        expect(inventoryReads).to.equal(boundary === 'current bindings' ? 5 : 0);
      });
    });
  });
});
