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

import { expect } from 'chai';
import sinon from 'sinon';
import nock from 'nock';
import { spawnSync } from 'node:child_process';
import {
  createRuntime, main, parseOptions, runPreview,
} from '../../scripts/serenity-competitor-import-preview.mjs';

const scope = {
  environment: 'prod',
  orgId: 'd69c1133-041b-44cf-b94b-403f2da4ef84',
  brandId: '6a7e247d-aa98-4d3b-82c0-c10da57dd14c',
};
const workspaceId = '2cd4063f-cb58-4d96-8844-15ed51850c3b';
const args = ['--env', 'prod', '--org-id', scope.orgId, '--brand-id', scope.brandId];
const env = {
  POSTGREST_URL: 'http://localhost:54321',
  POSTGREST_SCHEMA: 'public',
  SEMRUSH_PROJECTS_BASE_URL: 'https://vendor.example',
  SEMRUSH_IMS_TOKEN: 'test-only-token',
  POSTGREST_API_KEY: 'must-not-use-writer-key',
};
const makeBrand = () => ({
  id: scope.brandId,
  organization_id: scope.orgId,
  name: 'Coca-Cola',
  semrush_sub_workspace_id: workspaceId,
  base_site: { base_url: 'https://coca-cola.com' },
  brand_aliases: [{ alias: 'Coke' }],
  brand_urls: [],
});
const makeCompetitor = (index = 1) => ({
  id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  organization_id: scope.orgId,
  brand_id: scope.brandId,
  name: `Existing ${index}`,
  url: `https://existing${index}.com`,
  aliases: [],
  source: 'customer',
  status: 'active',
});
const benchmark = {
  id: 'benchmark',
  brand_name: 'Pepsi',
  primary_url: 'https://pepsi.com',
  brand_aliases: ['PepsiCo'],
  main_brand: false,
};

