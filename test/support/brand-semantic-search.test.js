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
import { hashText, MAX_TEXT_LENGTH } from '@adobe-aem-sites/spacecat-shared-data-access';

import {
  MAX_SELECTOR_BYTES,
  MAX_SELECTOR_FIELDS,
  MAX_SELECTOR_FIELD_LENGTH,
  MAX_SELECTOR_STRING_LENGTH,
  MAX_SEMANTIC_QUERIES,
  parseMetadataSelector,
  parseSemanticQueries,
  parseSemanticTargets,
  searchBrandSemanticIndex,
  searchBrandSemanticIndexResponse,
} from '../../src/support/brand-semantic-search.js';

const BRAND_ID = '3d4e5f6a-7b8c-4d9e-8f0a-1b2c3d4e5f6a';
const INDEX_TABLE = 'brand_semantic_embedding';
const CACHE_TABLE = 'semantic_query_embedding';
const SEARCH_RPC = 'rpc_brand_semantic_search';
const vec = (x) => new Array(1536).fill(x);

/**
 * Chainable, awaitable fake PostgREST client covering the reads and writes the search makes:
 * index stats (`brand_semantic_embedding`), the query-embedding cache and the search RPC.
 * `stats` maps an entity type to `{ count, updatedAt }`; `rpcResults` answers RPC calls in order.
 */
