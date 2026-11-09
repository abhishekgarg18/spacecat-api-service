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

/* eslint-disable max-len, max-statements-per-line -- compact in-memory PostgREST fake and long test titles */

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { addBindingRpc } from './serenity/handlers/provisioning-fake-postgrest.js';
import {
  PROVISIONING_CANCELLED_ERROR,
  PROVISIONING_STALE_THRESHOLD_MS,
  CANCEL_PROVISIONING_BACKOFF_MS,
  beginProvisioningAttempt,
  cancelProvisioningAttempt,
  cancelProvisioningAttemptWithRetry,
  clearAbandonedProvisioningCandidate,
  getBrandProvisioningState,
  guardAgainstConcurrentProvisioning,
  isCandidateSafeToCleanUp,
  isCandidateUnboundForCleanup,
  isProvisioningAttemptStale,
  persistProvisioningCandidate,
  promoteProvisioningFailed,
  promoteProvisioningReady,
  recordFreshBrandProvisioningStartFailure,
  rotateProvisioningAttemptForReplacement,
  disconnectProvisioningPointer,
  startProvisioningAttempt,
  updateProvisioningJobId,
} from '../../src/support/brands-storage.js';

use(chaiAsPromised);

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '99999999-9999-4999-8999-999999999999';
const BRAND = '22222222-2222-4222-8222-222222222222';
const A1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const A2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const A3 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const A4 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const PARENT = 'parent-ws';

/**
 * In-memory PostgREST fake that really evaluates the filters (eq/is/in/or) against rows, so the
 * CAS predicates are exercised for real instead of asserted as strings. Records the call log.
 */
function createFakeClient({
  brand, org = { id: ORG, semrush_workspace_id: PARENT }, extraBrands = [],
} = {}) {
  const tables = {
    brands: [...(brand ? [{ ...brand }] : []), ...extraBrands.map((r) => ({ ...r }))],
    organizations: org ? [{ ...org }] : [],
    feature_flags: [],
  };
  const calls = [];
  const failures = [];

  const matchOr = (row, expr) => expr.split(',').some((term) => {
    const [col, op, ...rest] = term.split('.');
    const val = rest.join('.');
    if (op === 'is') { return row[col] === null || row[col] === undefined; }
    // SQL semantics: `neq` never matches a NULL column.
    if (op === 'neq') { return row[col] !== null && row[col] !== undefined && String(row[col]) !== val; }
    return String(row[col]) === val;
  });

  const client = {
    tables,
    calls,
    // `op` (optional) restricts the injected failure to select/update statements.
    failNext(table, error, op) {
      failures.push({ table, error, op });
    },
    from(table) {
      const q = {
        table, op: 'select', payload: null, filters: [], limit: Infinity, count: false,
      };
      const takeFailure = (kind) => {
        const idx = failures.findIndex((f) => f.table === table
          && (!f.op || f.op === q.op || f.op === kind));
        return idx >= 0 ? failures.splice(idx, 1)[0].error : null;
      };
      const b = {
        select: (cols, opts) => { q.returning = true; q.count = opts?.count === 'exact'; return b; },
        update: (payload) => { q.op = 'update'; q.payload = payload; return b; },
        // PostgREST `eq.null` is the string "null": it never matches a NULL column (only `is.null`
        // does), so the fake must not match null either (F1 note: this was a JS `===` gap).
        eq: (c, v) => { q.filters.push((r) => v !== null && r[c] === v); return b; },
        neq: (c, v) => { q.filters.push((r) => r[c] !== v); return b; },
        is: (c, v) => { q.filters.push((r) => (r[c] ?? null) === v); return b; },
        in: (c, v) => { q.filters.push((r) => v.includes(r[c])); return b; },
        or: (expr) => { q.filters.push((r) => matchOr(r, expr)); return b; },
        limit: (n) => { q.limit = n; return b; },
        // PostgREST builders are thenable: awaiting a non-single query yields the row list
        then: (resolve, reject) => {
          calls.push({ table, op: q.op, payload: q.payload });
          const failure = takeFailure('list');
          if (failure) {
            return Promise.resolve({ data: null, error: failure }).then(resolve, reject);
          }
          const rows = tables[table].filter((r) => q.filters.every((f) => f(r))).slice(0, q.limit);
          return Promise.resolve({
            data: rows.map((r) => ({ ...r })),
            error: null,
            ...(q.count ? { count: rows.length } : {}),
          }).then(resolve, reject);
        },
        maybeSingle: async () => {
          calls.push({ table, op: q.op, payload: q.payload });
          const failure = takeFailure('single');
          if (failure) {
            return { data: null, error: failure };
          }
          const rows = tables[table].filter((r) => q.filters.every((f) => f(r)));
          if (rows.length === 0) { return { data: null, error: null }; }
          if (q.op === 'update') { Object.assign(rows[0], q.payload); }
          return { data: { ...rows[0] }, error: null };
        },
      };
      return b;
    },
  };
  return addBindingRpc(client);
}

const pendingBrand = (over = {}) => ({
  id: BRAND,
  organization_id: ORG,
  status: 'pending',
  site_id: null,
  semrush_sub_workspace_id: null,
  semrush_provisioning_status: 'pending',
  semrush_provisioning_attempt_id: A1,
  semrush_provisioning_job_id: null,
  semrush_provisioning_started_at: new Date().toISOString(),
  semrush_provisioning_candidate_workspace_id: null,
  semrush_provisioning_error: null,
  updated_at: new Date().toISOString(),
  ...over,
});

const row = (client) => client.tables.brands[0];

