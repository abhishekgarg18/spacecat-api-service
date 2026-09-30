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
import esmock from 'esmock';

use(chaiAsPromised);

const SITE = 'site-1';
const PG = { id: 'pg' };
const vec = (x) => new Array(1536).fill(x);

describe('lookup-by-topic support', () => {
  const sandbox = sinon.createSandbox();
  let mod;
  let lookupVectorStub;
  let getQueryEmbeddingStub;
  let lookupVectorsStub;
  let getQueryEmbeddingsStub;
  let upsertQueryEmbeddingsStub;
  let touchQueryEmbeddingsStub;
  let embeddingClient;
  let getEmbeddingClient;
  let log;

  beforeEach(async () => {
    // Per-topic fakes behind the batched helpers: call i answers the i-th distinct topic.
    lookupVectorStub = sandbox.stub().resolves([]);
    getQueryEmbeddingStub = sandbox.stub().resolves(null); // default: cache miss
    lookupVectorsStub = sandbox.stub().callsFake((pg, { vectors, ...params }) => Promise.all(
      vectors.map((vector) => lookupVectorStub(pg, { ...params, vector })),
    ));
    getQueryEmbeddingsStub = sandbox.stub().callsFake((pg, { texts, ...params }) => Promise.all(
      texts.map((text) => getQueryEmbeddingStub(pg, { ...params, text })),
    ));
    upsertQueryEmbeddingsStub = sandbox.stub().resolves([]);
    touchQueryEmbeddingsStub = sandbox.stub().resolves();
    embeddingClient = {
      createEmbeddings: sandbox.stub().callsFake(async (inputs) => inputs.map(() => vec(1))),
    };
    getEmbeddingClient = sandbox.stub().callsFake(() => embeddingClient);
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    mod = await esmock('../../src/support/lookup-by-topic.js', {
      '@adobe/spacecat-shared-data-access': {
        lookupOpportunitiesByVectors: lookupVectorsStub,
        getQueryEmbeddings: getQueryEmbeddingsStub,
        upsertQueryEmbeddings: upsertQueryEmbeddingsStub,
        touchQueryEmbeddings: touchQueryEmbeddingsStub,
      },
    });
  });

  afterEach(() => {
    sandbox.restore();
  });

  const opp = (id, status = 'NEW') => ({
    id,
    status,
    siteId: SITE,
    dto: {
      id, type: 'cited-analysis', status, title: `t-${id}`, updatedAt: '2026-01-01', data: { big: id },
    },
  });

  const fetchFrom = (list) => {
    const byId = new Map(list.map((e) => [e.id, e]));
    return async (ids) => ids.map((id) => byId.get(id)).filter(Boolean);
  };

  const topicCfg = (over = {}) => ({
    siteId: SITE,
    rawTopics: over.rawTopics,
    params: over.params ?? {},
    defaultMinScore: over.defaultMinScore ?? 0.1,
    allowedEntityTypes: over.allowedEntityTypes,
    embeddingTimeoutMs: over.embeddingTimeoutMs,
    log,
    validStatuses: ['NEW', 'IN_PROGRESS', 'IGNORED', 'RESOLVED'],
    defaultExcludedStatuses: ['IGNORED'],
    fetchEntities: over.fetchEntities ?? fetchFrom([]),
    filterEntities: over.filterEntities,
    getId: (e) => e.id,
    getStatus: (e) => e.status,
    toFullDto: (e) => e.dto,
    lightweightFields: ['id', 'type', 'status', 'title', 'updatedAt'],
    mapKey: 'opportunities',
  });

  const run = (over = {}) => mod.lookupByTopic(PG, getEmbeddingClient, topicCfg(over));
  const VISIBLE_STATUSES = ['NEW', 'IN_PROGRESS', 'RESOLVED'];

  describe('parseLookupTopics', () => {
    it('rejects a non-array', () => {
      expect(mod.parseLookupTopics('x')).to.deep.equal({ error: 'topics must be an array' });
    });
    it('rejects more than 100 entries', () => {
      expect(mod.parseLookupTopics(Array.from({ length: 101 }, (_, i) => `t${i}`)).error).to.match(/at most 100/);
    });
    it('drops non-string / empty / oversized entries', () => {
      const longTopic = 'a'.repeat(2049);
      expect(mod.parseLookupTopics(['a', '', '  ', 3, null, longTopic, 'b'])).to.deep.equal({ topics: ['a', 'b'] });
    });
  });

  describe('parseTopicK', () => {
    it('defaults to 10 when absent', () => {
      expect(mod.parseTopicK(undefined)).to.deep.equal({ k: 10 });
    });
    it('accepts an in-range integer (number or string)', () => {
      expect(mod.parseTopicK(25)).to.deep.equal({ k: 25 });
      expect(mod.parseTopicK('25')).to.deep.equal({ k: 25 });
    });
    it('rejects out-of-range, non-integer, or float', () => {
      expect(mod.parseTopicK(0).error).to.match(/between 1 and 100/);
      expect(mod.parseTopicK(101).error).to.match(/between 1 and 100/);
      expect(mod.parseTopicK('abc').error).to.match(/between 1 and 100/);
      expect(mod.parseTopicK(2.5).error).to.match(/between 1 and 100/);
    });
  });

  describe('parseMinScore', () => {
    it('defaults to the supplied default when absent', () => {
      expect(mod.parseMinScore(undefined, 0.2)).to.deep.equal({ minScore: 0.2 });
    });
    it('accepts an in-range number', () => {
      expect(mod.parseMinScore('0.5', 0.1)).to.deep.equal({ minScore: 0.5 });
      expect(mod.parseMinScore(0, 0.1)).to.deep.equal({ minScore: 0 });
    });
    it('rejects out-of-range, non-numeric, or a non-number/string type', () => {
      expect(mod.parseMinScore('-0.1', 0.1).error).to.match(/between 0 and 1/);
      expect(mod.parseMinScore('abc', 0.1).error).to.match(/between 0 and 1/);
      expect(mod.parseMinScore({}, 0.1).error).to.match(/between 0 and 1/);
      expect(mod.parseMinScore('  ', 0.1).error).to.match(/between 0 and 1/);
    });
  });

  describe('parseSourceTypes', () => {
    it('defaults to topic when omitted', () => {
      expect(mod.parseSourceTypes(undefined)).to.deep.equal({ sourceTypes: ['topic'] });
    });
    it('accepts and dedups registry values', () => {
      expect(mod.parseSourceTypes(['topic', 'topic'])).to.deep.equal({ sourceTypes: ['topic'] });
    });
    it('rejects null, empty, non-arrays, and unknown values', () => {
      expect(mod.parseSourceTypes(null).error).to.equal('sourceTypes must be an array');
      expect(mod.parseSourceTypes('topic').error).to.equal('sourceTypes must be an array');
      expect(mod.parseSourceTypes([]).error).to.equal('sourceTypes must be a non-empty array');
      expect(mod.parseSourceTypes(['*']).error).to.equal('sourceTypes must only contain: topic');
      expect(mod.parseSourceTypes(['topic', null]).error).to.equal('sourceTypes must only contain: topic');
      // eslint-disable-next-line no-sparse-arrays
      expect(mod.parseSourceTypes([, 'topic']).error).to.equal('sourceTypes must only contain: topic');
    });
  });

  describe('parseEntityTypes', () => {
    it('searches all entity types when omitted, null, or empty', () => {
      expect(mod.parseEntityTypes(undefined)).to.deep.equal({ entityTypes: [] });
      expect(mod.parseEntityTypes(null)).to.deep.equal({ entityTypes: [] });
      expect(mod.parseEntityTypes([])).to.deep.equal({ entityTypes: [] });
    });
    it('accepts and dedups registry values', () => {
      expect(mod.parseEntityTypes(['reddit-analysis', 'cited-analysis', 'reddit-analysis']))
        .to.deep.equal({ entityTypes: ['reddit-analysis', 'cited-analysis'] });
    });
    it('rejects non-arrays and unknown values', () => {
      expect(mod.parseEntityTypes('cited-analysis').error).to.equal('entityTypes must be an array');
      expect(mod.parseEntityTypes(['cited-analysis', '*']).error)
        .to.equal('entityTypes must only contain: cited-analysis, reddit-analysis, youtube-analysis');
      expect(mod.parseEntityTypes(new Array(1)).error)
        .to.equal('entityTypes must only contain: cited-analysis, reddit-analysis, youtube-analysis');
    });
  });

  describe('lookupByTopic validation errors', () => {
    it('surfaces a sourceTypes error', async () => {
      expect((await run({ rawTopics: ['a'], params: { sourceTypes: ['claim'] } })).error)
        .to.equal('sourceTypes must only contain: topic');
      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
    });
    it('surfaces an entityTypes error', async () => {
      expect((await run({ rawTopics: ['a'], params: { entityTypes: ['broken-backlinks'] } })).error)
        .to.equal('entityTypes must only contain: cited-analysis, reddit-analysis, youtube-analysis');
      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
    });
    it('surfaces a topics error', async () => {
      expect(await run({ rawTopics: 'x' })).to.deep.equal({ error: 'topics must be an array' });
    });
    it('surfaces a status error', async () => {
      expect((await run({ rawTopics: ['a'], params: { status: 'BOGUS' } })).error).to.match(/Invalid status/);
    });
    it('surfaces a k error', async () => {
      expect((await run({ rawTopics: ['a'], params: { k: 999 } })).error).to.match(/k must be/);
    });
    it('surfaces a minScore error', async () => {
      expect((await run({ rawTopics: ['a'], params: { minScore: 5 } })).error).to.match(/minScore must be/);
    });
    it('returns an empty response for an empty/all-dropped topic list', async () => {
      expect(await run({ rawTopics: ['', '  '] })).to.deep.equal({ response: { results: [], opportunities: {}, unmatchedTopics: [] } });
      expect(getEmbeddingClient).to.not.have.been.called;
      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
    });
    it('rejects topics x k above the match cap before any embed/search', async () => {
      const rawTopics = Array.from({ length: 100 }, (_, i) => `t${i}`);
      expect((await run({ rawTopics, params: { k: 11 } })).error)
        .to.equal('topics count x k must be at most 1000 (got 100 x 11)');
      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
      expect(getQueryEmbeddingsStub).to.not.have.been.called;
    });
    it('accepts topics x k exactly at the match cap', async () => {
      const rawTopics = Array.from({ length: 10 }, (_, i) => `t${i}`);
      expect((await run({ rawTopics, params: { k: 100 } })).error).to.equal(undefined);
    });
    it('rejects a non-string fields param before any embed/search', async () => {
      const res = await run({ rawTopics: ['a'], params: { fields: 123 } });
      expect(res.error).to.equal('fields must be a string');
      expect(getEmbeddingClient).to.not.have.been.called;
      expect(getQueryEmbeddingsStub).to.not.have.been.called;
      expect(lookupVectorsStub).to.not.have.been.called;
    });

    it('rejects too many fields before any embed/search', async () => {
      const fields = Array.from({ length: 51 }, (_, i) => `f${i}`).join(',');
      const res = await run({ rawTopics: ['a'], params: { fields } });
      expect(res.error).to.match(/Too many fields requested/);
      expect(getEmbeddingClient).to.not.have.been.called;
    });
  });

  describe('lookupByTopic visibility filters', () => {
    it('searches the requested entityTypes when the caller is unrestricted', async () => {
      await run({ rawTopics: ['a'], allowedEntityTypes: null });
      expect(lookupVectorsStub.firstCall.args[1].entityTypes).to.deep.equal([]);
    });

    it('narrows "all types" to the registry types the caller may see', async () => {
      await run({ rawTopics: ['a'], allowedEntityTypes: ['reddit-analysis', 'broken-backlinks'] });
      expect(lookupVectorsStub.firstCall.args[1].entityTypes).to.deep.equal(['reddit-analysis']);
    });

    it('intersects requested entityTypes with the visible ones', async () => {
      await run({
        rawTopics: ['a'],
        params: { entityTypes: ['cited-analysis', 'reddit-analysis'] },
        allowedEntityTypes: ['reddit-analysis'],
      });
      expect(lookupVectorsStub.firstCall.args[1].entityTypes).to.deep.equal(['reddit-analysis']);
    });

    it('returns every topic unmatched, without embedding or searching, when no type is visible', async () => {
      const res = await run({ rawTopics: ['a', 'b', 'a'], allowedEntityTypes: ['broken-backlinks'] });
      expect(res.response).to.deep.equal({ results: [], opportunities: {}, unmatchedTopics: ['a', 'b'] });
      expect(getEmbeddingClient).to.not.have.been.called;
      expect(getQueryEmbeddingsStub).to.not.have.been.called;
      expect(lookupVectorsStub).to.not.have.been.called;
    });

    it('forwards the visible statuses to the search by default', async () => {
      await run({ rawTopics: ['a'] });
      expect(lookupVectorsStub.firstCall.args[1].statuses).to.deep.equal(VISIBLE_STATUSES);
    });

    it('searches the explicitly requested statuses', async () => {
      await run({ rawTopics: ['a'], params: { status: 'IGNORED' } });
      expect(lookupVectorsStub.firstCall.args[1].statuses).to.deep.equal(['IGNORED']);
    });
  });

  describe('lookupByTopic search', () => {
    it('passes the parsed sourceTypes and entityTypes to the shared search', async () => {
      lookupVectorStub.resolves([]);
      await run({
        rawTopics: ['pricing'],
        params: { sourceTypes: ['topic', 'topic'], entityTypes: ['reddit-analysis'] },
      });
      expect(lookupVectorsStub).to.have.been.calledOnce;
      const args = lookupVectorsStub.firstCall.args[1];
      expect(args.sourceTypes).to.deep.equal(['topic']);
      expect(args.entityTypes).to.deep.equal(['reddit-analysis']);
    });

    it('embeds a cache miss, caches it, runs ANN, projects survivors, and logs', async () => {
      embeddingClient.createEmbeddings.resolves([vec(0.1)]);
      lookupVectorStub.resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.9 },
        { entityId: 'o2', entityType: 'cited-analysis', score: 0.7 },
      ]);
      const res = await run({ rawTopics: ['pricing'], fetchEntities: fetchFrom([opp('o1'), opp('o2')]) });

      expect(embeddingClient.createEmbeddings).to.have.been.calledOnceWith(['pricing']);
      expect(embeddingClient.createEmbeddings.firstCall.args[1]).to.equal(undefined); // native dims
      expect(getQueryEmbeddingsStub).to.have.been.calledOnceWith(PG, {
        texts: ['pricing'], model: 'azure/text-embedding-3-small', dims: 1536,
      });
      expect(upsertQueryEmbeddingsStub).to.have.been.calledOnceWith(PG, {
        entries: [{ text: 'pricing', vector: vec(0.1) }], model: 'azure/text-embedding-3-small', dims: 1536,
      });
      expect(lookupVectorsStub).to.have.been.calledOnceWith(PG, {
        siteId: SITE,
        sourceTypes: ['topic'],
        entityTypes: [],
        statuses: VISIBLE_STATUSES,
        vectors: [vec(0.1)],
        model: 'azure/text-embedding-3-small',
        dims: 1536,
        k: 10,
        minScore: 0.1,
      });
      expect(res.response.results).to.deep.equal([
        { topic: 'pricing', matches: [{ opportunityId: 'o1', score: 0.9 }, { opportunityId: 'o2', score: 0.7 }] },
      ]);
      expect(res.response.unmatchedTopics).to.deep.equal([]);
      expect(res.response.opportunities.o1).to.deep.equal({
        id: 'o1', type: 'cited-analysis', status: 'NEW', title: 't-o1', updatedAt: '2026-01-01',
      });
      expect(log.info).to.have.been.calledWithMatch(/\[lookup-by-topic\].*cacheHits=0 cacheMisses=1/);
    });

    it('throws EmbeddingUnavailableError when the embedding response length does not match the inputs', async () => {
      embeddingClient.createEmbeddings.resolves([vec(0.1)]); // 1 vector for 2 misses
      const err = await run({ rawTopics: ['alpha', 'beta'] }).catch((e) => e);
      expect(err).to.be.instanceOf(mod.EmbeddingUnavailableError);
      expect(err.message).to.match(/Embedding response length mismatch: expected 2, got 1/);
      expect(err.misses).to.equal(2);
      expect(lookupVectorsStub).to.not.have.been.called;
    });

    it('throws EmbeddingUnavailableError before caching/searching when a vector has the wrong dimension', async () => {
      embeddingClient.createEmbeddings.resolves([vec(0.1), new Array(3072).fill(0.1)]);
      const err = await run({ rawTopics: ['alpha', 'beta'] }).catch((e) => e);
      expect(err).to.be.instanceOf(mod.EmbeddingUnavailableError);
      expect(err.message).to.match(/Embedding dimension mismatch: expected 1536, got 3072/);
      expect(upsertQueryEmbeddingsStub).to.not.have.been.called;
      expect(lookupVectorsStub).to.not.have.been.called;
    });

    it('throws EmbeddingUnavailableError on a non-array vector entry', async () => {
      embeddingClient.createEmbeddings.resolves([null]);
      await expect(run({ rawTopics: ['alpha'] }))
        .to.be.rejectedWith(mod.EmbeddingUnavailableError, /Embedding dimension mismatch: expected 1536, got undefined/);
    });

    it('searches every distinct topic in one batched call and propagates its failure', async () => {
      lookupVectorsStub.rejects(new Error('rpc boom'));
      const rawTopics = Array.from({ length: 25 }, (_, i) => `t${i}`);
      await expect(run({ rawTopics })).to.be.rejectedWith('rpc boom');
      expect(getQueryEmbeddingsStub).to.have.been.calledOnce;
      expect(lookupVectorsStub).to.have.been.calledOnce;
      expect(lookupVectorsStub.firstCall.args[1].vectors).to.have.length(25);
    });

    it('awaits the cache writes even when the search fails', async () => {
      let upsertSettled = false;
      upsertQueryEmbeddingsStub.callsFake(() => new Promise((resolve) => {
        setTimeout(() => {
          upsertSettled = true;
          resolve([]);
        }, 5);
      }));
      lookupVectorsStub.rejects(new Error('rpc boom'));
      await expect(run({ rawTopics: ['a'] })).to.be.rejectedWith('rpc boom');
      expect(upsertSettled).to.equal(true);
    });

    it('uses the durable cache on a hit and bumps last_access (no embed)', async () => {
      getQueryEmbeddingStub.resolves({ vector: vec(0.3), textHash: 'h' });
      lookupVectorStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.8 }]);
      const res = await run({ rawTopics: ['pricing'], fetchEntities: fetchFrom([opp('o1')]) });

      expect(embeddingClient.createEmbeddings).to.not.have.been.called;
      expect(touchQueryEmbeddingsStub).to.have.been.calledOnceWith(PG, {
        textHashes: ['h'], model: 'azure/text-embedding-3-small', dims: 1536,
      });
      expect(upsertQueryEmbeddingsStub.firstCall.args[1].entries).to.deep.equal([]);
      expect(res.response.results[0].matches).to.deep.equal([{ opportunityId: 'o1', score: 0.8 }]);
    });

    it('embeds only the misses and keeps each topic paired with its own vector', async () => {
      getQueryEmbeddingStub.onCall(1).resolves({ vector: vec(0.2), textHash: 'hb' });
      embeddingClient.createEmbeddings.resolves([vec(0.1), vec(0.3)]);
      await run({ rawTopics: ['a', 'b', 'c'] });

      expect(embeddingClient.createEmbeddings).to.have.been.calledOnceWith(['a', 'c']);
      expect(lookupVectorsStub.firstCall.args[1].vectors)
        .to.deep.equal([vec(0.1), vec(0.2), vec(0.3)]);
      expect(upsertQueryEmbeddingsStub.firstCall.args[1].entries).to.deep.equal([
        { text: 'a', vector: vec(0.1) }, { text: 'c', vector: vec(0.3) },
      ]);
      expect(touchQueryEmbeddingsStub.firstCall.args[1].textHashes).to.deep.equal(['hb']);
    });

    it('passes k and minScore through to the RPC', async () => {
      await run({ rawTopics: ['x'], params: { k: 3, minScore: 0.5 } });
      expect(lookupVectorsStub.firstCall.args[1]).to.include({ k: 3, minScore: 0.5 });
    });

    it('dedupes case/whitespace-variant topics to one embed + one ANN but returns one result per input', async () => {
      lookupVectorStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      // Case/whitespace variants share one embed + one search; each input still gets a result.
      const res = await run({ rawTopics: ['Invoicing', 'invoicing', '  invoicing '], fetchEntities: fetchFrom([opp('o1')]) });

      expect(embeddingClient.createEmbeddings).to.have.been.calledOnceWith(['Invoicing']);
      expect(lookupVectorStub).to.have.been.calledOnce;
      expect(res.response.results).to.have.length(3);
      expect(res.response.results.map((r) => r.topic)).to.deep.equal(['Invoicing', 'invoicing', '  invoicing ']);
      expect(res.response.results[0]).to.deep.equal({ topic: 'Invoicing', matches: [{ opportunityId: 'o1', score: 0.9 }] });
      expect(res.response.results[1].matches).to.deep.equal(res.response.results[0].matches);
      expect(res.response.results[2].matches).to.deep.equal(res.response.results[0].matches);
    });

    it('unions ids across topics and hydrates once', async () => {
      lookupVectorStub.onCall(0).resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      lookupVectorStub.onCall(1).resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.6 },
        { entityId: 'o2', entityType: 'cited-analysis', score: 0.5 },
      ]);
      const fetchEntities = sandbox.stub().callsFake(fetchFrom([opp('o1'), opp('o2')]));
      const res = await run({ rawTopics: ['a', 'b'], fetchEntities });

      expect(fetchEntities).to.have.been.calledOnce;
      expect(fetchEntities.firstCall.args[0]).to.deep.equal(['o1', 'o2']);
      expect(res.response.results[1].matches).to.deep.equal([
        { opportunityId: 'o1', score: 0.6 }, { opportunityId: 'o2', score: 0.5 },
      ]);
      expect(Object.keys(res.response.opportunities)).to.have.members(['o1', 'o2']);
    });

    it('does not hydrate or filter when no topic matches anything', async () => {
      const fetchEntities = sandbox.stub().callsFake(fetchFrom([]));
      const filterEntities = sandbox.stub().callsFake((l) => l);
      const res = await run({ rawTopics: ['a'], fetchEntities, filterEntities });
      expect(fetchEntities).to.not.have.been.called;
      expect(filterEntities).to.not.have.been.called;
      expect(res.response).to.deep.equal({ results: [], opportunities: {}, unmatchedTopics: ['a'] });
    });

    it('lists topics with no visible match in unmatchedTopics (exact-string deduped), not results', async () => {
      // One search per distinct key, first-seen order: 'b', 'a', 'c' (shared by 'C').
      lookupVectorStub.onCall(0).resolves([{ entityId: 'o2', entityType: 'cited-analysis', score: 0.8 }]);
      lookupVectorStub.onCall(1).resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      lookupVectorStub.onCall(2).resolves([]);
      const res = await run({
        rawTopics: ['b', 'a', 'c', 'b', 'C'],
        fetchEntities: fetchFrom([opp('o1'), opp('o2', 'IGNORED')]),
      });

      expect(res.response.results).to.deep.equal([
        { topic: 'a', matches: [{ opportunityId: 'o1', score: 0.9 }] },
      ]);
      expect(res.response.unmatchedTopics).to.deep.equal(['b', 'c', 'C']);
    });

    it('warns when the index references ids that cannot be hydrated (stale index)', async () => {
      lookupVectorStub.resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.9 },
        { entityId: 'ghost', entityType: 'cited-analysis', score: 0.8 },
      ]);
      await run({ rawTopics: ['a'], fetchEntities: fetchFrom([opp('o1')]) });
      expect(log.warn).to.have.been.calledWithMatch(/could not be hydrated/);
    });

    it('drops matches whose opportunity is excluded by the default status filter (IGNORED)', async () => {
      lookupVectorStub.resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.9 },
        { entityId: 'o2', entityType: 'cited-analysis', score: 0.8 },
      ]);
      const res = await run({
        rawTopics: ['a'], fetchEntities: fetchFrom([opp('o1', 'NEW'), opp('o2', 'IGNORED')]),
      });
      expect(res.response.results[0].matches).to.deep.equal([{ opportunityId: 'o1', score: 0.9 }]);
      expect(res.response.opportunities).to.not.have.property('o2');
      expect(log.warn).to.have.been.calledWithMatch(/dropped 1 match\(es\) by status after the search/);
    });

    it('honors an explicit status include-list', async () => {
      lookupVectorStub.resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.9 },
        { entityId: 'o2', entityType: 'cited-analysis', score: 0.8 },
      ]);
      const res = await run({
        rawTopics: ['a'], params: { status: 'IGNORED' }, fetchEntities: fetchFrom([opp('o1', 'NEW'), opp('o2', 'IGNORED')]),
      });
      expect(res.response.results[0].matches).to.deep.equal([{ opportunityId: 'o2', score: 0.8 }]);
      expect(log.warn).to.have.been.calledWithMatch(/dropped 1 match\(es\) by status/);
    });

    it('does not warn about status drops when every match is visible', async () => {
      lookupVectorStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      await run({ rawTopics: ['a'], fetchEntities: fetchFrom([opp('o1', 'NEW')]) });
      expect(log.warn).to.not.have.been.calledWithMatch(/by status/);
    });

    it('applies filterEntities before status filtering', async () => {
      lookupVectorStub.resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.9 },
        { entityId: 'o2', entityType: 'cited-analysis', score: 0.8 },
      ]);
      const res = await run({
        rawTopics: ['a'],
        fetchEntities: fetchFrom([opp('o1'), opp('o2')]),
        filterEntities: async (l) => l.filter((e) => e.id !== 'o2'),
      });
      expect(res.response.results[0].matches).to.deep.equal([{ opportunityId: 'o1', score: 0.9 }]);
      expect(res.response.opportunities).to.not.have.property('o2');
    });

    it('supports a sparse fieldset via `fields`', async () => {
      lookupVectorStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      const res = await run({ rawTopics: ['a'], params: { fields: 'title' }, fetchEntities: fetchFrom([opp('o1')]) });
      expect(res.response.opportunities.o1).to.deep.equal({ id: 'o1', title: 't-o1' });
    });

    it('surfaces a projection error for an invalid (unknown) fields param', async () => {
      lookupVectorStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      const res = await run({ rawTopics: ['a'], params: { fields: 'nope' }, fetchEntities: fetchFrom([opp('o1')]) });
      expect(res.error).to.match(/Invalid fields/);
    });
  });

  describe('best-effort cache writes', () => {
    it('swallows a touch failure on a cache hit (logs warn)', async () => {
      getQueryEmbeddingStub.resolves({ vector: vec(0.3), textHash: 'h' });
      touchQueryEmbeddingsStub.rejects(new Error('touch boom'));
      lookupVectorStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.8 }]);
      const res = await run({ rawTopics: ['a'], fetchEntities: fetchFrom([opp('o1')]) });
      expect(res.response.results[0].matches).to.deep.equal([{ opportunityId: 'o1', score: 0.8 }]);
      expect(log.warn).to.have.been.calledWithMatch(/touchQueryEmbeddings failed/);
    });

    it('swallows an upsert failure on a cache miss (logs warn)', async () => {
      upsertQueryEmbeddingsStub.rejects(new Error('upsert boom'));
      lookupVectorStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.8 }]);
      const res = await run({ rawTopics: ['a'], fetchEntities: fetchFrom([opp('o1')]) });
      expect(res.response.results[0].matches).to.deep.equal([{ opportunityId: 'o1', score: 0.8 }]);
      expect(log.warn).to.have.been.calledWithMatch(/upsertQueryEmbeddings failed/);
    });

    it('wraps an embedding failure in EmbeddingUnavailableError, keeping the cause', async () => {
      const cause = new Error('API call failed with status code 429 and body: {"deployment":"x"}');
      embeddingClient.createEmbeddings.rejects(cause);
      const err = await run({ rawTopics: ['a'] }).catch((e) => e);
      expect(err).to.be.instanceOf(mod.EmbeddingUnavailableError);
      expect(err.cause).to.equal(cause);
      expect(err.misses).to.equal(1);
      expect(lookupVectorsStub).to.not.have.been.called;
    });

    it('fails with EmbeddingUnavailableError when the embed call exceeds its budget', async () => {
      embeddingClient.createEmbeddings.returns(new Promise(() => {}));
      await expect(run({ rawTopics: ['a'], embeddingTimeoutMs: 5 }))
        .to.be.rejectedWith(mod.EmbeddingUnavailableError, /timed out after 5 ms/);
    });

    it('propagates a failure to build the embedding client', async () => {
      getEmbeddingClient.throws(new mod.EmbeddingUnavailableError('no client'));
      await expect(run({ rawTopics: ['a'] })).to.be.rejectedWith(mod.EmbeddingUnavailableError, 'no client');
      expect(getQueryEmbeddingsStub).to.not.have.been.called;
    });
  });
});
