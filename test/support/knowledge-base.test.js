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
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import {
  MAX_KNOWLEDGE_BASE_DOMAINS_PER_BRAND,
  getKnowledgeBaseDomains,
  isKnowledgeBaseEnabled,
  knowledgeBaseUnavailableError,
  mapKnowledgeBaseError,
  normalizeKnowledgeBaseDomain,
  setKnowledgeBaseDomain,
} from '../../src/support/knowledge-base.js';

use(chaiAsPromised);

const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
const BRAND_ID = 'a1111111-1111-4111-b111-111111111111';

// A thenable PostgREST query builder: every filter returns itself; awaiting it (or
// maybeSingle()) resolves to the given result.
function query(result) {
  const q = {
    calls: [],
    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
    maybeSingle: () => Promise.resolve(result),
  };
  ['select', 'eq', 'order', 'limit'].forEach((name) => {
    q[name] = (...args) => {
      q.calls.push([name, ...args]);
      return q;
    };
  });
  return q;
}

const row = (overrides) => ({
  id: 'd1',
  domain: 'who.int',
  source: 'ai_generated',
  urls: ['https://who.int/a'],
  urls_updated_at: '2026-11-19T00:00:00Z',
  reasoning: 'health authority',
  created_at: '2026-11-19T00:00:00Z',
  created_by: 'system',
  updated_at: '2026-11-19T00:00:00Z',
  updated_by: 'system',
  ...overrides,
});