describe('brands-storage provisioning state machine', () => {
  describe('getBrandProvisioningState', () => {
    it('maps the row and reads the candidate column back', async () => {
      const client = createFakeClient({
        brand: pendingBrand({ semrush_provisioning_candidate_workspace_id: 'c1' }),
      });
      const state = await getBrandProvisioningState(BRAND, client);
      expect(state).to.include({
        id: BRAND,
        organizationId: ORG,
        provisioningStatus: 'pending',
        provisioningAttemptId: A1,
        provisioningCandidateWorkspaceId: 'c1',
      });
    });

    it('returns null for a missing brand and preserves the SQLSTATE on error', async () => {
      const client = createFakeClient();
      expect(await getBrandProvisioningState(BRAND, client)).to.equal(null);
      client.failNext('brands', { message: 'boom', code: '42703' });
      const err = await getBrandProvisioningState(BRAND, client).catch((e) => e);
      expect(err.code).to.equal('42703');
    });

    it('requires a postgrest client', async () => {
      await expect(getBrandProvisioningState(BRAND, null)).to.be.rejectedWith(/PostgREST client/i);
    });
  });

  describe('CAS predicates: stale attempt id, wrong status, deleted brand', () => {
    it('persistProvisioningCandidate wins once, then the .is(null) mutex rejects a second delivery', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const args = {
        brandId: BRAND, organizationId: ORG, attemptId: A1, postgrestClient: client,
      };
      expect(await persistProvisioningCandidate({ ...args, candidateWorkspaceId: 'c1' })).to.equal(true);
      expect(await persistProvisioningCandidate({ ...args, candidateWorkspaceId: 'c2' })).to.equal(false);
      expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal('c1');
      // idempotent for the SAME workspace: a redelivery re-registering c1 still wins
      expect(await persistProvisioningCandidate({ ...args, candidateWorkspaceId: 'c1' })).to.equal(true);
      for (const bad of ['', undefined, 'ws,semrush_provisioning_candidate_workspace_id.is.null', 'a b', 'x)or(y']) {
        // eslint-disable-next-line no-await-in-loop
        await expect(persistProvisioningCandidate({ ...args, candidateWorkspaceId: bad }), String(bad))
          .to.be.rejectedWith(/unexpected shape/);
      }
      expect(await persistProvisioningCandidate({
        ...args, attemptId: A2, candidateWorkspaceId: 'c3',
      })).to.equal(false);
    });

    it('F4: persistProvisioningCandidate/updateProvisioningJobId refuse a deleted/ignored brand and another org', async () => {
      const j = '33333333-3333-4333-8333-333333333333';
      const base = { brandId: BRAND, attemptId: A1 };
      /* eslint-disable no-await-in-loop */
      for (const status of ['deleted', 'ignored']) {
        const client = createFakeClient({ brand: pendingBrand({ status }) });
        expect(await persistProvisioningCandidate({
          ...base, organizationId: ORG, candidateWorkspaceId: 'c1', postgrestClient: client,
        }), `persist ${status}`).to.equal(false);
        expect(await updateProvisioningJobId({
          ...base, organizationId: ORG, jobId: j, postgrestClient: client,
        }), `job ${status}`).to.equal(false);
        expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal(null);
        expect(row(client).semrush_provisioning_job_id).to.equal(null);
      }
      /* eslint-enable no-await-in-loop */
      const other = createFakeClient({ brand: pendingBrand() });
      expect(await persistProvisioningCandidate({
        ...base, organizationId: OTHER_ORG, candidateWorkspaceId: 'c1', postgrestClient: other,
      })).to.equal(false);
      expect(await updateProvisioningJobId({
        ...base, organizationId: OTHER_ORG, jobId: j, postgrestClient: other,
      })).to.equal(false);
      // an active brand (re-provisioning) is still writable
      const active = createFakeClient({ brand: pendingBrand({ status: 'active' }) });
      expect(await persistProvisioningCandidate({
        ...base, organizationId: ORG, candidateWorkspaceId: 'c1', postgrestClient: active,
      })).to.equal(true);
    });

    it('F4: persistProvisioningCandidate/updateProvisioningJobId/promoteProvisioningFailed require organizationId', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await expect(persistProvisioningCandidate({
        brandId: BRAND, attemptId: A1, candidateWorkspaceId: 'c', postgrestClient: client,
      })).to.be.rejectedWith(/organizationId is required/);
      await expect(updateProvisioningJobId({
        brandId: BRAND, attemptId: A1, jobId: 'j', postgrestClient: client,
      })).to.be.rejectedWith(/organizationId is required/);
      await expect(promoteProvisioningFailed({
        brandId: BRAND, attemptId: A1, error: 'e', postgrestClient: client,
      })).to.be.rejectedWith(/organizationId is required/);
      expect(client.calls).to.have.length(0);
    });

    it('updateProvisioningJobId is attempt- and pending-scoped', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const j = '33333333-3333-4333-8333-333333333333';
      const a = { brandId: BRAND, organizationId: ORG, postgrestClient: client };
      expect(await updateProvisioningJobId({
        ...a, attemptId: A2, jobId: j,
      })).to.equal(false);
      expect(await updateProvisioningJobId({
        ...a, attemptId: A1, jobId: j,
      })).to.equal(true);
      expect(row(client).semrush_provisioning_job_id).to.equal(j);
      row(client).semrush_provisioning_status = 'failed';
      expect(await updateProvisioningJobId({
        ...a, attemptId: A1, jobId: j,
      })).to.equal(false);
    });

    it('promoteProvisioningFailed is attempt-, org- and pending-scoped and clears started_at', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      expect(await promoteProvisioningFailed({
        brandId: BRAND, organizationId: ORG, attemptId: A2, error: 'x', postgrestClient: client,
      })).to.equal(false);
      expect(await promoteProvisioningFailed({
        brandId: BRAND, organizationId: OTHER_ORG, attemptId: A1, error: 'x', postgrestClient: client,
      })).to.equal(false);
      expect(row(client).semrush_provisioning_status).to.equal('pending');
      expect(await promoteProvisioningFailed({
        brandId: BRAND, organizationId: ORG, attemptId: A1, error: 'creation failed', postgrestClient: client,
      })).to.equal(true);
      expect(row(client)).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_error: 'creation failed',
        semrush_provisioning_started_at: null,
      });
      expect(await promoteProvisioningFailed({
        brandId: BRAND, organizationId: ORG, attemptId: A1, error: 'again', postgrestClient: client,
      })).to.equal(false);
    });

    it('wraps PostgREST errors from the simple writers', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const fail = () => client.failNext('brands', { message: 'db down' });
      fail();
      await expect(persistProvisioningCandidate({
        brandId: BRAND, organizationId: ORG, attemptId: A1, candidateWorkspaceId: 'c', postgrestClient: client,
      })).to.be.rejectedWith('Failed to persist provisioning candidate: db down');
      fail();
      await expect(updateProvisioningJobId({
        brandId: BRAND, organizationId: ORG, attemptId: A1, jobId: 'j', postgrestClient: client,
      })).to.be.rejectedWith('Failed to update provisioning job id: db down');
      fail();
      await expect(promoteProvisioningFailed({
        brandId: BRAND, organizationId: ORG, attemptId: A1, error: 'e', postgrestClient: client,
      })).to.be.rejectedWith('Failed to promote provisioning to failed: db down');
      fail();
      await expect(cancelProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, postgrestClient: client,
      })).to.be.rejectedWith('Failed to cancel provisioning attempt: db down');
      fail();
      await expect(beginProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, attemptId: A2, postgrestClient: client,
      })).to.be.rejectedWith('Failed to begin provisioning attempt: db down');
      fail();
      await expect(recordFreshBrandProvisioningStartFailure({
        organizationId: ORG, brandId: BRAND, error: 'e', postgrestClient: client,
      })).to.be.rejectedWith('Failed to record provisioning-start failure: db down');
      fail();
      await expect(rotateProvisioningAttemptForReplacement({
        organizationId: ORG,
        brandId: BRAND,
        oldAttemptId: A1,
        newAttemptId: A2,
        replacementConsumed: false,
        postgrestClient: client,
      })).to.be.rejectedWith('Failed to rotate provisioning attempt: db down');
    });
  });

  describe('promoteProvisioningReady', () => {
    const promote = (client, over = {}) => promoteProvisioningReady({
      brandId: BRAND,
      organizationId: ORG,
      attemptId: A1,
      workspaceId: 'ws-1',
      parentWorkspaceId: PARENT,
      hasSiteAnchor: true,
      postgrestClient: client,
      ...over,
    });

    const readyBrand = (over = {}) => pendingBrand({
      semrush_provisioning_candidate_workspace_id: 'ws-1', ...over,
    });

    it('commits readiness and binding in one versioned provisioning RPC', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      const version = row(client).updated_at;
      expect(await promote(client, { environment: 'dev' })).to.equal('promoted');
      const write = client.calls.find((call) => call.name === 'wrpc_write_brand_primary_binding');
      expect(write?.params).to.include({
        p_operation: 'provision_ready', p_expected_updated_at: version, p_environment: 'dev',
      });
      expect(write.params.p_metadata).to.deep.equal({
        semrush_sub_workspace_id: 'ws-1',
        semrush_provisioning_status: 'ready',
        semrush_provisioning_started_at: null,
        semrush_provisioning_candidate_workspace_id: null,
        semrush_provisioning_error: null,
      });
    });

    it('does not directly promote when the binding RPC is unavailable', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      delete client.rpc;
      await expect(promote(client)).to.be.rejectedWith('Primary-site admission capability is unavailable');
      expect(row(client).semrush_sub_workspace_id).to.equal(null);
      expect(row(client).semrush_provisioning_status).to.equal('pending');
    });

    it('promotes, flips active, and clears the candidate and started_at', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      expect(await promote(client)).to.equal('promoted');
      expect(row(client)).to.include({
        semrush_sub_workspace_id: 'ws-1',
        semrush_provisioning_status: 'ready',
        semrush_provisioning_started_at: null,
        semrush_provisioning_candidate_workspace_id: null,
        status: 'active',
      });
    });

    it('does not touch brand status without a site anchor', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      expect(await promote(client, { hasSiteAnchor: false })).to.equal('promoted');
      expect(row(client).status).to.equal('pending');
    });

    // The pointer is WRITE-ONCE again now that the worker's abandon branch disconnects the dead
    // pointer first (disconnectProvisioningPointer, 'replacement'). Overwriting a different
    // pointer is refused, and the refusal is a distinct, alertable outcome.
    it('F1: promote refuses to overwrite a different existing pointer (pointer-refused)', async () => {
      const client = createFakeClient({
        brand: readyBrand({ semrush_sub_workspace_id: 'dead-ws' }),
      });
      expect(await promote(client)).to.equal('pointer-refused');
      expect(row(client)).to.include({
        semrush_sub_workspace_id: 'dead-ws',
        semrush_provisioning_status: 'pending',
      });
    });

    it('F1: after the dead pointer is disconnected, the replacement promotes', async () => {
      const client = createFakeClient({
        brand: readyBrand({ semrush_sub_workspace_id: 'dead-ws' }),
      });
      expect(await disconnectProvisioningPointer({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: A1,
        workspaceId: 'dead-ws',
        reason: 'replacement',
        postgrestClient: client,
      })).to.equal(true);
      // The dead pointer's candidate record is cleared too, so the replacement can persist its own.
      expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal(null);
      expect(await persistProvisioningCandidate({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: A1,
        candidateWorkspaceId: 'ws-1',
        postgrestClient: client,
      })).to.equal(true);
      expect(await promote(client)).to.equal('promoted');
      expect(row(client).semrush_sub_workspace_id).to.equal('ws-1');
    });

    it('success clears the error a previous failed attempt left behind', async () => {
      const client = createFakeClient({
        brand: readyBrand({ semrush_provisioning_error: 'previous failure' }),
      });
      expect(await promote(client)).to.equal('promoted');
      expect(row(client).semrush_provisioning_error).to.equal(null);
    });

    it('F1: re-promoting the SAME workspace (pointer already equals it) is allowed', async () => {
      const client = createFakeClient({
        brand: readyBrand({ semrush_sub_workspace_id: 'ws-1' }),
      });
      expect(await promote(client)).to.equal('promoted');
      expect(row(client).semrush_sub_workspace_id).to.equal('ws-1');
    });

    it('F1: only the workspace this row registered as its candidate can be promoted', async () => {
      const mismatch = createFakeClient({
        brand: readyBrand({ semrush_provisioning_candidate_workspace_id: 'other-ws' }),
      });
      expect(await promote(mismatch)).to.equal('superseded');
      expect(row(mismatch).semrush_sub_workspace_id).to.equal(null);
      // after a rotation the candidate is NULL: a hop still carrying the old workspace cannot
      // promote it (in PostgREST `eq` never matches NULL; the fake now models that).
      const rotated = createFakeClient({
        brand: readyBrand({ semrush_provisioning_candidate_workspace_id: null }),
      });
      expect(await promote(rotated)).to.equal('superseded');
      expect(row(rotated).semrush_provisioning_status).to.equal('pending');
    });

    it('F1: a workspace id that is not filter-safe is refused before any statement runs', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      for (const workspaceId of ['ws,semrush_sub_workspace_id.is.null', 'a b', '', undefined, 'ws)']) {
        // eslint-disable-next-line no-await-in-loop
        await expect(promote(client, { workspaceId }), String(workspaceId))
          .to.be.rejectedWith(/unexpected shape/);
      }
      expect(client.calls).to.have.length(0);
    });

    it('F12: a superseded hop stands down (false) even when the parent changed - no 409, no org read', async () => {
      const client = createFakeClient({
        brand: readyBrand({ semrush_provisioning_attempt_id: A2 }),
        org: { id: ORG, semrush_workspace_id: 'other-parent' },
      });
      expect(await promote(client)).to.equal('superseded');
      expect(client.calls.some((c) => c.table === 'organizations')).to.equal(false);
    });

    it('F2: refuses to activate over a duplicate active brand name - terminal failure, nothing bound', async () => {
      const client = createFakeClient({
        brand: readyBrand({ name: 'Acme' }),
        extraBrands: [{
          id: '44444444-4444-4444-8444-444444444444', organization_id: ORG, status: 'active', name: ' ACME ',
        }],
      });
      expect(await promote(client)).to.equal('admission-refused');
      expect(row(client)).to.include({
        semrush_provisioning_status: 'failed',
        semrush_sub_workspace_id: null,
        status: 'pending',
        semrush_provisioning_error: 'Brand activation was refused after provisioning',
      });
    });

    it('leaves qualified shared-site readiness to the pinned RPC, not the legacy diagnostic', async () => {
      const client = createFakeClient({
        brand: readyBrand({ name: 'Acme', site_id: 'site-1' }),
        extraBrands: [{
          id: '44444444-4444-4444-8444-444444444444', organization_id: ORG, status: 'active', name: 'Other', site_id: 'site-1',
        }],
      });
      client.failNext('feature_flags', { message: 'legacy diagnostic unavailable' });
      const version = row(client).updated_at;
      const sibling = { ...client.tables.brands[1] };
      expect(await promote(client, {
        environment: 'test', qualificationRevision: 'reviewed-r1', log: { warn() {}, error() {} },
      })).to.equal('promoted');
      expect(row(client)).to.include({
        semrush_provisioning_status: 'ready', semrush_sub_workspace_id: 'ws-1', status: 'active',
      });
      expect(client.tables.brands[1]).to.deep.equal(sibling);
      expect(client.calls.some((call) => call.table === 'feature_flags')).to.equal(false);
      expect(client.calls.find((call) => call.name === 'wrpc_write_brand_primary_binding').params)
        .to.include({
          p_operation: 'provision_ready',
          p_expected_updated_at: version,
          p_environment: 'test',
          p_qualification_revision: 'reviewed-r1',
        });
    });

    it('preserves the pending row when the authoritative ready RPC rejects qualification', async () => {
      const client = createFakeClient({ brand: readyBrand({ site_id: 'site-1' }) });
      const before = { ...row(client) };
      client.failNext('brands', {
        code: 'PT503', message: 'shared_site_qualification_unavailable',
      }, 'update');
      await expect(promote(client, {
        environment: 'test', qualificationRevision: 'reviewed-r1', log: { warn() {}, error() {} },
      })).to.be.rejected.and.eventually.include({
        code: 'shared_site_qualification_unavailable', status: 503,
      });
      expect(row(client)).to.deep.equal(before);
      expect(client.calls.find((call) => call.name === 'wrpc_write_brand_primary_binding').params)
        .to.include({ p_operation: 'provision_ready', p_qualification_revision: 'reviewed-r1' });
    });

    it('F2: the asserts run only on the path that flips the brand active', async () => {
      const dup = [{
        id: '44444444-4444-4444-8444-444444444444', organization_id: ORG, status: 'active', name: 'acme',
      }];
      const noAnchor = createFakeClient({ brand: readyBrand({ name: 'Acme' }), extraBrands: dup });
      expect(await promote(noAnchor, { hasSiteAnchor: false })).to.equal('promoted');
      const alreadyActive = createFakeClient({
        brand: readyBrand({ name: 'Acme', status: 'active' }), extraBrands: dup,
      });
      expect(await promote(alreadyActive)).to.equal('promoted');
    });

    it('F2: a transient (status-less) admission read error is rethrown and leaves the attempt pending', async () => {
      const client = createFakeClient({
        brand: readyBrand({ name: 'Acme' }),
        extraBrands: [{
          id: '44444444-4444-4444-8444-444444444444', organization_id: ORG, status: 'active', name: 'zzz',
        }],
      });
      client.failNext('brands', { message: 'scan down' }, 'list');
      await expect(promote(client)).to.be.rejectedWith(/duplicate active brand/);
      expect(row(client).semrush_provisioning_status).to.equal('pending');
    });

    it('surfaces an ownership read error', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      client.failNext('brands', { message: 'own down' }, 'single');
      await expect(promote(client)).to.be.rejectedWith('Failed to verify provisioning attempt ownership: own down');
    });

    it('stale attempt id is a no-op', async () => {
      const client = createFakeClient({ brand: pendingBrand({ semrush_provisioning_attempt_id: A2 }) });
      expect(await promote(client)).to.equal('superseded');
      expect(row(client).semrush_sub_workspace_id).to.equal(null);
    });

    ['ready', 'disconnect'].forEach((operation) => {
      it(`stands down when ${operation} loses its exact-version RPC race`, async () => {
        const pointer = operation === 'disconnect' ? 'dead-ws' : null;
        const client = createFakeClient({
          brand: readyBrand({ semrush_sub_workspace_id: pointer }),
        });
        client.rpc = () => {
          row(client).semrush_provisioning_attempt_id = A2;
          return {
            select: () => ({
              maybeSingle: async () => ({
                data: null, error: { code: 'PT409', message: 'brand_binding_changed' },
              }),
            }),
          };
        };
        const result = operation === 'ready' ? await promote(client)
          : await disconnectProvisioningPointer({
            brandId: BRAND,
            organizationId: ORG,
            attemptId: A1,
            workspaceId: pointer,
            reason: 'replacement',
            postgrestClient: client,
          });
        expect(result).to.equal(operation === 'ready' ? 'superseded' : false);
        expect(row(client)).to.include({
          semrush_provisioning_attempt_id: A2,
          semrush_provisioning_status: 'pending',
          semrush_sub_workspace_id: pointer,
        });
      });
    });

    it('refuses a non-pending provisioning status (e.g. cancelled)', async () => {
      const client = createFakeClient({ brand: pendingBrand({ semrush_provisioning_status: 'failed' }) });
      expect(await promote(client)).to.equal('superseded');
    });

    it('R1-F3: never resurrects a deleted/ignored brand', async () => {
      const client = createFakeClient({ brand: pendingBrand({ status: 'deleted' }) });
      expect(await promote(client)).to.equal('superseded');
      row(client).status = 'ignored';
      expect(await promote(client)).to.equal('superseded');
      expect(row(client).semrush_sub_workspace_id).to.equal(null);
    });

    it('ownership: a brand in another org is not promoted', async () => {
      const client = createFakeClient({ brand: pendingBrand({ organization_id: OTHER_ORG }) });
      expect(await promote(client)).to.equal('superseded');
    });

    it('GAP 5: parent mismatch throws a typed 409 and writes nothing', async () => {
      const client = createFakeClient({
        brand: pendingBrand(),
        org: { id: ORG, semrush_workspace_id: 'other-parent' },
      });
      const err = await promote(client).catch((e) => e);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('semrushParentMismatch');
      expect(row(client).semrush_provisioning_status).to.equal('pending');
      expect(client.calls.some((c) => c.table === 'brands' && c.op === 'update')).to.equal(false);
    });

    it('GAP 5: a missing org / org without parent is a mismatch', async () => {
      const client = createFakeClient({ brand: pendingBrand(), org: null });
      await expect(promote(client)).to.be.rejectedWith(/parent workspace changed/);
    });

    it('requires organizationId and parentWorkspaceId', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await expect(promote(client, { parentWorkspaceId: '' })).to.be.rejectedWith(/required/);
      await expect(promote(client, { organizationId: undefined })).to.be.rejectedWith(/required/);
    });

    it('surfaces org read errors', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      client.failNext('organizations', { message: 'org down' });
      await expect(promote(client)).to.be.rejectedWith('Failed to verify organization parent workspace: org down');
    });

    it('R1-F5: 23514 on the site CHECK becomes a typed 400', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      client.failNext('brands', {
        code: '23514',
        message: 'violates check constraint "chk_active_brand_has_site_id"',
      }, 'update');
      const err = await promote(client).catch((e) => e);
      expect(err.status).to.equal(400);
      expect(err.message).to.match(/base site URL/);
    });

    it('23505 on the workspace pointer becomes a 409', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      client.failNext('brands', {
        code: '23505',
        message: 'duplicate key value violates unique constraint "semrush_sub_workspace_id"',
      }, 'update');
      const err = await promote(client).catch((e) => e);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('semrush_workspace_id_conflict');
    });

    it('wraps any other write error', async () => {
      const client = createFakeClient({ brand: readyBrand() });
      client.failNext('brands', { code: '23514', message: 'other check' }, 'update');
      await expect(promote(client)).to.be.rejectedWith('Failed to promote provisioning to ready: other check');
    });
  });

  describe('cancelProvisioningAttempt (R2-F3)', () => {
    it('cancels a pending attempt of the org and stops later promotion', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      expect(await cancelProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, postgrestClient: client,
      })).to.equal(true);
      expect(row(client)).to.include({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_error: PROVISIONING_CANCELLED_ERROR,
        semrush_provisioning_started_at: null,
      });
      expect(await promoteProvisioningReady({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: A1,
        workspaceId: 'ws',
        parentWorkspaceId: PARENT,
        hasSiteAnchor: true,
        postgrestClient: client,
      })).to.equal('superseded');
    });

    it('is org-scoped and pending-only', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      expect(await cancelProvisioningAttempt({
        organizationId: OTHER_ORG, brandId: BRAND, postgrestClient: client,
      })).to.equal(false);
      row(client).semrush_provisioning_status = 'ready';
      expect(await cancelProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, postgrestClient: client,
      })).to.equal(false);
      expect(row(client).semrush_provisioning_status).to.equal('ready');
    });
  });

  describe('beginProvisioningAttempt', () => {
    const begin = (client, over = {}) => beginProvisioningAttempt({
      organizationId: ORG, brandId: BRAND, attemptId: A2, postgrestClient: client, ...over,
    });

    it('mints a fresh attempt from failed, keeping the last error and leaving the candidate for hop 0 to drain', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_status: 'failed',
          semrush_provisioning_candidate_workspace_id: 'dead',
          semrush_provisioning_error: 'old',
          semrush_provisioning_job_id: '44444444-4444-4444-8444-444444444444',
          semrush_provisioning_started_at: null,
        }),
      });
      expect(await begin(client)).to.equal(true);
      expect(row(client)).to.include({
        semrush_provisioning_status: 'pending',
        semrush_provisioning_attempt_id: A2,
        semrush_provisioning_candidate_workspace_id: 'dead',
        semrush_provisioning_error: 'old',
        semrush_provisioning_job_id: null,
      });
      expect(Date.parse(row(client).semrush_provisioning_started_at)).to.be.a('number').and.not.NaN;
    });

    it('accepts null and ready provisioning status on pending/active brands', async () => {
      for (const [ps, st] of [[null, 'pending'], ['ready', 'active']]) {
        const client = createFakeClient({
          brand: pendingBrand({ semrush_provisioning_status: ps, status: st }),
        });
        // eslint-disable-next-line no-await-in-loop
        expect(await begin(client)).to.equal(true);
      }
    });

    it('refuses a pending row, a deleted brand and another org', async () => {
      expect(await begin(createFakeClient({ brand: pendingBrand() }))).to.equal(false);
      expect(await begin(createFakeClient({
        brand: pendingBrand({ status: 'deleted', semrush_provisioning_status: null }),
      }))).to.equal(false);
      expect(await begin(createFakeClient({
        brand: pendingBrand({ semrush_provisioning_status: null }),
      }), { organizationId: OTHER_ORG })).to.equal(false);
    });
  });

  describe('recordFreshBrandProvisioningStartFailure', () => {
    it('only marks a row that has no provisioning status', async () => {
      const client = createFakeClient({ brand: pendingBrand({ semrush_provisioning_status: null }) });
      const args = {
        organizationId: ORG, brandId: BRAND, error: 'start failed', postgrestClient: client,
      };
      expect(await recordFreshBrandProvisioningStartFailure(args)).to.equal(true);
      expect(row(client).semrush_provisioning_error).to.equal('start failed');
      expect(await recordFreshBrandProvisioningStartFailure(args)).to.equal(false);
    });
  });

  describe('isProvisioningAttemptStale (R1-F11, R2-N7)', () => {
    const now = Date.parse('2026-01-01T01:00:00Z');
    const ago = (ms) => new Date(now - ms).toISOString();

    it('is fresh under the threshold and stale at/over it', () => {
      expect(isProvisioningAttemptStale({ startedAt: ago(1000), now })).to.equal(false);
      expect(isProvisioningAttemptStale({
        startedAt: ago(PROVISIONING_STALE_THRESHOLD_MS), now,
      })).to.equal(true);
    });

    it('measures from started_at, not updated_at', () => {
      expect(isProvisioningAttemptStale({
        startedAt: ago(PROVISIONING_STALE_THRESHOLD_MS + 1), updatedAt: ago(0), now,
      })).to.equal(true);
    });

    it('falls back to updated_at only when started_at is null/undefined', () => {
      expect(isProvisioningAttemptStale({ startedAt: null, updatedAt: ago(0), now })).to.equal(false);
      expect(isProvisioningAttemptStale({ updatedAt: ago(PROVISIONING_STALE_THRESHOLD_MS), now })).to.equal(true);
    });

    it('R2-N7: unparseable / missing timestamps are stale (reclaimable), never fresh forever', () => {
      expect(isProvisioningAttemptStale({ startedAt: 'garbage', now })).to.equal(true);
      expect(isProvisioningAttemptStale({ now })).to.equal(true);
      expect(isProvisioningAttemptStale({ startedAt: {}, updatedAt: ago(0), now })).to.equal(true);
    });

    it('a far-future timestamp is stale, small clock skew is fresh', () => {
      expect(isProvisioningAttemptStale({
        startedAt: new Date(now + PROVISIONING_STALE_THRESHOLD_MS + 1000).toISOString(), now,
      })).to.equal(true);
      expect(isProvisioningAttemptStale({
        startedAt: new Date(now + 5000).toISOString(), now,
      })).to.equal(false);
    });

    it('defaults now to the clock', () => {
      expect(isProvisioningAttemptStale({ startedAt: new Date().toISOString() })).to.equal(false);
    });
  });

  describe('guardAgainstConcurrentProvisioning', () => {
    const warns = [];
    const log = { warn: (...a) => warns.push(a) };

    it('F14: SQLSTATE 42703 is NOT degraded any more - fails closed like begin, preserving the code', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      client.failNext('brands', { code: '42703', message: 'column does not exist' });
      const err = await guardAgainstConcurrentProvisioning(BRAND, client, log, ORG).catch((e) => e);
      expect(err.code).to.equal('42703');
    });

    it('R1-F1: fails closed on any other error, preserving the SQLSTATE', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      client.failNext('brands', { code: '57014', message: 'statement timeout' });
      const err = await guardAgainstConcurrentProvisioning(BRAND, client, log, ORG).catch((e) => e);
      expect(err.code).to.equal('57014');
      client.failNext('brands', { message: 'no code' });
      await expect(guardAgainstConcurrentProvisioning(BRAND, client, log, ORG)).to.be.rejected;
    });

    it('F13: organizationId is required', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await expect(guardAgainstConcurrentProvisioning(BRAND, client, log))
        .to.be.rejectedWith(/organizationId is required/);
    });

    it('F13: another org\'s brand is a no-op and is never reconciled', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_started_at: new Date(Date.now() - 2 * PROVISIONING_STALE_THRESHOLD_MS).toISOString(),
        }),
      });
      await guardAgainstConcurrentProvisioning(BRAND, client, log, 'other-org');
      expect(row(client).semrush_provisioning_status).to.equal('pending');
      expect(client.calls.every((c) => c.op === 'select')).to.equal(true);
    });

    it('F13: a reconcile that loses the CAS is logged, not ignored', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_started_at: new Date(Date.now() - 2 * PROVISIONING_STALE_THRESHOLD_MS).toISOString(),
        }),
      });
      const origFrom = client.from.bind(client);
      let first = true;
      client.from = (t) => {
        const b = origFrom(t);
        const upd = b.update;
        b.update = (p) => {
          if (first) { first = false; client.tables.brands[0].semrush_provisioning_attempt_id = A3; }
          return upd(p);
        };
        return b;
      };
      const warnings = [];
      await guardAgainstConcurrentProvisioning(BRAND, client, { warn: (m) => warnings.push(m) }, ORG);
      expect(warnings.some((m) => /matched no row/i.test(m))).to.equal(true);
      expect(row(client).semrush_provisioning_status).to.equal('pending');
    });

    it('no-ops for a missing brand and for non-pending states', async () => {
      await guardAgainstConcurrentProvisioning(BRAND, createFakeClient(), log, ORG);
      for (const ps of [null, 'ready', 'failed']) {
        const client = createFakeClient({ brand: pendingBrand({ semrush_provisioning_status: ps }) });
        // eslint-disable-next-line no-await-in-loop
        await guardAgainstConcurrentProvisioning(BRAND, client, log, ORG);
        expect(client.calls.every((c) => c.op === 'select')).to.equal(true);
      }
    });

    it('rejects a fresh pending attempt with a typed 409', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const err = await guardAgainstConcurrentProvisioning(BRAND, client, log, ORG).catch((e) => e);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('semrushProvisioningInProgress');
    });

    it('reconciles a stale attempt to failed using the freshly read attempt id', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_started_at: new Date(Date.now() - 2 * PROVISIONING_STALE_THRESHOLD_MS).toISOString(),
        }),
      });
      await guardAgainstConcurrentProvisioning(BRAND, client, log, ORG);
      expect(row(client).semrush_provisioning_status).to.equal('failed');
      expect(row(client).semrush_provisioning_error).to.match(/went stale/);
    });

    it('R2-N7: an unparseable started_at is reclaimed, not fresh forever', async () => {
      const client = createFakeClient({
        brand: pendingBrand({ semrush_provisioning_started_at: 'not-a-date' }),
      });
      await guardAgainstConcurrentProvisioning(BRAND, client, log, ORG);
      expect(row(client).semrush_provisioning_status).to.equal('failed');
    });
  });

  describe('startProvisioningAttempt (guard before begin)', () => {
    const start = (client, attemptId = A2) => startProvisioningAttempt({
      organizationId: ORG, brandId: BRAND, attemptId, postgrestClient: client,
    });

    it('runs the guard read BEFORE the begin write', async () => {
      const client = createFakeClient({
        brand: pendingBrand({ semrush_provisioning_status: 'failed' }),
      });
      await start(client);
      expect(client.calls.map((c) => c.op)).to.deep.equal(['select', 'update', 'select']);
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A2);
    });

    it('key + different-name-match path: the 2nd retry is rejected by the guard and never begins', async () => {
      const client = createFakeClient({
        brand: pendingBrand({ semrush_provisioning_status: null, semrush_provisioning_attempt_id: null }),
      });
      await start(client, A1); // first request mints the attempt
      const callsAfterFirst = client.calls.length;
      const err = await start(client, A3).catch((e) => e);
      expect(err.code).to.equal('semrushProvisioningInProgress');
      // only the guard read happened; no begin write, attempt id unchanged
      expect(client.calls.slice(callsAfterFirst).map((c) => c.op)).to.deep.equal(['select']);
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A1);
    });

    it('a Retry after a terminal failure mints a NEW attempt; the stale candidate must be drained before the new one persists', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_status: 'failed',
          semrush_provisioning_candidate_workspace_id: 'dead',
        }),
      });
      const started = await start(client, A3);
      expect(started).to.deep.equal({ staleCandidateWorkspaceId: 'dead' });
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A3);
      expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal('dead');
      const args = {
        brandId: BRAND, organizationId: ORG, attemptId: A3, postgrestClient: client,
      };
      // without the drain the new attempt can never persist its own candidate
      expect(await persistProvisioningCandidate({ ...args, candidateWorkspaceId: 'fresh' })).to.equal(false);
      expect(await clearAbandonedProvisioningCandidate({ ...args, staleCandidateWorkspaceId: 'dead' })).to.equal(true);
      expect(await persistProvisioningCandidate({ ...args, candidateWorkspaceId: 'fresh' })).to.equal(true);
      expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal('fresh');
    });

    it('reports no stale candidate when the previous attempt left none', async () => {
      const client = createFakeClient({ brand: pendingBrand({ semrush_provisioning_status: 'failed' }) });
      expect(await start(client, A3)).to.deep.equal({ staleCandidateWorkspaceId: null });
    });

    it('a redelivered first hop drains the id begin captured, never its sibling\'s fresh candidate', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_status: 'failed',
          semrush_provisioning_candidate_workspace_id: 'dead',
        }),
      });
      const { staleCandidateWorkspaceId } = await start(client, A3);
      const args = {
        brandId: BRAND, organizationId: ORG, attemptId: A3, postgrestClient: client,
      };
      // delivery 1 drains and persists; delivery 2 (same metadata) drains late
      await clearAbandonedProvisioningCandidate({ ...args, staleCandidateWorkspaceId });
      await persistProvisioningCandidate({ ...args, candidateWorkspaceId: 'sibling-ws' });
      expect(await clearAbandonedProvisioningCandidate({ ...args, staleCandidateWorkspaceId }))
        .to.equal(false);
      expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal('sibling-ws');
    });

    it('the superseded attempt cannot empty the stale workspace until the drain; afterwards the new attempt may', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_status: 'failed',
          semrush_provisioning_attempt_id: A1,
          semrush_provisioning_candidate_workspace_id: 'dead',
        }),
      });
      await start(client, A3);
      const probe = (attemptId) => isCandidateSafeToCleanUp({
        brandId: BRAND, attemptId, workspaceId: 'dead', postgrestClient: client,
      });
      expect(await probe(A1)).to.equal(false);
      await clearAbandonedProvisioningCandidate({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: A3,
        staleCandidateWorkspaceId: 'dead',
        postgrestClient: client,
      });
      expect(await probe(A3)).to.equal(true);
    });

    describe('clearAbandonedProvisioningCandidate', () => {
      const clear = (client, over = {}) => clearAbandonedProvisioningCandidate({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: A1,
        staleCandidateWorkspaceId: 'stale',
        postgrestClient: client,
        ...over,
      });
      const withStale = (over = {}) => createFakeClient({
        brand: pendingBrand({ semrush_provisioning_candidate_workspace_id: 'stale', ...over }),
      });

      it('clears exactly the stale candidate', async () => {
        const client = withStale();
        expect(await clear(client)).to.equal(true);
        expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal(null);
      });

      it('never wipes a candidate a sibling delivery already persisted (value-scoped)', async () => {
        const client = withStale({ semrush_provisioning_candidate_workspace_id: 'sibling-ws' });
        expect(await clear(client)).to.equal(false);
        expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal('sibling-ws');
      });

      it('is a no-op for a superseded attempt, a non-pending attempt, a deleted brand or another org', async () => {
        for (const [over, opts] of [
          [{ semrush_provisioning_attempt_id: A2 }, {}],
          [{ semrush_provisioning_status: 'failed' }, {}],
          [{ status: 'deleted' }, {}],
          [{}, { organizationId: OTHER_ORG }],
        ]) {
          const client = withStale(over);
          // eslint-disable-next-line no-await-in-loop
          expect(await clear(client, opts), JSON.stringify([over, opts])).to.equal(false);
          expect(row(client).semrush_provisioning_candidate_workspace_id).to.equal('stale');
        }
      });

      it('requires an organization and a stale id, and surfaces a database error', async () => {
        await expect(clear(withStale(), { organizationId: undefined })).to.be.rejectedWith(/organizationId is required/);
        await expect(clear(withStale(), { staleCandidateWorkspaceId: '' })).to.be.rejectedWith(/staleCandidateWorkspaceId is required/);
        const client = withStale();
        client.failNext('brands', { message: 'db down' }, 'update');
        await expect(clear(client)).to.be.rejectedWith('Failed to clear abandoned provisioning candidate: db down');
      });
    });

    it('404 when the brand is missing, in another org, or not pending/active', async () => {
      await expect(start(createFakeClient())).to.be.rejectedWith('Brand not found');
      await expect(start(createFakeClient({
        brand: pendingBrand({ organization_id: OTHER_ORG, semrush_provisioning_status: null }),
      }))).to.be.rejectedWith('Brand not found');
      const err = await start(createFakeClient({
        brand: pendingBrand({ status: 'deleted', semrush_provisioning_status: 'failed' }),
      })).catch((e) => e);
      expect(err.status).to.equal(404);
    });

    it('409 when begin loses a race to a concurrent attempt', async () => {
      const client = createFakeClient({
        brand: pendingBrand({ semrush_provisioning_status: 'failed' }),
      });
      const origFrom = client.from.bind(client);
      let reads = 0;
      client.from = (t) => {
        const b = origFrom(t);
        const orig = b.maybeSingle;
        b.maybeSingle = async () => {
          reads += 1;
          if (reads === 1) {
            const res = await orig(); // guard read sees `failed`
            // a concurrent request wins the begin before ours
            Object.assign(row(client), {
              semrush_provisioning_status: 'pending', semrush_provisioning_attempt_id: A3,
            });
            return res;
          }
          return orig();
        };
        return b;
      };
      const err = await start(client).catch((e) => e);
      expect(err.code).to.equal('semrushProvisioningInProgress');
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A3);
    });
  });

  describe('disconnectProvisioningPointer (§3b)', () => {
    const disconnect = (client, over = {}) => disconnectProvisioningPointer({
      brandId: BRAND,
      organizationId: ORG,
      attemptId: A1,
      workspaceId: 'dead-ws',
      reason: 'replacement',
      postgrestClient: client,
      ...over,
    });
    const bound = (over = {}) => createFakeClient({
      brand: pendingBrand({ semrush_sub_workspace_id: 'dead-ws', ...over }),
    });

    it('disconnects pointer and candidate through the exact-version RPC without changing lifecycle', async () => {
      const client = bound({ semrush_provisioning_candidate_workspace_id: 'dead-ws' });
      const version = row(client).updated_at;
      expect(await disconnect(client)).to.equal(true);
      const write = client.calls.find((call) => call.name === 'wrpc_write_brand_primary_binding');
      expect(write?.params).to.include({
        p_operation: 'provision_disconnect', p_expected_updated_at: version, p_status: 'pending',
      });
      expect(write.params.p_metadata).to.deep.equal({
        semrush_sub_workspace_id: null, semrush_provisioning_candidate_workspace_id: null,
      });
    });

    it('replacement: clears only the pointer and leaves the attempt pending', async () => {
      const client = bound();
      expect(await disconnect(client)).to.equal(true);
      expect(row(client)).to.include({
        semrush_sub_workspace_id: null,
        semrush_provisioning_status: 'pending',
        semrush_provisioning_attempt_id: A1,
        status: 'pending',
      });
    });

    // Cross-repo contract. project-elmo-ui/src/utils/brandProvisioningState.ts
    // `isProvisioningCancelled()` matches this WHOLE sentence (trimmed, case-insensitive) in
    // `semrushProvisioningError` to tell a cancellation from a setup failure. The UI's own copy is
    // a literal, so this is the only end that detects drift: rewording it here silently makes the
    // dashboard paint a cancellation as a failure. Change the UI matcher in the same release.
    it('keeps the exact sentence the elmo dashboard matches to detect a cancellation', () => {
      expect(PROVISIONING_CANCELLED_ERROR).to.equal(
        'Brand was deleted or deactivated while a provisioning attempt was in flight; '
        + 'the attempt was cancelled',
      );
    });

    it('refuses a request-time "repair" disconnect: failed status never proves the pointer is dead', async () => {
      const client = bound({ status: 'pending' });
      await expect(disconnect(client, { reason: 'repair' }))
        .to.be.rejectedWith('Unknown disconnect reason: repair');
      expect(row(client).semrush_sub_workspace_id).to.not.equal(null);
    });

    it('is a no-op for a different pointer, superseded attempt, non-pending attempt, deleted brand or another org', async () => {
      for (const [over, opts] of [
        [{ semrush_sub_workspace_id: 'other-ws' }, {}],
        [{ semrush_provisioning_attempt_id: A2 }, {}],
        [{ semrush_provisioning_status: 'ready' }, {}],
        [{ status: 'deleted' }, {}],
        [{}, { organizationId: OTHER_ORG }],
      ]) {
        const client = bound(over);
        // eslint-disable-next-line no-await-in-loop
        expect(await disconnect(client, opts)).to.equal(false);
        expect(row(client).semrush_sub_workspace_id).to.equal(over.semrush_sub_workspace_id ?? 'dead-ws');
      }
    });

    it('two concurrent deliveries: exactly one wins', async () => {
      const client = bound();
      const results = await Promise.all([disconnect(client), disconnect(client)]);
      expect(results.filter(Boolean)).to.have.length(1);
    });

    it('refuses an unsafe workspace id, an unknown reason, a missing org, and surfaces database errors', async () => {
      const client = bound();
      await expect(disconnect(client, { workspaceId: 'x,id.not.is.null' })).to.be.rejectedWith(/unexpected shape/);
      await expect(disconnect(client, { reason: 'other' })).to.be.rejectedWith(/Unknown disconnect reason/);
      await expect(disconnect(client, { organizationId: undefined })).to.be.rejectedWith(/organizationId is required/);
      client.failNext('brands', { message: 'boom' });
      await expect(disconnect(client)).to.be.rejectedWith('Primary-site admission is temporarily unavailable');
    });
  });

  describe('rotateProvisioningAttemptForReplacement (GAP 1+2)', () => {
    const rotate = (client, over = {}) => rotateProvisioningAttemptForReplacement({
      organizationId: ORG,
      brandId: BRAND,
      oldAttemptId: A1,
      newAttemptId: A2,
      replacementConsumed: false,
      postgrestClient: client,
      ...over,
    });

    it('persisted budget: the first rotation spends it, a second from the rotated attempt is refused, a fresh Retry attempt gets a new one', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      expect(await rotate(client)).to.equal(true);
      expect(row(client).semrush_provisioning_replacement_attempt_id).to.equal(A2);
      // a reconstructed job with NO replacementConsumed flag cannot spend it again
      expect(await rotate(client, { oldAttemptId: A2, newAttemptId: A3 })).to.equal(false);
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A2);
      // a Retry mints a new attempt id (begin), so replacement_attempt_id != current again
      Object.assign(row(client), { semrush_provisioning_attempt_id: A3 });
      expect(await rotate(client, { oldAttemptId: A3, newAttemptId: A4 })).to.equal(true);
    });

    it('refuses an unsafe oldAttemptId before it reaches the filter string', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await expect(rotate(client, { oldAttemptId: 'x,id.not.is.null' })).to.be.rejectedWith(/unexpected shape/);
    });

    it('rotates the attempt id, clears candidate/job id and leaves started_at (operation clock) alone', async () => {
      const started = new Date(Date.now() - 60000).toISOString();
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_started_at: started,
          semrush_provisioning_candidate_workspace_id: 'c1',
          semrush_provisioning_job_id: '55555555-5555-4555-8555-555555555555',
        }),
      });
      expect(await rotate(client)).to.equal(true);
      expect(row(client)).to.include({
        semrush_provisioning_attempt_id: A2,
        semrush_provisioning_candidate_workspace_id: null,
        semrush_provisioning_job_id: null,
        semrush_provisioning_status: 'pending',
        semrush_provisioning_started_at: started,
      });
    });

    it('refuses to rotate a soft-deleted brand whose cancel was lost (provisioning still pending)', async () => {
      const client = createFakeClient({ brand: pendingBrand({ status: 'deleted' }) });
      expect(await rotate(client)).to.equal(false);
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A1);
      const ignored = createFakeClient({ brand: pendingBrand({ status: 'ignored' }) });
      expect(await rotate(ignored)).to.equal(false);
      expect(row(ignored).semrush_provisioning_attempt_id).to.equal(A1);
    });

    it('two concurrent deliveries of the rotating hop: exactly one wins', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      expect(await rotate(client)).to.equal(true);
      expect(await rotate(client, { newAttemptId: A3 })).to.equal(false);
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A2);
    });

    it('redelivery of an EARLIER hop (old attempt id) fails every write after the rotation', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await rotate(client);
      const old = {
        brandId: BRAND, organizationId: ORG, attemptId: A1, postgrestClient: client,
      };
      expect(await persistProvisioningCandidate({ ...old, candidateWorkspaceId: 'zz' })).to.equal(false);
      expect(await updateProvisioningJobId({
        ...old, jobId: '66666666-6666-4666-8666-666666666666',
      })).to.equal(false);
      expect(await promoteProvisioningFailed({ ...old, error: 'x' })).to.equal(false);
      expect(await promoteProvisioningReady({
        ...old,
        organizationId: ORG,
        workspaceId: 'dead',
        parentWorkspaceId: PARENT,
        hasSiteAnchor: true,
      })).to.equal('superseded');
      expect(await rotate(client, { newAttemptId: A3 })).to.equal(false);
      expect(row(client)).to.include({
        semrush_provisioning_attempt_id: A2,
        semrush_provisioning_status: 'pending',
        semrush_sub_workspace_id: null,
      });
    });

    it('the rotated attempt can persist its replacement and promote (promotion key is the new id)', async () => {
      const client = createFakeClient({ brand: pendingBrand({ semrush_provisioning_candidate_workspace_id: 'c1' }) });
      await rotate(client);
      const mine = {
        brandId: BRAND, organizationId: ORG, attemptId: A2, postgrestClient: client,
      };
      expect(await persistProvisioningCandidate({ ...mine, candidateWorkspaceId: 'c2' })).to.equal(true);
      expect(await updateProvisioningJobId({
        ...mine, jobId: '77777777-7777-4777-8777-777777777777',
      })).to.equal(true);
      expect(await promoteProvisioningReady({
        ...mine,
        organizationId: ORG,
        workspaceId: 'c2',
        parentWorkspaceId: PARENT,
        hasSiteAnchor: true,
      })).to.equal('promoted');
      expect(row(client).semrush_sub_workspace_id).to.equal('c2');
    });

    it('a cancelled/deleted attempt cannot be rotated: no replacement shell for a cancelled brand', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await cancelProvisioningAttempt({ organizationId: ORG, brandId: BRAND, postgrestClient: client });
      expect(await rotate(client)).to.equal(false);
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A1);
    });

    it('another org cannot rotate', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      expect(await rotate(client, { organizationId: OTHER_ORG })).to.equal(false);
    });

    it('refuses when the budget is already consumed (the hop metadata flag)', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await expect(rotate(client, { replacementConsumed: true })).to.be.rejectedWith(/already spent/);
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A1);
    });

    it('a user Retry after exhaustion is a NEW attempt and is not budget-limited by the old one', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await rotate(client);
      await promoteProvisioningFailed({
        brandId: BRAND, organizationId: ORG, attemptId: A2, error: 'creation failed', postgrestClient: client,
      });
      await startProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, attemptId: A3, postgrestClient: client,
      });
      // fresh attempt: the caller's metadata carries no replacementConsumed, so it may rotate once
      expect(await rotate(client, { oldAttemptId: A3, newAttemptId: A1 })).to.equal(true);
    });

    it('requires a postgrest client', async () => {
      await expect(rotateProvisioningAttemptForReplacement({
        organizationId: ORG, brandId: BRAND, oldAttemptId: A1, newAttemptId: A2,
      })).to.be.rejectedWith(/PostgREST client/i);
    });
  });

  describe('replacement ordering: rotate -> allocate -> persist -> enqueue (fault injection)', () => {
    // Models the worker's replacement step with the REAL storage functions; `failAt` throws at
    // the named step. `world` counts upstream shells and queued hops so fan-out is observable.
    async function replacementHop(client, world, meta, failAt) {
      const step = (name) => {
        if (failAt === name) { throw new Error(`injected:${name}`); }
      };
      const newAttemptId = world.nextId();
      const rotated = await rotateProvisioningAttemptForReplacement({
        organizationId: ORG,
        brandId: BRAND,
        oldAttemptId: meta.attemptId,
        newAttemptId,
        replacementConsumed: meta.replacementConsumed,
        postgrestClient: client,
      });
      if (!rotated) { return 'stood-down'; }
      step('after-rotate');
      world.shells.push(`shell-${world.shells.length + 1}`);
      const shell = world.shells[world.shells.length - 1];
      step('after-allocate');
      // every write from here on uses the NEW attempt id
      const persisted = await persistProvisioningCandidate({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: newAttemptId,
        candidateWorkspaceId: shell,
        postgrestClient: client,
      });
      expect(persisted).to.equal(true);
      step('after-persist');
      world.queue.push({ attemptId: newAttemptId, replacementConsumed: true, candidate: shell });
      step('after-enqueue');
      expect(await updateProvisioningJobId({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: newAttemptId,
        jobId: '88888888-8888-4888-8888-888888888888',
        postgrestClient: client,
      })).to.equal(true);
      return 'requeued';
    }

    const newWorld = () => {
      const ids = [A2, A3, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'];
      return { shells: [], queue: [], nextId: () => ids.shift() };
    };

    it('happy path spends the budget once and the consumed hop cannot spend it again', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const world = newWorld();
      expect(await replacementHop(client, world, { attemptId: A1, replacementConsumed: false })).to.equal('requeued');
      expect(world.shells).to.have.length(1);
      await expect(replacementHop(client, world, world.queue[0], null)).to.be.rejectedWith(/already spent/);
      expect(world.shells).to.have.length(1);
    });

    it('SQS redelivery of the ORIGINAL hop after a full replacement allocates nothing', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const world = newWorld();
      await replacementHop(client, world, { attemptId: A1, replacementConsumed: false });
      expect(await replacementHop(client, world, { attemptId: A1, replacementConsumed: false }))
        .to.equal('stood-down');
      expect(world.shells).to.have.length(1);
      expect(world.queue).to.have.length(1);
    });

    for (const failAt of ['after-rotate', 'after-allocate', 'after-persist', 'after-enqueue']) {
      it(`crash ${failAt}: bounded, and a redelivery never fans out`, async () => {
        const client = createFakeClient({ brand: pendingBrand() });
        const world = newWorld();
        await expect(replacementHop(client, world, { attemptId: A1, replacementConsumed: false }, failAt))
          .to.be.rejectedWith(`injected:${failAt}`);
        const shellsAfterCrash = world.shells.length;
        // 'after-rotate' => no shell; later crashes => exactly one shell
        expect(shellsAfterCrash).to.equal(failAt === 'after-rotate' ? 0 : 1);
        expect(world.queue).to.have.length(failAt === 'after-enqueue' ? 1 : 0);
        // SQS redelivers the same (old-attempt) message: it must stand down before allocating
        expect(await replacementHop(client, world, { attemptId: A1, replacementConsumed: false }))
          .to.equal('stood-down');
        expect(world.shells).to.have.length(shellsAfterCrash);
        // DB state: rotated, still pending, operation clock untouched
        expect(row(client)).to.include({
          semrush_provisioning_attempt_id: A2, semrush_provisioning_status: 'pending',
        });
        expect(row(client).semrush_provisioning_candidate_workspace_id)
          .to.equal(['after-persist', 'after-enqueue'].includes(failAt) ? 'shell-1' : null);
      });
    }

    it('a crash with no next hop is recovered by staleness from the ORIGINAL started_at, then a Retry has a fresh budget', async () => {
      const client = createFakeClient({
        brand: pendingBrand({
          semrush_provisioning_started_at: new Date(Date.now() - 2 * PROVISIONING_STALE_THRESHOLD_MS).toISOString(),
        }),
      });
      const world = newWorld();
      await expect(replacementHop(client, world, { attemptId: A1, replacementConsumed: false }, 'after-allocate'))
        .to.be.rejected;
      // started_at was not refreshed by the rotation, so the guard reclaims immediately
      await startProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, attemptId: A3, postgrestClient: client,
      });
      expect(row(client).semrush_provisioning_attempt_id).to.equal(A3);
      expect(await replacementHop(client, world, { attemptId: A3, replacementConsumed: false }))
        .to.equal('requeued');
    });

    it('cancel after rotation (brand deleted mid-chain): the stale/rotated hops allocate nothing more', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const world = newWorld();
      await replacementHop(client, world, { attemptId: A1, replacementConsumed: false });
      await cancelProvisioningAttempt({ organizationId: ORG, brandId: BRAND, postgrestClient: client });
      expect(await replacementHop(client, world, { attemptId: A1, replacementConsumed: false }))
        .to.equal('stood-down');
      expect(world.shells).to.have.length(1);
    });
  });

  describe('stale hop vs. a rotated attempt that ADOPTED the stale hop\'s fresh shell', () => {
    // Interleaving: a stale hop of A1 freshly creates shell W; the rotated attempt (A2) - or a
    // user Retry - adopts W by family title. When the stale hop stands down, cleanupIfOwned
    // must NOT empty W. The worker gates every emptying on isCandidateSafeToCleanUp (read at
    // cleanup time, fail closed). The "cleanup" below is the worker's gate + a recorded empty.
    async function cleanupAsWorker(client, attemptId, workspaceId, emptied) {
      if (await isCandidateSafeToCleanUp({
        brandId: BRAND, attemptId, workspaceId, postgrestClient: client,
      })) {
        emptied.push(workspaceId);
      }
    }
    const rotateTo = (client) => rotateProvisioningAttemptForReplacement({
      organizationId: ORG,
      brandId: BRAND,
      oldAttemptId: A1,
      newAttemptId: A2,
      replacementConsumed: false,
      postgrestClient: client,
    });

    it('1: W is not emptied once the rotated attempt adopted (persisted) or promoted it', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await rotateTo(client);
      const emptied = [];
      await persistProvisioningCandidate({
        brandId: BRAND, organizationId: ORG, attemptId: A2, candidateWorkspaceId: 'W', postgrestClient: client,
      });
      await cleanupAsWorker(client, A1, 'W', emptied);

      await promoteProvisioningReady({
        brandId: BRAND,
        organizationId: ORG,
        attemptId: A2,
        workspaceId: 'W',
        parentWorkspaceId: PARENT,
        hasSiteAnchor: true,
        postgrestClient: client,
      });
      await cleanupAsWorker(client, A1, 'W', emptied);
      expect(emptied).to.deep.equal([]);
    });

    it('1b: a user Retry that adopted the old attempt\'s shell also blocks the old hop', async () => {
      const client = createFakeClient({ brand: pendingBrand({ semrush_provisioning_status: 'failed' }) });
      await startProvisioningAttempt({
        organizationId: ORG, brandId: BRAND, attemptId: A3, postgrestClient: client,
      });
      await persistProvisioningCandidate({
        brandId: BRAND, organizationId: ORG, attemptId: A3, candidateWorkspaceId: 'W', postgrestClient: client,
      });
      const emptied = [];
      await cleanupAsWorker(client, A1, 'W', emptied);
      expect(emptied).to.deep.equal([]);
    });

    it('2: fails closed when the cleanup-time re-read throws', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      const warns = [];
      client.failNext('brands', { message: 'read blew up' });
      expect(await isCandidateSafeToCleanUp({
        brandId: BRAND,
        attemptId: A1,
        workspaceId: 'W',
        postgrestClient: client,
        log: { warn: (...a) => warns.push(a) },
      })).to.equal(false);
      expect(warns).to.have.length(1);
      // no client at all, no logger: still closed
      expect(await isCandidateSafeToCleanUp({
        brandId: BRAND, attemptId: A1, workspaceId: 'W', postgrestClient: null,
      })).to.equal(false);
    });

    it('2b: an unreadable (non-array) ownership listing also fails closed', async () => {
      const client = { from: () => ({ select: () => ({ or: async () => ({ data: null, error: null }) }) }) };
      expect(await isCandidateSafeToCleanUp({
        brandId: BRAND, attemptId: A1, workspaceId: 'W', postgrestClient: client,
      })).to.equal(false);
    });

    it('3: a genuinely orphaned, unclaimed W is still emptied', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      await rotateTo(client);
      const emptied = [];
      await cleanupAsWorker(client, A1, 'W', emptied);
      expect(emptied).to.deep.equal(['W']);
    });

    it('3b: a hop may empty its OWN persisted, unpromoted candidate (failed promote path)', async () => {
      const client = createFakeClient({
        brand: pendingBrand({ semrush_provisioning_candidate_workspace_id: 'W' }),
      });
      const emptied = [];
      await cleanupAsWorker(client, A1, 'W', emptied);
      expect(emptied).to.deep.equal(['W']);
    });

    it('never empties a workspace canonical for another brand, or an unsafe/blank id', async () => {
      const client = createFakeClient({ brand: pendingBrand() });
      client.tables.brands.push(pendingBrand({
        id: '33333333-3333-4333-8333-333333333333', semrush_sub_workspace_id: 'W',
      }));
      expect(await isCandidateSafeToCleanUp({
        brandId: BRAND, attemptId: A1, workspaceId: 'W', postgrestClient: client,
      })).to.equal(false);
      for (const bad of ['', undefined, 'a,b', 'x)or(y']) {
        // eslint-disable-next-line no-await-in-loop
        expect(await isCandidateSafeToCleanUp({
          brandId: BRAND, attemptId: A1, workspaceId: bad, postgrestClient: client,
        })).to.equal(false);
      }
    });
  });

  describe('isCandidateUnboundForCleanup (R1-F2, pure)', () => {
    const r = (over = {}) => ({
      id: BRAND,
      semrush_sub_workspace_id: null,
      semrush_provisioning_candidate_workspace_id: null,
      semrush_provisioning_attempt_id: A2,
      ...over,
    });
    const check = (rows, attemptId = A1) => isCandidateUnboundForCleanup({
      rows, brandId: BRAND, attemptId, workspaceId: 'W',
    });

    it('is unbound when nothing references W', () => {
      expect(check([])).to.equal(true);
    });

    it('is bound by this brand\'s canonical pointer (any attempt, including own ready)', () => {
      expect(check([r({ semrush_sub_workspace_id: 'W' })])).to.equal(false);
      expect(check([r({
        semrush_sub_workspace_id: 'W', semrush_provisioning_attempt_id: A1,
      })])).to.equal(false);
    });

    it('is bound by another attempt\'s persisted candidate but not by the hop\'s own', () => {
      expect(check([r({ semrush_provisioning_candidate_workspace_id: 'W' })])).to.equal(false);
      expect(check([r({
        semrush_provisioning_candidate_workspace_id: 'W', semrush_provisioning_attempt_id: A1,
      })])).to.equal(true);
    });

    it('is bound by any other brand', () => {
      expect(check([r({ id: 'other', semrush_provisioning_candidate_workspace_id: 'W' })]))
        .to.equal(false);
    });
  });

  describe('cancelProvisioningAttemptWithRetry backoff', () => {
    const failingClient = (outcomes) => {
      const calls = { n: 0 };
      const chain = {};
      ['update', 'eq', 'select'].forEach((m) => { chain[m] = () => chain; });
      chain.maybeSingle = async () => {
        const o = outcomes[calls.n]; calls.n += 1;
        return o === 'ok' ? { data: { id: BRAND }, error: null } : { data: null, error: { message: 'blip' } };
      };
      return { calls, client: { from: () => chain } };
    };
    const log = { warn() {}, error() {} };

    it('waits the configured backoff between tries and not after the last', async () => {
      const { calls, client } = failingClient(['x', 'x', 'x']);
      const waits = [];
      const ok = await cancelProvisioningAttemptWithRetry({
        organizationId: ORG, brandId: BRAND, postgrestClient: client, log, sleep: async (ms) => { waits.push(ms); },
      });
      expect(ok).to.equal(false);
      expect(calls.n).to.equal(3);
      expect(waits).to.deep.equal(CANCEL_PROVISIONING_BACKOFF_MS);
    });

    it('stops waiting once a try succeeds', async () => {
      const { calls, client } = failingClient(['x', 'ok']);
      const waits = [];
      const ok = await cancelProvisioningAttemptWithRetry({
        organizationId: ORG, brandId: BRAND, postgrestClient: client, log, sleep: async (ms) => { waits.push(ms); },
      });
      expect(ok).to.equal(true);
      expect(calls.n).to.equal(2);
      expect(waits).to.deep.equal([CANCEL_PROVISIONING_BACKOFF_MS[0]]);
    });

    it('F9: works without a logger (a total failure returns false, does not throw)', async () => {
      const { client } = failingClient(['x', 'x', 'x']);
      expect(await cancelProvisioningAttemptWithRetry({
        organizationId: ORG, brandId: BRAND, postgrestClient: client, sleep: async () => {},
      })).to.equal(false);
    });

    it('F9: a logger exposing neither warn nor error is tolerated', async () => {
      const { client } = failingClient(['x', 'x', 'x']);
      expect(await cancelProvisioningAttemptWithRetry({
        organizationId: ORG, brandId: BRAND, postgrestClient: client, log: {}, sleep: async () => {},
      })).to.equal(false);
    });

    it('F10: total failure emits the alertable SEMRUSH_PROVISIONING_CANCEL_FAILED token once', async () => {
      const { client } = failingClient(['x', 'x', 'x']);
      const errors = [];
      await cancelProvisioningAttemptWithRetry({
        organizationId: ORG,
        brandId: BRAND,
        postgrestClient: client,
        log: { warn() {}, error: (m) => errors.push(m) },
        sleep: async () => {},
      });
      expect(errors).to.have.length(1);
      expect(errors[0]).to.match(/^SEMRUSH_PROVISIONING_CANCEL_FAILED:/);
    });

    it('F10: no alert token when a later try succeeds', async () => {
      const { client } = failingClient(['x', 'ok']);
      const errors = [];
      await cancelProvisioningAttemptWithRetry({
        organizationId: ORG,
        brandId: BRAND,
        postgrestClient: client,
        log: { warn() {}, error: (m) => errors.push(m) },
        sleep: async () => {},
      });
      expect(errors).to.have.length(0);
    });
  });
});
