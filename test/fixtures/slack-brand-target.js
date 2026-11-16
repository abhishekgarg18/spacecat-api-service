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
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js';
import nock from 'nock';
import { BRAND_SCOPED_AUDIT_TYPES } from '../../src/support/brand-audit-types.js';

export const BRAND_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const BRAND_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const SITE_ID = '11111111-1111-4111-8111-111111111111';
export const ORG_ID = '22222222-2222-4222-8222-222222222222';
export const OTHER_ID = '33333333-3333-4333-8333-333333333333';

export function withValidBrandFilters(getFixture, test) {
  return async function () {
    const errors = [];
    try {
      await test.call(this);
    } catch (error) {
      errors.push(error);
    }
    try {
      getFixture().assertValidFilters(this.test.fullTitle());
    } catch (error) {
      errors.push(error);
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Test body and brand fixture filter validation failed.');
    }
    if (errors.length) {
      throw errors[0];
    }
  };
}

function getUnsupportedFilter(query) {
  const filter = [...query.entries()].find(([key, value]) => {
    const knownFilter = ['select', 'limit', 'offset'].includes(key)
      || (key === 'or' && value === '(status.is.null,status.neq.deleted)')
      || (['id', 'organization_id', 'site_id', 'status'].includes(key) && value.startsWith('eq.'))
      || (key === 'status' && value === 'neq.deleted');
    return !knownFilter;
  });
  return filter ? `Unsupported Slack brand fixture filter: ${filter[0]}=${filter[1]}` : undefined;
}

export function filterBrandTargetRows(rows, query) {
  const error = getUnsupportedFilter(query);
  if (error) {
    throw new Error(error);
  }
  const filters = [...query.entries()].filter(([key]) => !['select', 'limit', 'offset'].includes(key));
  return rows.filter((row) => filters.every(([key, value]) => {
    if (key === 'or') {
      return row.status !== 'deleted';
    }
    if (value === 'neq.deleted') {
      return row.status != null && row.status !== 'deleted';
    }
    return row[key] != null && String(row[key]) === value.slice(3);
  }));
}

/**
 * Real installed PostgREST client and real storage queries against an intercepted
 * HTTP boundary. Only the database and site/config model persistence are faked.
 */
export function createSlackBrandTargetFixture(sandbox) {
  const rows = [{
    id: BRAND_A,
    name: 'Zulu',
    organization_id: ORG_ID,
    site_id: SITE_ID,
    status: 'active',
    brand_claims_enabled: true,
  }];
  const requests = [];
  const writes = [];
  const filterErrors = [];
  const hooks = {};
  let readError;
  let writeError;
  const { services } = createDataAccess({
    postgrestUrl: 'http://localhost:59994',
    postgrestServiceRoleKey: 'test-only',
  });
  const reply = function reply(uri, body) {
    const query = new URL(uri, 'http://localhost:59994').searchParams;
    const isWrite = this.req.method === 'PATCH';
    requests.push({ method: this.req.method, query });
    const filterError = getUnsupportedFilter(query);
    if (filterError) {
      filterErrors.push(filterError);
      return [400, { message: filterError }];
    }
    const failure = isWrite ? writeError : readError;
    if (failure) {
      // 500, not 503: postgrest-js retries a GET after 503 with a delay.
      return [500, { message: failure }];
    }
    if (isWrite) {
      hooks.beforeWrite?.();
    }
    const selected = filterBrandTargetRows(rows, query);
    if (isWrite) {
      writes.push({ query, body });
      selected.forEach((row) => Object.assign(row, body));
      hooks.afterWrite?.();
    }
    const columns = query.get('select')?.split(',').map((column) => column.trim());
    const data = selected.slice(0, Number(query.get('limit') || selected.length))
      .map((row) => (columns
        ? Object.fromEntries(columns.map((column) => [column, row[column]]))
        : { ...row }));
    const single = this.req.headers.accept?.includes('application/vnd.pgrst.object+json');
    return [200, single ? data[0] ?? null : data, {
      'Content-Range': data.length ? `0-${data.length - 1}/${selected.length}` : `*/${selected.length}`,
    }];
  };
  const scope = nock('http://localhost:59994').persist()
    .get('/brands').query(true)
    .reply(reply)
    .patch('/brands')
    .query(true)
    .reply(reply);
  const siteConfig = Config.fromDynamoItem({ llmo: { brand: 'Zulu' } });
  const site = {
    getId: () => SITE_ID,
    getOrganizationId: () => ORG_ID,
    getBaseURL: () => 'https://example.com',
    getConfig: () => siteConfig,
    setConfig: sandbox.stub(),
    save: sandbox.stub().resolves(),
  };
  const configuration = {
    getHandlers: () => Object.fromEntries([...BRAND_SCOPED_AUDIT_TYPES, 'cwv'].map((audit) => [audit, {}])),
    isHandlerEnabledForSite: sandbox.stub().returns(false),
    enableHandlerForSite: sandbox.stub(),
    disableHandlerForSite: sandbox.stub(),
    save: sandbox.stub().resolves(),
  };
  const context = {
    dataAccess: {
      services,
      Site: {
        findByBaseURL: sandbox.stub().resolves(site),
        findById: sandbox.stub().resolves(site),
      },
      Configuration: { findLatest: sandbox.stub().resolves(configuration) },
    },
    log: {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    },
    env: {},
  };
  return {
    context,
    site,
    configuration,
    rows,
    requests,
    writes,
    hooks,
    scope,
    assertValidFilters: (testTitle = '') => assert.deepEqual(filterErrors, [], `${testTitle}\n${filterErrors.join('\n')}`),
    failRead: (message) => { readError = message; },
    failWrite: (message) => { writeError = message; },
    addSibling: () => rows.push({
      ...rows[0], id: BRAND_B, name: 'Alpha', brand_claims_enabled: true,
    }),
  };
}
