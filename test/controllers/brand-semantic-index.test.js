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
import { AzureEmbeddingClient } from '@adobe-aem-sites/spacecat-shared-gpt-client';

import BrandSemanticIndexController from '../../src/controllers/brand-semantic-index.js';
import AccessControlUtil from '../../src/support/access-control-util.js';

const ORG_ID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const BRAND_ID = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
const vec = (x) => new Array(1536).fill(x);

/**
 * Fake PostgREST client for the controller's reads: the org-scoped brand identity (`brands`),
 * the index stats (`brand_semantic_embedding`, one indexed topic) and the query cache. The search
 * RPC answers with `rpcResult`.
 */
function makePostgrest({ brandRow, brandError = null, rpcResult = { data: [], error: null } }) {
  const calls = { brandEqs: [], rpc: [] };
  const from = (table) => {
    const state = { eqs: {}, op: 'select' };
    const builder = {
      select: () => builder,
      upsert: () => {
        state.op = 'upsert';
        return builder;
      },
      update: () => {
        state.op = 'update';
        return builder;
      },
      eq: (col, value) => {
        state.eqs[col] = value;
        return builder;
      },
      in: () => builder,
      order: () => builder,
      limit: () => builder,
      maybeSingle: () => {
        calls.brandEqs.push(state.eqs);
        return Promise.resolve({ data: brandError ? null : brandRow, error: brandError });
      },
      then: (resolve, reject) => {
        const indexed = table === 'brand_semantic_embedding' && state.eqs.entity_type === 'topic';
        const result = indexed
          ? { data: [{ updated_at: '2026-10-12T00:00:00Z' }], count: 1, error: null }
          : { data: [], count: 0, error: null };
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return builder;
  };
  return {
    calls,
    from,
    rpc: (name, params) => {
      calls.rpc.push({ name, params });
      return Promise.resolve(rpcResult);
    },
  };
}

describe('Brand Semantic Index Controller', () => {
  let sandbox;
  let log;
  let hasAccess;
  let createFrom;
  let embedder;
  let findOrg;
  let postgrestClient;
  let controller;

  const request = ({ params = {}, data, services } = {}) => ({
    params: { spaceCatId: ORG_ID, brandId: BRAND_ID, ...params },
    data,
    env: { LOOKUP_SEMANTIC_MIN_SCORE: '0.45' },
    log,
    dataAccess: {
      Organization: { findById: findOrg },
      services: services ?? { postgrestClient },
    },
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    hasAccess = sandbox.stub().resolves(true);
    sandbox.stub(AccessControlUtil, 'fromContext').returns({ hasAccess });
    embedder = {
      createEmbeddings: sandbox.stub().callsFake(async (texts) => texts.map(() => vec(0.1))),
    };
    createFrom = sandbox.stub(AzureEmbeddingClient, 'createFrom').returns(embedder);
    findOrg = sandbox.stub().resolves({ getId: () => ORG_ID });
    postgrestClient = makePostgrest({ brandRow: { id: BRAND_ID, name: 'Brand', status: 'active' } });
    controller = BrandSemanticIndexController({ dataAccess: {} }, log);
  });

  afterEach(() => {
    sandbox.restore();
  });

  it('throws without context', () => {
    expect(() => BrandSemanticIndexController(undefined, log)).to.throw('Context required');
  });

  it('rejects a non-UUID organization or brand id', async () => {
    const noParams = await controller.search({ ...request(), params: undefined });
    expect(noParams.status).to.equal(400);
    const badOrg = await controller.search(request({ params: { spaceCatId: 'nope' } }));
    expect(badOrg.status).to.equal(400);
    expect(badOrg.headers.get('x-error')).to.equal('Organization ID must be a valid UUID');
    const badBrand = await controller.search(request({ params: { brandId: 'nope' } }));
    expect(badBrand.status).to.equal(400);
    expect(badBrand.headers.get('x-error')).to.equal('Brand ID must be a valid UUID');
    expect(findOrg).to.not.have.been.called;
  });

  it('returns 404 for an unknown organization and 403 without org access', async () => {
    findOrg.resolves(null);
    expect((await controller.search(request())).status).to.equal(404);

    findOrg.resolves({ getId: () => ORG_ID });
    hasAccess.resolves(false);
    const res = await controller.search(request());
    expect(res.status).to.equal(403);
    expect(postgrestClient.calls.brandEqs).to.have.length(0);
  });

  it('returns 503 when Postgres is not configured', async () => {
    const res = await controller.search(request({ services: {} }));
    expect(res.status).to.equal(503);
    expect(await res.json()).to.deep.equal({
      message: 'Brand semantic search requires Postgres (DATA_SERVICE_PROVIDER=postgres)',
    });
  });

  it('returns 404 for a brand outside the organization or not active', async () => {
    postgrestClient = makePostgrest({ brandRow: null });
    const missing = await controller.search(request());
    expect(missing.status).to.equal(404);
    expect(postgrestClient.calls.brandEqs)
      .to.deep.equal([{ organization_id: ORG_ID, id: BRAND_ID }]);

    postgrestClient = makePostgrest({ brandRow: { id: BRAND_ID, name: 'Brand', status: 'deleted' } });
    const inactive = await controller.search(request({ data: { queries: ['a'], targets: ['topic'] } }));
    expect(inactive.status).to.equal(404);
    expect(inactive.headers.get('x-error')).to.equal('Brand not found for this organization');
    expect(postgrestClient.calls.rpc).to.have.length(0);
  });

  it('returns a generic 500 when the brand lookup fails, logging the cause', async () => {
    postgrestClient = makePostgrest({ brandError: { message: 'relation "brands" timed out' } });
    const res = await controller.search(request({ data: { queries: ['a'], targets: ['topic'] } }));
    expect(res.status).to.equal(500);
    expect(await res.json()).to.deep.equal({ message: 'Error searching the brand semantic index' });
    expect(log.error).to.have.been.calledWithMatch('brand lookup failed for brand');
    expect(log.error.firstCall.args[0]).to.include('relation "brands" timed out');
    expect(postgrestClient.calls.rpc).to.have.length(0);
  });

  it('returns 400 for an invalid body', async () => {
    const res = await controller.search(request());
    expect(res.status).to.equal(400);
    expect(res.headers.get('x-error')).to.equal('queries must be a non-empty array');
  });

  it('returns 503 when no embedding client can be created', async () => {
    createFrom.throws(new Error('AZURE_EMBEDDING_DEPLOYMENT is not set'));
    const res = await controller.search(request({ data: { queries: ['a'], targets: ['topic'] } }));
    expect(res.status).to.equal(503);
    expect(log.error).to.have.been.calledWithMatch(/\(misses=n\/a, durationMs=\d+\): embedding client unavailable/);
    expect(postgrestClient.calls.rpc).to.have.length(0);
  });

  it('searches the brand index with the configured default floor and a no-retry embedder', async () => {
    postgrestClient = makePostgrest({
      brandRow: { id: BRAND_ID, name: 'Brand', status: 'active' },
      rpcResult: {
        data: [{
          query_index: 0,
          id: 'row-1',
          entity_type: 'topic',
          source: 'semrush',
          source_id: 'store openings',
          metadata: { displayText: 'Store openings' },
          score: 0.71,
        }],
        error: null,
      },
    });
    const res = await controller.search(request({
      data: { queries: ['New store opening in Berlin'], targets: ['topic', 'claim'] },
    }));

    expect(res.status).to.equal(200);
    expect(await res.json()).to.deep.equal({
      results: [{
        queryIndex: 0,
        topics: [{
          id: 'row-1',
          source: 'semrush',
          sourceId: 'store openings',
          metadata: { displayText: 'Store openings' },
          score: 0.71,
        }],
        claims: [],
      }],
      unmatchedQueryIndexes: [],
      index: {
        topic: { indexed: true, count: 1, lastUpdatedAt: '2026-10-12T00:00:00Z' },
        claim: { indexed: false, count: 0, lastUpdatedAt: null },
      },
    });
    expect(postgrestClient.calls.rpc[0].params)
      .to.include({ p_brand_id: BRAND_ID, p_min_score: 0.45 });
    expect(postgrestClient.calls.rpc[0].params.p_entity_types).to.deep.equal(['topic']);
    expect(createFrom).to.have.been.calledOnce;
    expect(createFrom.firstCall.args[0].env.AZURE_EMBEDDING_MAX_RETRIES).to.equal('0');
    expect(embedder.createEmbeddings).to.have.been.calledOnceWithExactly(['new store opening in berlin']);
  });
});
