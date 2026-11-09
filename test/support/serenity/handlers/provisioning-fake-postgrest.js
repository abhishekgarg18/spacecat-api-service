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

/* eslint-disable max-len, max-statements-per-line -- compact in-memory PostgREST fake */

export const FAKE_ORG = 'org-1';
export const FAKE_PARENT = 'parent-ws-1';

export function addBindingRpc(client, { qualificationRevision = null } = {}) {
  let versionClock = Date.now();
  // Qualification policy is exercised against real SQL by the owned integration runner.
  const rpc = (name, params) => {
    client.calls.push({ op: 'rpc', name, params });
    if (name === 'wrpc_admit_brand_primary_binding') {
      return Promise.resolve({
        data: {
          admitted: true,
          expected_updated_at: params.p_expected_updated_at,
          qualification_revision: qualificationRevision,
        },
        error: null,
      });
    }
    if (name !== 'wrpc_write_brand_primary_binding') {
      throw new Error(`Unexpected RPC: ${name}`);
    }
    versionClock += 1;
    return client.from('brands').update({
      ...params.p_metadata,
      site_id: params.p_site_id,
      status: params.p_status,
      updated_by: params.p_updated_by,
      updated_at: new Date(versionClock).toISOString(),
    }).eq('id', params.p_brand_id).eq('organization_id', params.p_organization_id)
      .eq('updated_at', params.p_expected_updated_at);
  };
  return Object.assign(client, { rpc });
}

/**
 * In-memory PostgREST fake that really evaluates the filters (eq/is/in/or) against rows, so the
 * CAS predicates are exercised for real instead of asserted as strings. Records the call log.
 */
export function createFakeClient({
  brand, org = { id: FAKE_ORG, semrush_workspace_id: FAKE_PARENT }, extraBrands = [],
  qualificationRevision = null,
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
  return addBindingRpc(client, { qualificationRevision });
}

export const pendingBrandRow = (over = {}) => ({
  id: 'brand-1',
  organization_id: FAKE_ORG,
  name: 'Acme',
  status: 'pending',
  site_id: null,
  semrush_sub_workspace_id: null,
  semrush_provisioning_status: 'pending',
  semrush_provisioning_attempt_id: 'attempt-1',
  semrush_provisioning_job_id: null,
  semrush_provisioning_started_at: new Date().toISOString(),
  semrush_provisioning_candidate_workspace_id: null,
  semrush_provisioning_error: null,
  updated_at: new Date().toISOString(),
  ...over,
});