function makePostgrest({
  stats = {}, cache = [], rpcResults = [], statsError = null,
} = {}) {
  const calls = { reads: [], writes: [], rpc: [] };
  const queue = [...rpcResults];
  const from = (table) => {
    const state = { table, eqs: {}, op: 'select' };
    const builder = {
      select(cols, opts) {
        Object.assign(state, { op: 'select', cols, opts });
        return builder;
      },
      upsert(rows) {
        Object.assign(state, { op: 'upsert', rows });
        return builder;
      },
      update(values) {
        Object.assign(state, { op: 'update', values });
        return builder;
      },
      eq(col, value) {
        state.eqs[col] = value;
        return builder;
      },
      in(col, values) {
        state.in = { col, values };
        return builder;
      },
      order() {
        return builder;
      },
      limit() {
        return builder;
      },
      then(resolve, reject) {
        let result = { data: [], error: null };
        if (state.op !== 'select') {
          calls.writes.push(state);
        } else if (table === INDEX_TABLE) {
          calls.reads.push(state);
          const entry = stats[state.eqs.entity_type];
          result = statsError
            ? { data: null, error: statsError }
            : {
              data: entry?.updatedAt ? [{ updated_at: entry.updatedAt }] : [],
              count: entry?.count ?? 0,
              error: null,
            };
        } else {
          calls.reads.push(state);
          result = { data: table === CACHE_TABLE ? cache : [], error: null };
        }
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
      return Promise.resolve(queue.shift() ?? { data: [], error: null });
    },
  };
}

const row = (queryIndex, entityType, id, score) => ({
  query_index: queryIndex,
  id,
  entity_type: entityType,
  source: entityType === 'topic' ? 'semrush' : 's3',
  source_id: `src-${id}`,
  metadata: { week: '2026-W41', displayText: `Text ${id}` },
  score,
});

const match = (id, entityType, score) => ({
  id,
  source: entityType === 'topic' ? 'semrush' : 's3',
  sourceId: `src-${id}`,
  metadata: { displayText: `Text ${id}`, week: '2026-W41' },
  score,
});

describe('brand-semantic-search support', () => {
  let sandbox;
  let embedder;
  let getEmbeddingClient;
  let log;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    embedder = {
      createEmbeddings: sandbox.stub().callsFake(async (texts) => texts.map(() => vec(0.1))),
    };
    getEmbeddingClient = sandbox.stub().returns(embedder);
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  const search = (pg, body) => searchBrandSemanticIndex(pg, getEmbeddingClient, {
    brandId: BRAND_ID, body, defaultMinScore: 0.4, log,
  });

  describe('parseSemanticQueries', () => {
    it('rejects a missing, empty or oversized list', () => {
      expect(parseSemanticQueries(undefined)).to.deep.equal({ error: 'queries must be a non-empty array' });
      expect(parseSemanticQueries('event')).to.deep.equal({ error: 'queries must be a non-empty array' });
      expect(parseSemanticQueries([])).to.deep.equal({ error: 'queries must be a non-empty array' });
      expect(parseSemanticQueries(new Array(MAX_SEMANTIC_QUERIES + 1).fill('x')))
        .to.deep.equal({ error: `queries must contain at most ${MAX_SEMANTIC_QUERIES} entries` });
    });

    it('keeps unusable entries as null so positions do not shift', () => {
      // eslint-disable-next-line no-sparse-arrays
      const { keys } = parseSemanticQueries(['  Store  Opening ', 7, '   ', null, , 'Recall']);
      expect(keys).to.deep.equal(['store opening', null, null, null, null, 'recall']);
    });

    it('truncates long entries to MAX_TEXT_LENGTH before normalizing', () => {
      const { keys } = parseSemanticQueries([`${'a'.repeat(MAX_TEXT_LENGTH)}tail`]);
      expect(keys[0]).to.equal('a'.repeat(MAX_TEXT_LENGTH));
    });
  });

  describe('parseSemanticTargets', () => {
    const error = 'targets must be a non-empty array of: topic, claim';

    it('rejects a missing, empty, unknown or sparse list', () => {
      expect(parseSemanticTargets(undefined)).to.deep.equal({ error });
      expect(parseSemanticTargets('topic')).to.deep.equal({ error });
      expect(parseSemanticTargets([])).to.deep.equal({ error });
      expect(parseSemanticTargets(['topic', 'prompt'])).to.deep.equal({ error });
      // eslint-disable-next-line no-sparse-arrays
      expect(parseSemanticTargets(['topic', , 'claim'])).to.deep.equal({ error });
    });

    it('dedupes the targets', () => {
      expect(parseSemanticTargets(['claim', 'topic', 'claim'])).to.deep.equal({ targets: ['claim', 'topic'] });
    });
  });

  describe('parseMetadataSelector', () => {
    const parse = (raw) => parseMetadataSelector(raw, 'prioritize', ['topic', 'claim']);
    const fieldsError = `prioritize.claim must be an object with 1 to ${MAX_SELECTOR_FIELDS} fields`;

    it('accepts an absent or empty selector as none', () => {
      expect(parse(undefined)).to.deep.equal({ selector: undefined });
      expect(parse({})).to.deep.equal({ selector: undefined });
    });

    it('accepts scalar fields per requested target, including unknown field names', () => {
      const raw = { claim: { hasRecommendation: true, numClaims: 3, model: 'gpt-4.1' }, topic: { unknown: 'x' } };
      expect(parse(raw)).to.deep.equal({ selector: raw });
    });

    it('rejects a selector that is not an object keyed by requested targets', () => {
      expect(parse(null)).to.deep.equal({ error: 'prioritize must be an object keyed by target' });
      expect(parse([{ claim: {} }])).to.deep.equal({ error: 'prioritize must be an object keyed by target' });
      expect(parseMetadataSelector({ claim: { a: 1 } }, 'filter', ['topic']))
        .to.deep.equal({ error: 'filter keys must be targets listed in targets' });
    });

    it('rejects a target value that is not an object of 1 to the maximum fields', () => {
      const tooMany = Object.fromEntries(Array.from({ length: MAX_SELECTOR_FIELDS + 1 }, (_, i) => [`f${i}`, i]));
      expect(parse({ claim: true })).to.deep.equal({ error: fieldsError });
      expect(parse({ claim: {} })).to.deep.equal({ error: fieldsError });
      expect(parse({ claim: tooMany })).to.deep.equal({ error: fieldsError });
    });

    it('rejects blank, padded, long, control-character or displayText field names', () => {
      const error = `prioritize.claim field names must be 1 to ${MAX_SELECTOR_FIELD_LENGTH} characters, without control characters or surrounding whitespace, and not displayText`;
      [' ', ' model', 'model ', 'mo\u0000del', 'mo\ndel', 'f'.repeat(MAX_SELECTOR_FIELD_LENGTH + 1), 'displayText'].forEach((field) => {
        expect(parse({ claim: { [field]: 1 } })).to.deep.equal({ error });
      });
    });

    it('rejects values that are not scalars, are too long or hold control characters', () => {
      const error = `prioritize.claim values must be strings of at most ${MAX_SELECTOR_STRING_LENGTH} characters without control characters, finite numbers or booleans`;
      [null, [true], { a: 1 }, Number.NaN, 'x'.repeat(MAX_SELECTOR_STRING_LENGTH + 1), 'a\u0000b'].forEach((v) => {
        expect(parse({ claim: { v } })).to.deep.equal({ error });
      });
    });

    it('does not echo the field name in errors', () => {
      expect(parse({ claim: { 模型: null } }).error).to.not.include('模型');
      expect(parse({ claim: { 'a\r\nb': 1 } }).error).to.not.include('a\r\nb');
    });

    it('rejects a selector over the size cap', () => {
      const error = `prioritize must be at most ${MAX_SELECTOR_BYTES} bytes as JSON`;
      const big = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`f${i}`, 'x'.repeat(250)]));
      expect(parse({ claim: big })).to.deep.equal({ error });
      // Under the cap in characters, over it in UTF-8 bytes (3 per character).
      const wide = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`f${i}`, '模'.repeat(200)]));
      expect(JSON.stringify({ claim: wide }).length).to.be.below(MAX_SELECTOR_BYTES);
      expect(parse({ claim: wide })).to.deep.equal({ error });
    });
  });

  describe('searchBrandSemanticIndex', () => {
    it('returns validation errors before touching the index or the embedder', async () => {
      const pg = makePostgrest();
      expect(await search(pg, {})).to.deep.equal({ error: 'queries must be a non-empty array' });
      expect(await search(pg, { queries: ['a'] }))
        .to.deep.equal({ error: 'targets must be a non-empty array of: topic, claim' });
      expect(await search(pg, { queries: ['a'], targets: ['topic'], k: 101 }))
        .to.deep.equal({ error: 'k must be an integer between 1 and 100' });
      expect(await search(pg, { queries: ['a'], targets: ['topic'], minScore: 2 }))
        .to.deep.equal({ error: 'minScore must be a number between 0 and 1' });
      expect(await search(pg, { queries: ['a'], targets: ['topic'], filter: { claim: { a: 1 } } }))
        .to.deep.equal({ error: 'filter keys must be targets listed in targets' });
      expect(await search(pg, { queries: ['a'], targets: ['topic'], prioritize: 'x' }))
        .to.deep.equal({ error: 'prioritize must be an object keyed by target' });
      expect(pg.calls.reads).to.have.length(0);
      expect(getEmbeddingClient).to.not.have.been.called;
    });

    it('passes filter and prioritize for the searched targets and logs the applied ones', async () => {
      const pg = makePostgrest({
        stats: { claim: { count: 4, updatedAt: '2026-10-12T00:00:00Z' } },
        rpcResults: [{ data: [row(0, 'claim', 'c2', 0.6), row(0, 'claim', 'c1', 0.9)], error: null }],
      });
      const out = await search(pg, {
        queries: ['a'],
        targets: ['topic', 'claim'],
        filter: { topic: { model: 'gpt-4.1' }, claim: { model: 'gpt-4.1' } },
        prioritize: { claim: { hasRecommendation: true } },
      });

      expect(pg.calls.rpc[0].params.p_entity_types).to.deep.equal(['claim']);
      expect(pg.calls.rpc[0].params.p_filter).to.deep.equal({ claim: { model: 'gpt-4.1' } });
      expect(pg.calls.rpc[0].params.p_prioritize)
        .to.deep.equal({ claim: { hasRecommendation: true } });
      expect(out.response.results[0].claims.map((m) => m.id)).to.deep.equal(['c2', 'c1']);
      expect(log.info).to.have.been.calledWithMatch('filter=claim prioritize=claim');
    });

    it('sends only the selector that was given', async () => {
      const pg = makePostgrest({ stats: { claim: { count: 1, updatedAt: '2026-10-12T00:00:00Z' } } });
      await search(pg, {
        queries: ['a'], targets: ['claim'], prioritize: { claim: { hasRecommendation: true } },
      });
      expect(pg.calls.rpc[0].params.p_prioritize)
        .to.deep.equal({ claim: { hasRecommendation: true } });
      expect(pg.calls.rpc[0].params).to.not.have.property('p_filter');
    });

    it('omits the selectors when none applies to a searched target', async () => {
      const pg = makePostgrest({ stats: { claim: { count: 1, updatedAt: '2026-10-12T00:00:00Z' } } });
      await search(pg, {
        queries: ['a'], targets: ['topic', 'claim'], prioritize: { topic: { model: 'm' } },
      });
      expect(pg.calls.rpc[0].params).to.not.have.any.keys('p_filter', 'p_prioritize');
      expect(log.info).to.have.been.calledWithMatch('filter=- prioritize=-');
    });

    it('searches the distinct queries and groups the matches per query and target', async () => {
      const pg = makePostgrest({
        stats: {
          topic: { count: 12, updatedAt: '2026-10-12T00:00:00Z' },
          claim: { count: 3, updatedAt: '2026-10-13T00:00:00Z' },
        },
        rpcResults: [{
          data: [
            row(0, 'claim', 'c1', 0.7),
            row(0, 'topic', 't1', 0.9),
            row(0, 'topic', 't2', 0.6),
          ],
          error: null,
        }],
      });
      const out = await search(pg, {
        queries: ['Store opening', 'weather', 'store  OPENING', ''],
        targets: ['topic', 'claim'],
        k: 5,
        minScore: 0.55,
      });

      expect(embedder.createEmbeddings).to.have.been.calledOnceWithExactly(['store opening', 'weather']);
      expect(pg.calls.rpc).to.have.length(1);
      expect(pg.calls.rpc[0].name).to.equal(SEARCH_RPC);
      expect(pg.calls.rpc[0].params).to.include({
        p_brand_id: BRAND_ID, p_limit: 5, p_min_score: 0.55,
      });
      expect(pg.calls.rpc[0].params.p_entity_types).to.deep.equal(['topic', 'claim']);
      expect(pg.calls.rpc[0].params.p_query_embeddings).to.have.length(2);

      const firstMatches = {
        topics: [match('t1', 'topic', 0.9), match('t2', 'topic', 0.6)],
        claims: [match('c1', 'claim', 0.7)],
      };
      expect(out.response).to.deep.equal({
        results: [
          { queryIndex: 0, ...firstMatches },
          { queryIndex: 2, ...firstMatches },
        ],
        unmatchedQueryIndexes: [1, 3],
        index: {
          topic: { indexed: true, count: 12, lastUpdatedAt: '2026-10-12T00:00:00Z' },
          claim: { indexed: true, count: 3, lastUpdatedAt: '2026-10-13T00:00:00Z' },
        },
      });
      expect(Object.keys(out.response.results[0].topics[0].metadata)[0]).to.equal('displayText');
      expect(log.info).to.have.been.calledWithMatch(
        `[brand-semantic-search] brandId=${BRAND_ID} targets=topic,claim searched=topic,claim queries=4 distinct=2 k=5 minScore=0.55 cacheHits=0 cacheMisses=2`,
      );
      expect(log.info).to.have.been.calledWithMatch('matches=6 matches.topic=4 matches.claim=2 unmatched=2');
    });

    it('caches newly embedded queries and reuses cached vectors', async () => {
      const pg = makePostgrest({
        stats: { topic: { count: 1, updatedAt: '2026-10-12T00:00:00Z' } },
        cache: [{ text_hash: hashText('cached'), embedding: `[${vec(0.2).join(',')}]` }],
      });
      await search(pg, { queries: ['Cached', 'Fresh'], targets: ['topic'] });

      expect(embedder.createEmbeddings).to.have.been.calledOnceWithExactly(['fresh']);
      const cacheWrite = pg.calls.writes.find((w) => w.table === CACHE_TABLE && w.op === 'upsert');
      expect(cacheWrite.rows.map((r) => r.text)).to.deep.equal(['fresh']);
      expect(log.info).to.have.been.calledWithMatch('cacheHits=1 cacheMisses=1');
    });

    it('uses the default minScore and k when omitted', async () => {
      const pg = makePostgrest({ stats: { claim: { count: 1, updatedAt: '2026-10-12T00:00:00Z' } } });
      const out = await search(pg, { queries: ['a'], targets: ['claim'] });
      expect(pg.calls.rpc[0].params).to.include({ p_limit: 10, p_min_score: 0.4 });
      expect(out.response.results).to.deep.equal([]);
      expect(out.response.unmatchedQueryIndexes).to.deep.equal([0]);
    });

    it('searches only the indexed targets but reports every requested one', async () => {
      const pg = makePostgrest({
        stats: { topic: { count: 2, updatedAt: '2026-10-12T00:00:00Z' } },
        rpcResults: [{ data: [row(0, 'topic', 't1', 0.8)], error: null }],
      });
      const out = await search(pg, { queries: ['a'], targets: ['topic', 'claim'] });

      expect(pg.calls.rpc[0].params.p_entity_types).to.deep.equal(['topic']);
      expect(out.response.results).to.deep.equal([
        { queryIndex: 0, topics: [match('t1', 'topic', 0.8)], claims: [] },
      ]);
      expect(out.response.index.claim)
        .to.deep.equal({ indexed: false, count: 0, lastUpdatedAt: null });
    });

    it('embeds nothing when no requested target is indexed', async () => {
      const pg = makePostgrest();
      const out = await search(pg, { queries: ['a', 'b'], targets: ['topic', 'claim'] });

      expect(getEmbeddingClient).to.not.have.been.called;
      expect(pg.calls.rpc).to.have.length(0);
      expect(pg.calls.reads.map((r) => r.eqs.entity_type)).to.deep.equal(['topic', 'claim']);
      expect(out.response).to.deep.equal({
        results: [],
        unmatchedQueryIndexes: [0, 1],
        index: {
          topic: { indexed: false, count: 0, lastUpdatedAt: null },
          claim: { indexed: false, count: 0, lastUpdatedAt: null },
        },
      });
      expect(log.info).to.have.been.calledWithMatch('searched= queries=2 distinct=2 k=10 ');
      expect(log.info).to.have.been.calledWithMatch('cacheHits=0 cacheMisses=0');
    });

    it('embeds nothing when no query is usable', async () => {
      const pg = makePostgrest({ stats: { topic: { count: 1, updatedAt: '2026-10-12T00:00:00Z' } } });
      const out = await search(pg, { queries: ['  ', 3], targets: ['topic'] });
      expect(getEmbeddingClient).to.not.have.been.called;
      expect(out.response.unmatchedQueryIndexes).to.deep.equal([0, 1]);
    });

    it('waits for the cache writes and rethrows when the search fails', async () => {
      const pg = makePostgrest({
        stats: { topic: { count: 1, updatedAt: '2026-10-12T00:00:00Z' } },
        rpcResults: [{ data: null, error: { message: 'boom' } }],
      });
      const err = await search(pg, { queries: ['a'], targets: ['topic'] }).catch((e) => e);
      expect(err).to.be.instanceOf(Error);
      expect(err.message).to.include('Failed brand semantic search');
      expect(pg.calls.writes.some((w) => w.table === CACHE_TABLE)).to.equal(true);
    });
  });

  describe('searchBrandSemanticIndexResponse', () => {
    const respond = (pg, body) => searchBrandSemanticIndexResponse(pg, getEmbeddingClient, {
      brandId: BRAND_ID, body, log,
    });

    it('returns 200 with the search response', async () => {
      const res = await respond(makePostgrest(), { queries: ['a'], targets: ['topic'] });
      expect(res.status).to.equal(200);
      expect(await res.json()).to.deep.equal({
        results: [],
        unmatchedQueryIndexes: [0],
        index: { topic: { indexed: false, count: 0, lastUpdatedAt: null } },
      });
    });

    it('returns 400 for a validation error', async () => {
      const res = await respond(makePostgrest(), { queries: [] });
      expect(res.status).to.equal(400);
      expect(res.headers.get('x-error')).to.equal('queries must be a non-empty array');
    });

    it('returns 503 when the embedding call fails', async () => {
      embedder.createEmbeddings.rejects(new Error('azure down'));
      const pg = makePostgrest({ stats: { topic: { count: 1, updatedAt: '2026-10-12T00:00:00Z' } } });
      const res = await respond(pg, { queries: ['a'], targets: ['topic'] });
      expect(res.status).to.equal(503);
      expect(await res.json()).to.deep.equal({ message: 'Semantic search is temporarily unavailable' });
      expect(log.error).to.have.been.calledWithMatch(new RegExp(`\\[brand-semantic-search\\] embedding unavailable for brand ${BRAND_ID} \\(misses=1, durationMs=\\d+\\)`));
    });

    it('returns 500 without leaking the upstream error', async () => {
      const pg = makePostgrest({ statsError: { message: 'db down' } });
      const res = await respond(pg, { queries: ['a'], targets: ['topic'] });
      expect(res.status).to.equal(500);
      expect(await res.json()).to.deep.equal({ message: 'Error searching the brand semantic index' });
      expect(log.error).to.have.been.calledWithMatch(`[brand-semantic-search] search failed for brand ${BRAND_ID}`);
    });
  });
});
