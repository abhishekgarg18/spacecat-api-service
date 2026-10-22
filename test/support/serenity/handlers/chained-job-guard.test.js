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
});