describe('Read-only competitor import CLI and HTTP seams', () => {
  let sandbox;
  let vendorFetch;
  let requests;
  let stdout;

  function brandRead(row = makeBrand(), status = 200) {
    return nock(env.POSTGREST_URL)
      .get('/brands')
      .query((query) => query.organization_id === `eq.${scope.orgId}`
        && query.id === `eq.${scope.brandId}`
        && query.select.includes('brand_aliases(alias)'))
      .reply(status, row)
      .on('request', (request) => {
        requests.push({ method: request.method, path: request.path });
        expect(request.headers.authorization).to.equal(undefined);
        expect(request.headers.apikey).to.equal(undefined);
      });
  }

  function competitorRead(rows = [], count = rows.length, offset = 0, status = 200) {
    return nock(env.POSTGREST_URL)
      .get('/competitors')
      .query((query) => query.organization_id === `eq.${scope.orgId}`
        && query.brand_id === `eq.${scope.brandId}`
        && query.status === undefined && query.source === undefined
        && query.offset === String(offset) && query.limit === '500')
      .reply(status, rows, { 'content-range': `${offset}-${offset + rows.length - 1}/${count}` })
      .on('request', (request) => requests.push({ method: request.method, path: request.path }));
  }

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    requests = [];
    stdout = sandbox.stub(console, 'log');
    vendorFetch = sandbox.stub(global, 'fetch').callsFake(async (input) => {
      const url = new URL(input.url);
      const root = `/enterprise/projects/api/v1/workspaces/${workspaceId}/projects`;
      requests.push({ method: input.method, path: `${url.pathname}${url.search}` });
      if (url.pathname === root) {
        expect(url.searchParams.get('type')).to.equal('ai');
        return Response.json({ items: [{ id: 'project-1', workspace_id: workspaceId }] });
      }
      expect(url.pathname)
        .to.equal(`${root}/project-1/ai_models/benchmarks`);
      expect(url.searchParams.has('draft')).to.equal(false);
      return Response.json({ aio_benchmarks: [benchmark] });
    });
  });

  afterEach(() => {
    nock.cleanAll();
    sandbox.restore();
  });

  it('requires explicit environment, organization and brand; rejects any apply/fleet mode', () => {
    expect(parseOptions(args)).to.deep.equal(scope);
    for (const invalid of [
      [], args.slice(2), ['--env', 'prod', '--org-id', scope.orgId],
      [...args, '--apply'], [...args, '--all'],
      ['--env', 'test', '--org-id', scope.orgId, '--brand-id', scope.brandId],
      ['--env', 'prod', '--org-id', 'not-a-uuid', '--brand-id', scope.brandId],
    ]) {
      expect(() => parseOptions(invalid)).to.throw();
    }
  });

  it('requires configured read credentials and rejects conflicting environment selection', () => {
    expect(() => createRuntime(scope, {})).to.throw('Missing POSTGREST_URL');
    expect(() => createRuntime(scope, { ...env, AWS_ENV: 'dev' })).to.throw('AWS_ENV disagrees');
    expect(vendorFetch.called).to.equal(false);
  });

  [
    ['anonymous', undefined],
    ['edge-authenticated', 'test-only-session'],
  ].forEach(([label, sessionToken]) => {
    it(`classifies a malformed ${label} database URL as invalid input before reads`, async () => {
      expect(await main(args, {
        ...env,
        POSTGREST_URL: 'https://malformed-url-canary@',
        POSTGREST_SESSION_TOKEN: sessionToken,
      })).to.equal(1);
      const printed = stdout.firstCall.args[0];
      const result = JSON.parse(printed);
      expect(result).to.include({ schemaVersion: 1, mode: 'dry-run', complete: false });
      expect(result.error).to.deep.equal({
        code: 'invalid_preview_input',
        message: 'Invalid POSTGREST_URL for selected environment',
        status: null,
      });
      expect(printed).not.to.include('malformed-url-canary');
      expect(printed).not.to.include(env.POSTGREST_API_KEY);
      expect(printed).not.to.include('test-only-session');
      expect(vendorFetch.called).to.equal(false);
      expect(requests).to.deep.equal([]);
    });
  });

  it('preserves anonymous HTTPS and loopback HTTP configuration', () => {
    for (const url of [
      'https://database.example', 'http://localhost:54321', 'http://localhost.:54321',
      'http://127.0.0.1:54321', 'http://127.0.0.2:54321', 'http://[::1]:54321',
    ]) {
      expect(() => createRuntime(scope, { ...env, POSTGREST_URL: url })).not.to.throw();
    }
    expect(vendorFetch.called).to.equal(false);
    expect(requests).to.deep.equal([]);
  });

  it('rejects non-loopback cleartext and unsupported anonymous PostgREST URLs', () => {
    for (const url of [
      'http://database.example', 'http://10.0.0.1', 'http://0.0.0.0',
      'http://localhost.example', 'http://127.database.example', 'ftp://localhost',
    ]) {
      expect(() => createRuntime(scope, { ...env, POSTGREST_URL: url }))
        .to.throw('Anonymous PostgREST reads require HTTPS except for loopback HTTP');
    }
    expect(vendorFetch.called).to.equal(false);
    expect(requests).to.deep.equal([]);
  });

  it('returns a versioned configuration error before any remote cleartext read', async () => {
    const database = nock('http://database.example').get('/brands').query(true)
      .reply(200, makeBrand());
    expect(await main(args, { ...env, POSTGREST_URL: 'http://database.example' })).to.equal(1);
    const result = JSON.parse(stdout.firstCall.args[0]);
    expect(result).to.include({ schemaVersion: 1, mode: 'dry-run', complete: false });
    expect(result.error).to.include({
      code: 'invalid_preview_input',
      message: 'Anonymous PostgREST reads require HTTPS except for loopback HTTP',
    });
    expect(database.isDone()).to.equal(false);
    expect(vendorFetch.called).to.equal(false);
    expect(requests).to.deep.equal([]);
  });

  it('runs the CLI through real DB/Semrush clients, with published GETs and zero mutations', async () => {
    const brand = brandRead();
    const competitors = competitorRead();
    expect(await main(args, env)).to.equal(0);
    const result = JSON.parse(stdout.firstCall.args[0]);
    expect(result).to.include({
      complete: true, environment: 'prod', brandId: scope.brandId, workspaceId,
    });
    expect(result.inserts[0]).to.include({ name: 'Pepsi', source: 'ai_generated', status: 'active' });
    expect(requests).to.have.length(4);
    expect(requests.every((request) => request.method === 'GET')).to.equal(true);
    expect(brand.isDone() && competitors.isDone()).to.equal(true);
  });

  it('uses only active brand URLs for self-brand recognition without a base site', async () => {
    const brand = brandRead({
      ...makeBrand(),
      base_site: null,
      brand_urls: [
        { url: 'https://coca-cola.com', status: 'active' },
        { url: 'https://retired.example', status: 'deleted' },
      ],
    });
    const competitors = competitorRead();
    vendorFetch.onSecondCall().resolves(Response.json({
      aio_benchmarks: [
        {
          ...benchmark,
          id: 'active',
          brand_name: 'Coca-Cola',
          primary_url: 'https://coca-cola.com',
          brand_aliases: [],
        },
        {
          ...benchmark,
          id: 'inactive',
          brand_name: 'Coca-Cola',
          primary_url: 'https://retired.example',
          brand_aliases: [],
        },
      ],
    }));
    const result = await runPreview(createRuntime(scope, env), scope);
    expect(result.selfBrandExclusions.map((row) => row.url))
      .to.deep.equal(['https://coca-cola.com']);
    expect(result.inserts.map((row) => row.url)).to.deep.equal(['https://retired.example']);
    expect(result.complete).to.equal(false);
    expect(result.conflicts.map((conflict) => conflict.code)).to.deep.equal(['alias_ownership']);
    expect(brand.isDone() && competitors.isDone()).to.equal(true);
    expect(vendorFetch.calledTwice).to.equal(true);
    expect(vendorFetch.getCalls().every((call) => call.args[0].method === 'GET')).to.equal(true);
    expect(requests.every((request) => request.method === 'GET')).to.equal(true);
  });

  it('authenticates edge GETs without using writer-role or Semrush credentials', async () => {
    const edgeEnv = {
      ...env,
      POSTGREST_URL: 'https://database.example',
      POSTGREST_SESSION_TOKEN: 'test-only-session',
      POSTGREST_API_KEY: 'test-only-edge-key',
    };
    const edge = nock(edgeEnv.POSTGREST_URL)
      .matchHeader('authorization', `Bearer ${edgeEnv.POSTGREST_SESSION_TOKEN}`)
      .matchHeader('x-api-key', edgeEnv.POSTGREST_API_KEY)
      .get('/brands')
      .query((query) => query.organization_id === `eq.${scope.orgId}`
        && query.id === `eq.${scope.brandId}`)
      .reply(200, makeBrand())
      .get('/competitors')
      .query((query) => query.organization_id === `eq.${scope.orgId}`
        && query.brand_id === `eq.${scope.brandId}` && query.status === undefined)
      .reply(200, [], { 'content-range': '*/0' })
      .on('request', (request) => {
        requests.push({ method: request.method, path: request.path });
        expect(request.headers.apikey).to.equal(undefined);
        expect(request.headers.authorization).not.to.include(env.SEMRUSH_IMS_TOKEN);
      });
    expect(await main(args, edgeEnv)).to.equal(0);
    expect(JSON.parse(stdout.firstCall.args[0]).complete).to.equal(true);
    expect(edge.isDone()).to.equal(true);
    expect(requests).to.have.length(4);
    expect(requests.every((request) => request.method === 'GET')).to.equal(true);
    for (const call of vendorFetch.getCalls()) {
      expect(call.args[0].headers.get('x-api-key')).to.equal(null);
      expect(call.args[0].headers.get('authorization')).not.to.include(edgeEnv.POSTGREST_SESSION_TOKEN);
    }
    expect(stdout.firstCall.args[0]).not.to.include(edgeEnv.POSTGREST_SESSION_TOKEN);
    expect(stdout.firstCall.args[0]).not.to.include(edgeEnv.POSTGREST_API_KEY);
  });

  it('rejects incomplete or malformed edge credentials before any request', () => {
    for (const credentials of [
      { POSTGREST_SESSION_TOKEN: '', POSTGREST_API_KEY: 'key' },
      { POSTGREST_SESSION_TOKEN: 'session', POSTGREST_API_KEY: '' },
      { POSTGREST_SESSION_TOKEN: 'session', POSTGREST_API_KEY: undefined },
      { POSTGREST_SESSION_TOKEN: 'session\n', POSTGREST_API_KEY: 'key' },
      { POSTGREST_SESSION_TOKEN: 'session', POSTGREST_API_KEY: 'key\r' },
    ]) {
      expect(() => createRuntime(scope, {
        ...env, POSTGREST_URL: 'https://database.example', ...credentials,
      })).to.throw();
    }
    expect(vendorFetch.called).to.equal(false);
  });

  it('rejects unsafe credential-bearing database URLs before any request', () => {
    for (const url of [
      'http://database.example', 'https://user:password@database.example',
      'https://database.example?key=private', 'https://database.example#private',
    ]) {
      expect(() => createRuntime(scope, {
        ...env, POSTGREST_URL: url, POSTGREST_SESSION_TOKEN: 'session',
      })).to.throw('clean HTTPS');
    }
    expect(vendorFetch.called).to.equal(false);
  });

  it('reports edge authentication failure without retrying or leaking credentials', async () => {
    const edgeEnv = {
      ...env,
      POSTGREST_URL: 'https://database.example',
      POSTGREST_SESSION_TOKEN: 'test-only-session',
      POSTGREST_API_KEY: 'test-only-edge-key',
    };
    let databaseRequests = 0;
    const edge = nock(edgeEnv.POSTGREST_URL).persist().get('/brands').query(true)
      .reply(401, { message: `${edgeEnv.POSTGREST_SESSION_TOKEN} ${edgeEnv.POSTGREST_API_KEY}` })
      .on('request', () => { databaseRequests += 1; });
    expect(await main(args, edgeEnv)).to.equal(1);
    expect(edge.isDone()).to.equal(true);
    expect(databaseRequests).to.equal(1);
    expect(JSON.parse(stdout.firstCall.args[0]).complete).to.equal(false);
    expect(stdout.firstCall.args[0]).not.to.include(edgeEnv.POSTGREST_SESSION_TOKEN);
    expect(stdout.firstCall.args[0]).not.to.include(edgeEnv.POSTGREST_API_KEY);
    expect(vendorFetch.called).to.equal(false);
  });

  it('previews an existing brand with uppercase organization and brand UUID options', async () => {
    brandRead();
    competitorRead();
    const uppercaseArgs = [
      '--env', 'prod', '--org-id', scope.orgId.toUpperCase(),
      '--brand-id', scope.brandId.toUpperCase(),
    ];
    expect(await main(uppercaseArgs, env)).to.equal(0);
    expect(JSON.parse(stdout.firstCall.args[0]).complete).to.equal(true);
    expect(nock.isDone()).to.equal(true);
    expect(vendorFetch.callCount).to.equal(2);
  });

  it('exits nonzero for a returned preview conflict without leaking a rejected stored URL', async () => {
    brandRead();
    competitorRead([{
      ...makeCompetitor(), name: 'Pepsi', url: 'https://user:password@pepsi.com',
    }]);
    expect(await main(args, env)).to.equal(1);
    const printed = stdout.firstCall.args[0];
    const result = JSON.parse(printed);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('invalid_stored_url');
    expect(result.aliasMerges).to.deep.equal([]);
    expect(result.inserts).to.deep.equal([]);
    expect(printed).not.to.include('password');
    expect(printed).not.to.include('user:');
    expect(nock.isDone()).to.equal(true);
    expect(vendorFetch.callCount).to.equal(2);
  });

  it('exits nonzero for a returned protected-lifecycle conflict', async () => {
    brandRead();
    competitorRead([{
      ...makeCompetitor(), name: 'Pepsi', url: 'https://pepsi.com', status: 'ignored',
    }]);
    expect(await main(args, env)).to.equal(1);
    const result = JSON.parse(stdout.firstCall.args[0]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('protected_lifecycle');
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges).to.deep.equal([]);
    expect(nock.isDone()).to.equal(true);
    expect(vendorFetch.callCount).to.equal(2);
  });

  it('exits nonzero for a returned failed benchmark read', async () => {
    brandRead();
    competitorRead();
    vendorFetch.onSecondCall().resolves(Response.json({ detail: 'private' }, { status: 403 }));
    expect(await main(args, env)).to.equal(1);
    const result = JSON.parse(stdout.firstCall.args[0]);
    expect(result.complete).to.equal(false);
    expect(result.readErrors[0]).to.include({ projectId: 'project-1', status: 403 });
    expect(result.inserts).to.deep.equal([]);
    expect(stdout.firstCall.args[0]).not.to.include('private');
    expect(nock.isDone()).to.equal(true);
    expect(vendorFetch.callCount).to.equal(2);
  });

  [true, false].forEach((invalidBaseSite) => {
    it(`rejects a malformed ${invalidBaseSite ? 'base' : 'active brand'} URL alongside a valid brand URL`, async () => {
      const brand = makeBrand();
      brand.base_site.base_url = invalidBaseSite ? 'not a URL' : 'https://coca-cola.com';
      brand.brand_urls = [{
        url: invalidBaseSite ? 'https://coca-cola.com' : 'not a URL',
        status: 'active',
      }];
      brandRead(brand);
      competitorRead();
      expect(await main(args, env)).to.equal(1);
      const printed = stdout.firstCall.args[0];
      const result = JSON.parse(printed);
      expect(result.complete).to.equal(false);
      expect(result.conflicts[0].code).to.equal('invalid_brand_url');
      expect(printed).not.to.include('not a URL');
      expect(nock.isDone()).to.equal(true);
      expect(vendorFetch.callCount).to.equal(2);
    });
  });

  [
    { brand_name: '' }, { brand_name: '   ' }, { main_brand: 'true' },
  ].forEach((invalidIdentity) => {
    it(`rejects malformed benchmark identity at the HTTP seam: ${JSON.stringify(invalidIdentity)}`, async () => {
      brandRead();
      competitorRead();
      vendorFetch.onSecondCall().resolves(Response.json({
        aio_benchmarks: [{ ...benchmark, ...invalidIdentity }],
      }));
      expect(await main(args, env)).to.equal(1);
      const result = JSON.parse(stdout.firstCall.args[0]);
      expect(result.complete).to.equal(false);
      expect(result.readErrors).to.have.length(1);
      expect(result.readErrors[0]).to.include({
        projectId: 'project-1',
        code: 'invalid_preview_input',
        message: 'Malformed benchmark identity for project-1',
      });
      expect(result.inserts).to.deep.equal([]);
      expect(result.aliasMerges).to.deep.equal([]);
      expect(nock.isDone()).to.equal(true);
      expect(vendorFetch.callCount).to.equal(2);
    });
  });

  it('reads all competitor pages and all lifecycle states before proposing a merge', async () => {
    brandRead();
    const firstPage = Array.from({ length: 500 }, (_, index) => makeCompetitor(index + 1));
    competitorRead(firstPage, 501);
    const protectedRow = {
      ...makeCompetitor(501), name: 'Pepsi', url: 'https://pepsi.com', status: 'ignored',
    };
    competitorRead([protectedRow], 501, 500);
    const result = await runPreview(createRuntime(scope, env), scope);
    expect(result.complete).to.equal(false);
    expect(result.inserts).to.deep.equal([]);
    expect(result.conflicts[0].code).to.equal('protected_lifecycle');
    expect(nock.isDone()).to.equal(true);
    expect(requests.every((request) => request.method === 'GET')).to.equal(true);
  });

  [
    [
      'wrong tenant', (brand) => ({ ...brand, organization_id: scope.brandId }),
      'Brand not found in the requested organization',
    ],
    [
      'wrong brand', (brand) => ({ ...brand, id: scope.orgId }),
      'Brand not found in the requested organization',
    ],
    [
      'missing binding', (brand) => ({ ...brand, semrush_sub_workspace_id: null }),
      'Brand has no valid stored workspace binding',
    ],
    [
      'malformed aliases', (brand) => ({ ...brand, brand_aliases: null }),
      'Malformed brand identity, aliases or URLs',
    ],
    [
      'malformed URLs', (brand) => ({ ...brand, brand_urls: null }),
      'Malformed brand identity, aliases or URLs',
    ],
  ].forEach(([label, change, message]) => {
    it(`stops before vendor reads for ${label}`, async () => {
      const brand = brandRead(change(makeBrand()));
      expect(await main(args, env)).to.equal(1);
      const result = JSON.parse(stdout.firstCall.args[0]);
      expect(result.complete).to.equal(false);
      expect(result.error).to.include({ code: 'invalid_preview_input', message });
      expect(brand.isDone()).to.equal(true);
      expect(vendorFetch.called).to.equal(false);
    });
  });

  it('reports a failed brand read without leaking response bodies or tokens', async () => {
    const brand = brandRead({ message: 'sensitive response body test-only-token' }, 403);
    expect(await main(args, env)).to.equal(1);
    const printed = stdout.firstCall.args[0];
    expect(JSON.parse(printed)).to.include({ schemaVersion: 1, mode: 'dry-run', complete: false });
    expect(JSON.parse(printed).error).to.include({
      code: 'invalid_preview_input', message: 'Unable to read tenant-scoped brand',
    });
    expect(brand.isDone()).to.equal(true);
    expect(printed).not.to.include('sensitive response');
    expect(printed).not.to.include(env.SEMRUSH_IMS_TOKEN);
    expect(vendorFetch.called).to.equal(false);
  });

  [
    ['truncation', [makeCompetitor()], 2, 'Truncated competitor inventory'],
    ['missing count', [], '*', 'Unable to read complete competitor inventory'],
    [
      'wrong tenant', [{ ...makeCompetitor(), organization_id: scope.brandId }], 1,
      'Malformed, duplicate or wrong-tenant competitor',
    ],
    [
      'wrong brand', [{ ...makeCompetitor(), brand_id: scope.orgId }], 1,
      'Malformed, duplicate or wrong-tenant competitor',
    ],
    [
      'duplicate ID', [makeCompetitor(), makeCompetitor()], 2,
      'Malformed, duplicate or wrong-tenant competitor',
    ],
    [
      'malformed aliases', [{ ...makeCompetitor(), aliases: 'not-an-array' }], 1,
      'Malformed, duplicate or wrong-tenant competitor',
    ],
  ].forEach(([label, rows, count, message]) => {
    it(`fails closed on competitor inventory ${label}`, async () => {
      const brand = brandRead();
      const competitors = competitorRead(rows, count);
      expect(await main(args, env)).to.equal(1);
      const result = JSON.parse(stdout.firstCall.args[0]);
      expect(result.complete).to.equal(false);
      expect(result.error).to.include({ code: 'invalid_preview_input', message });
      expect(brand.isDone() && competitors.isDone()).to.equal(true);
      expect(vendorFetch.called).to.equal(false);
    });
  });

  it('rejects a changing competitor inventory count', async () => {
    brandRead();
    competitorRead(Array.from({ length: 500 }, (_, index) => makeCompetitor(index + 1)), 501);
    competitorRead([makeCompetitor(501)], 502, 500);
    expect(await main(args, env)).to.equal(1);
    expect(stdout.firstCall.args[0]).to.include('inventory changed');
  });

  [
    ['missing items', {}],
    ['truncated listing', { items: [{ id: 'p' }], total: 2 }],
    ['duplicate project IDs', { items: [{ id: 'p' }, { id: 'p' }] }],
  ].forEach(([label, response]) => {
    it(`does not treat ${label} as an empty project inventory`, async () => {
      brandRead();
      competitorRead();
      vendorFetch.resolves(Response.json(response));
      expect(await main(args, env)).to.equal(1);
      expect(JSON.parse(stdout.firstCall.args[0]).complete).to.equal(false);
      expect(vendorFetch.callCount).to.equal(1);
    });
  });

  it('accepts an explicitly empty, valid project listing', async () => {
    brandRead();
    competitorRead();
    vendorFetch.resolves(Response.json({ items: [] }));
    const result = await runPreview(createRuntime(scope, env), scope);
    expect(result.complete).to.equal(true);
    expect(result.projectIds).to.deep.equal([]);
    expect(result.inserts).to.deep.equal([]);
  });

  [{}, { aio_benchmarks: null }, {
    aio_benchmarks: [{ ...benchmark, brand_aliases: 42 }],
  }, { aio_benchmarks: [benchmark], total: 2 }].forEach((response) => {
    it(`marks malformed/incomplete benchmark reads incomplete: ${JSON.stringify(response)}`, async () => {
      brandRead();
      competitorRead();
      vendorFetch.onSecondCall().resolves(Response.json(response));
      const result = await runPreview(createRuntime(scope, env), scope);
      expect(result.complete).to.equal(false);
      expect(result.projectIds).to.deep.equal(['project-1']);
      expect(result.readErrors).to.have.length(1);
      expect(result.inserts).to.deep.equal([]);
    });
  });

  it('stops a project with a conflicting workspace binding before benchmark reads', async () => {
    brandRead();
    competitorRead();
    vendorFetch.resolves(Response.json({ items: [{ id: 'p', workspace_id: 'other' }] }));
    const result = await runPreview(createRuntime(scope, env), scope);
    expect(result.complete).to.equal(false);
    expect(result.readErrors[0].message).to.include('stored binding');
    expect(vendorFetch.callCount).to.equal(1);
  });

  it('records authorization failure without retrying or returning empty success', async () => {
    brandRead();
    competitorRead();
    vendorFetch.onSecondCall().resolves(Response.json({ detail: 'private' }, { status: 403 }));
    const result = await runPreview(createRuntime(scope, env), scope);
    expect(result.complete).to.equal(false);
    expect(result.readErrors[0].status).to.equal(403);
    expect(vendorFetch.callCount).to.equal(2);
    expect(JSON.stringify(result)).not.to.include('private');
  });

  it('retains successful project evidence while explicitly marking another project unreadable', async () => {
    brandRead();
    competitorRead();
    vendorFetch.onFirstCall().resolves(Response.json({
      items: [{ id: 'project-1' }, { id: 'project-2' }],
    }));
    vendorFetch.onThirdCall().resolves(Response.json({ detail: 'private' }, { status: 403 }));
    const result = await runPreview(createRuntime(scope, env), scope);
    expect(result.complete).to.equal(false);
    expect(result.projectIds).to.deep.equal(['project-1', 'project-2']);
    expect(result.projects).to.have.length(1);
    expect(result.inserts).to.have.length(1);
    expect(result.readErrors[0].projectId).to.equal('project-2');
  });

  it('exits nonzero with structured JSON on invalid actual CLI invocation', () => {
    const execution = spawnSync(process.execPath, [
      'scripts/serenity-competitor-import-preview.mjs', '--apply',
    ], { encoding: 'utf8' });
    expect(execution.status).to.equal(1);
    expect(JSON.parse(execution.stdout))
      .to.include({ schemaVersion: 1, complete: false, mode: 'dry-run' });
  });
});