describe('knowledge-base support', () => {
  describe('normalizeKnowledgeBaseDomain', () => {
    const ok = {
      'who.int': 'who.int',
      '  WHO.INT  ': 'who.int',
      'https://www.WHO.int/news/item?x=1#y': 'who.int',
      'http://who.int:8080/path': 'who.int',
      'who.int.': 'who.int',
      'www.who.int': 'who.int',
      'news.bbc.co.uk': 'news.bbc.co.uk',
      'www.com': 'www.com',
      'www.www.who.int': 'who.int',
      'www.www.com': 'www.com',
      'münchen.de': 'xn--mnchen-3ya.de',
    };
    Object.entries(ok).forEach(([input, expected]) => {
      it(`normalizes ${JSON.stringify(input)} to ${expected}`, () => {
        expect(normalizeKnowledgeBaseDomain(input)).to.deep.equal({ domain: expected });
      });
    });

    const bad = [
      undefined, null, 42, '', '   ', 'localhost', '1.2.3.4', 'ftp://who.int',
      'https://user:pw@who.int', 'http://', 'who_int.org', '-who.int',
      `${'a'.repeat(64)}.com`, `${'a.'.repeat(130)}com`, `who.int/${'a'.repeat(2050)}`,
    ];
    bad.forEach((input) => {
      it(`rejects ${JSON.stringify(input)?.slice(0, 40)}`, () => {
        expect(normalizeKnowledgeBaseDomain(input)).to.have.property('error').that.is.a('string');
      });
    });
  });

  describe('isKnowledgeBaseEnabled', () => {
    const client = (result) => ({ from: sinon.stub().returns(query(result)) });

    it('is on when the organization row is true', async () => {
      const postgrestClient = client({ data: [{ brand_id: null, flag_value: true }], error: null });
      expect(await isKnowledgeBaseEnabled({
        organizationId: ORG_ID, brandId: BRAND_ID, postgrestClient,
      }))
        .to.equal(true);
      expect(postgrestClient.from).to.have.been.calledWith('feature_flags');
    });

    it('lets the brand override win over the organization row', async () => {
      const postgrestClient = client({
        data: [{ brand_id: null, flag_value: true }, { brand_id: BRAND_ID, flag_value: false }],
        error: null,
      });
      expect(await isKnowledgeBaseEnabled({
        organizationId: ORG_ID, brandId: BRAND_ID, postgrestClient,
      }))
        .to.equal(false);
    });

    it('is off without a row or for a non-boolean value', async () => {
      expect(await isKnowledgeBaseEnabled({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        postgrestClient: client({ data: [], error: null }),
      })).to.equal(false);
      expect(await isKnowledgeBaseEnabled({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        postgrestClient: client({ data: [{ brand_id: null, flag_value: 'true' }], error: null }),
      })).to.equal(false);
    });
  });

  describe('getKnowledgeBaseDomains', () => {
    it('throws without a client', async () => {
      await expect(getKnowledgeBaseDomains({ organizationId: ORG_ID, brandId: BRAND_ID }))
        .to.be.rejectedWith('PostgREST client is required');
    });

    // Promise.all order: the readiness query first, then the active rows.
    const tableClient = (readiness, domains) => {
      const from = sinon.stub();
      from.onFirstCall().returns(readiness);
      from.onSecondCall().returns(domains);
      return { from };
    };

    it('returns the active rows as one list and counts customer rows', async () => {
      const readinessQuery = query({ data: [{ id: 'd1' }], error: null });
      const domainsQuery = query({
        data: [
          row(),
          row({
            id: 'd2', domain: 'example.org', source: 'customer', urls: null, urls_updated_at: null, reasoning: null, created_by: null, updated_by: null,
          }),
          row({ id: 'd3', domain: 'zz.example', source: 'customer' }),
        ],
        error: null,
      });
      const postgrestClient = tableClient(readinessQuery, domainsQuery);

      const result = await getKnowledgeBaseDomains({
        organizationId: ORG_ID, brandId: BRAND_ID, postgrestClient,
      });

      expect(postgrestClient.from).to.have.been.calledTwice;
      expect(postgrestClient.from).to.always.have.been.calledWith('brand_context_knowledge_base_domains');
      expect(result).to.include({
        ready: true,
        limit: MAX_KNOWLEDGE_BASE_DOMAINS_PER_BRAND,
        customerCount: 2,
      });
      expect(result).to.not.have.property('initializedAt');
      expect(result).to.not.have.property('allow');
      expect(result.domains.map((d) => d.domain)).to.deep.equal(['who.int', 'example.org', 'zz.example']);
      expect(result.domains[0]).to.deep.equal({
        id: 'd1',
        domain: 'who.int',
        source: 'ai_generated',
        urls: ['https://who.int/a'],
        urlsUpdatedAt: '2026-11-19T00:00:00Z',
        reasoning: 'health authority',
        createdAt: '2026-11-19T00:00:00Z',
        createdBy: 'system',
        updatedAt: '2026-11-19T00:00:00Z',
        updatedBy: 'system',
      });
      expect(result.domains[1]).to.include({
        urlsUpdatedAt: null, reasoning: null, createdBy: null, updatedBy: null,
      });
      expect(result.domains[1].urls).to.deep.equal([]);
      expect(domainsQuery.calls).to.deep.include(['eq', 'status', 'active']);
      expect(domainsQuery.calls).to.deep.include(['eq', 'brand_id', BRAND_ID]);
      expect(domainsQuery.calls).to.deep.include(['order', 'domain', { ascending: true }]);
      expect(domainsQuery.calls.filter(([name]) => name === 'order')).to.have.length(1);
      expect(readinessQuery.calls).to.deep.include(['eq', 'organization_id', ORG_ID]);
      expect(readinessQuery.calls).to.deep.include(['limit', 1]);
    });

    it('counts any row, also a deleted one, for readiness', async () => {
      const readinessQuery = query({ data: [{ id: 'd9' }], error: null });
      const result = await getKnowledgeBaseDomains({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        postgrestClient: tableClient(readinessQuery, query({ data: [], error: null })),
      });
      expect(result).to.deep.equal({
        ready: true, limit: 100, customerCount: 0, domains: [],
      });
      expect(readinessQuery.calls.filter(([name]) => name === 'eq').map(([, column]) => column))
        .to.deep.equal(['organization_id', 'brand_id']);
    });

    it('reports not ready with empty lists while the brand has no rows', async () => {
      expect(await getKnowledgeBaseDomains({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        postgrestClient: tableClient(
          query({ data: null, error: null }),
          query({ data: null, error: null }),
        ),
      })).to.deep.equal({
        ready: false, limit: 100, customerCount: 0, domains: [],
      });
    });

    it('throws on a readiness read error', async () => {
      await expect(getKnowledgeBaseDomains({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        postgrestClient: tableClient(query({ data: null, error: { message: 'boom' } }), query({ data: [], error: null })),
      })).to.be.rejectedWith('Failed to read knowledge base readiness: boom');
    });

    it('throws on a domains read error', async () => {
      await expect(getKnowledgeBaseDomains({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        postgrestClient: tableClient(query({ data: [], error: null }), query({ data: null, error: { message: 'bad' } })),
      })).to.be.rejectedWith('Failed to read knowledge base domains: bad');
    });
  });

  describe('knowledgeBaseUnavailableError', () => {
    it('is a 503 knowledge_base_unavailable that is not retryable', () => {
      const cause = new Error('no writer');
      const error = knowledgeBaseUnavailableError(cause);
      expect(error).to.include({ status: 503, code: 'knowledge_base_unavailable', retryable: false });
      expect(error.cause).to.equal(cause);
    });
  });

  describe('mapKnowledgeBaseError', () => {
    const cases = [
      ['55000', 409, 'knowledge_base_not_ready', undefined],
      ['54000', 422, 'knowledge_base_domain_limit_reached', undefined],
      ['P0002', 404, 'knowledge_base_domain_not_found', undefined],
      ['22023', 422, 'knowledge_base_domain_invalid', undefined],
      ['55P03', 503, 'knowledge_base_busy', true],
      ['40001', 503, 'knowledge_base_busy', true],
      ['40P01', 503, 'knowledge_base_busy', true],
      ['PGRST202', 503, 'knowledge_base_unavailable', false],
      ['PGRST203', 503, 'knowledge_base_unavailable', false],
    ];
    cases.forEach(([sqlstate, status, code, retryable]) => {
      it(`maps ${sqlstate} to ${status} ${code}`, () => {
        const cause = { code: sqlstate, message: 'db' };
        const error = mapKnowledgeBaseError(cause, 'who.int');
        expect(error.status).to.equal(status);
        expect(error.code).to.equal(code);
        expect(error.cause).to.equal(cause);
        if (retryable === undefined) {
          expect(error).to.not.have.property('retryable');
        } else {
          expect(error.retryable).to.equal(retryable);
        }
      });
    });

    it('does not map a CHECK or unique failure to an API code', () => {
      const error = mapKnowledgeBaseError({ code: '23514', message: 'new row violates check constraint "x"' }, 'who.int');
      expect(error).to.not.have.property('status');
      expect(error.message).to.equal('Failed to update the knowledge base: new row violates check constraint "x"');
      expect(mapKnowledgeBaseError({ code: '23505', message: 'dup' }, 'who.int')).to.not.have.property('code');
    });

    it('returns a plain error for other codes', () => {
      const error = mapKnowledgeBaseError({ code: 'XX000', message: 'oops' }, 'who.int');
      expect(error).to.not.have.property('status');
      expect(error.message).to.equal('Failed to update the knowledge base: oops');
      expect(mapKnowledgeBaseError(undefined, 'who.int').message)
        .to.equal('Failed to update the knowledge base: undefined');
    });
  });

  describe('setKnowledgeBaseDomain', () => {
    const params = {
      organizationId: ORG_ID,
      brandId: BRAND_ID,
      domain: 'who.int',
      action: 'add',
      updatedBy: 'a@b.com',
    };

    it('throws without a client', async () => {
      await expect(setKnowledgeBaseDomain({ ...params, postgrestClient: {} }))
        .to.be.rejectedWith('PostgREST client is required');
    });

    it('calls the RPC with the limit and returns the row', async () => {
      const rpc = sinon.stub().resolves({
        data: {
          id: 'd1',
          domain: 'who.int',
          source: 'customer',
          status: 'active',
          urls: [],
          urls_updated_at: null,
          reasoning: null,
          created_at: 't0',
          created_by: 'a@b.com',
          updated_at: 't1',
          updated_by: 'a@b.com',
          changed: true,
        },
        error: null,
      });
      const result = await setKnowledgeBaseDomain({ ...params, postgrestClient: { rpc } });
      expect(rpc).to.have.been.calledOnceWith('wrpc_set_knowledge_base_domain', {
        p_organization_id: ORG_ID,
        p_brand_id: BRAND_ID,
        p_domain: 'who.int',
        p_action: 'add',
        p_max_customer_domains: 100,
        p_updated_by: 'a@b.com',
      });
      expect(result).to.deep.equal({
        id: 'd1',
        domain: 'who.int',
        source: 'customer',
        status: 'active',
        urls: [],
        urlsUpdatedAt: null,
        reasoning: null,
        createdAt: 't0',
        createdBy: 'a@b.com',
        updatedAt: 't1',
        updatedBy: 'a@b.com',
        changed: true,
      });
    });

    it('sends delete without a list and reports an unchanged row', async () => {
      const rpc = sinon.stub().resolves({
        data: {
          id: 'd1', domain: 'who.int', source: 'customer', status: 'deleted', changed: false,
        },
        error: null,
      });
      const result = await setKnowledgeBaseDomain({
        ...params, action: 'delete', postgrestClient: { rpc },
      });
      expect(rpc.firstCall.args[1]).to.not.have.property('p_rejected');
      expect(rpc.firstCall.args[1].p_action).to.equal('delete');
      expect(result).to.include({ status: 'deleted', changed: false });
    });

    it('throws the mapped error', async () => {
      const rpc = sinon.stub().resolves({ data: null, error: { code: '54000', message: 'limit' } });
      await expect(setKnowledgeBaseDomain({ ...params, postgrestClient: { rpc } }))
        .to.be.rejected.and.eventually.include({ status: 422, code: 'knowledge_base_domain_limit_reached' });
    });

    it('throws when the RPC returns no row', async () => {
      for (const data of [null, []]) {
        const rpc = sinon.stub().resolves({ data, error: null });
        // eslint-disable-next-line no-await-in-loop
        await expect(setKnowledgeBaseDomain({ ...params, postgrestClient: { rpc } }))
          .to.be.rejectedWith('wrpc_set_knowledge_base_domain returned no row');
      }
    });
  });
});
