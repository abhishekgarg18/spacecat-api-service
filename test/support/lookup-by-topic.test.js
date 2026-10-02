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
import { EmbeddingUnavailableError } from '@adobe/spacecat-shared-data-access';

use(chaiAsPromised);

const SITE = 'site-1';
const PG = { id: 'pg' };
const vec = (x) => new Array(1536).fill(x);

describe('lookup-by-topic support', () => {
  const sandbox = sinon.createSandbox();
  let mod;
  let perTopicSearchStub;
  let lookupByTopicStub;
  let embedQueriesStub;
  let embeddingClient;
  let getEmbeddingClient;
  let log;

  beforeEach(async () => {
    // Per-topic fakes behind the batched helpers: call i answers the i-th distinct topic.
    perTopicSearchStub = sandbox.stub().resolves([]);
    lookupByTopicStub = sandbox.stub().callsFake((pg, { vectors, ...params }) => Promise.all(
      vectors.map((vector) => perTopicSearchStub(pg, { ...params, vector })),
    ));
    // Stands in for data-access embedQueries (cache logic is tested there): embeds every text.
    embedQueriesStub = sandbox.stub().callsFake(async (pg, client, texts) => ({
      vectors: await client.createEmbeddings(texts),
      cacheWrites: Promise.resolve(),
      hits: 0,
      misses: texts.length,
    }));
    embeddingClient = {
      createEmbeddings: sandbox.stub().callsFake(async (inputs) => inputs.map(() => vec(1))),
    };
    getEmbeddingClient = sandbox.stub().callsFake(() => embeddingClient);
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    mod = await esmock('../../src/support/lookup-by-topic.js', {
      '@adobe/spacecat-shared-data-access': {
        lookupOpportunitiesByTopic: lookupByTopicStub,
        embedQueries: embedQueriesStub,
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

  describe('parseEntityTypes / parseMatchFieldTypes', () => {
    it('means no filter when omitted, null, or empty', () => {
      [undefined, null, []].forEach((raw) => {
        expect(mod.parseEntityTypes(raw)).to.deep.equal({ entityTypes: [] });
        expect(mod.parseMatchFieldTypes(raw)).to.deep.equal({ matchFieldTypes: [] });
      });
    });
    it('accepts and dedups free-form values', () => {
      expect(mod.parseEntityTypes(['reddit-analysis', 'my-new-type', 'reddit-analysis']))
        .to.deep.equal({ entityTypes: ['reddit-analysis', 'my-new-type'] });
      expect(mod.parseMatchFieldTypes(['topic', 'title', 'topic']))
        .to.deep.equal({ matchFieldTypes: ['topic', 'title'] });
    });
    it('rejects non-arrays', () => {
      expect(mod.parseEntityTypes('cited-analysis').error).to.equal('entityTypes must be an array');
      expect(mod.parseMatchFieldTypes('topic').error).to.equal('matchFieldTypes must be an array');
    });
    it('rejects empty, non-string, or over-long values', () => {
      const entityError = 'entityTypes must only contain non-empty strings of at most 255 characters';
      const fieldError = 'matchFieldTypes must only contain non-empty strings of at most 64 characters';
      expect(mod.parseEntityTypes(['cited-analysis', '']).error).to.equal(entityError);
      expect(mod.parseEntityTypes([42]).error).to.equal(entityError);
      expect(mod.parseEntityTypes(['x'.repeat(256)]).error).to.equal(entityError);
      expect(mod.parseEntityTypes(new Array(1)).error).to.equal(entityError);
      expect(mod.parseMatchFieldTypes(['x'.repeat(65)]).error).to.equal(fieldError);
      expect(mod.parseMatchFieldTypes(['x'.repeat(64)])).to.deep.equal({ matchFieldTypes: ['x'.repeat(64)] });
    });
    it('rejects more than 100 values', () => {
      const many = Array.from({ length: 101 }, (_, i) => `t${i}`);
      expect(mod.parseEntityTypes(many).error).to.equal('entityTypes must have at most 100 values');
      expect(mod.parseMatchFieldTypes(many).error).to.equal('matchFieldTypes must have at most 100 values');
      expect(mod.parseMatchFieldTypes(many.slice(0, 100)).matchFieldTypes).to.have.length(100);
    });
  });

  describe('lookupByTopic validation errors', () => {
    it('surfaces a matchFieldTypes error', async () => {
      expect((await run({ rawTopics: ['a'], params: { matchFieldTypes: 'topic' } })).error)
        .to.equal('matchFieldTypes must be an array');
      expect(embedQueriesStub).to.not.have.been.called;
    });
    it('surfaces an entityTypes error', async () => {
      expect((await run({ rawTopics: ['a'], params: { entityTypes: [''] } })).error)
        .to.equal('entityTypes must only contain non-empty strings of at most 255 characters');
      expect(embedQueriesStub).to.not.have.been.called;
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
      expect(embedQueriesStub).to.not.have.been.called;
    });
    it('rejects topics x k above the match cap before any embed/search', async () => {
      const rawTopics = Array.from({ length: 100 }, (_, i) => `t${i}`);
      expect((await run({ rawTopics, params: { k: 11 } })).error)
        .to.equal('topics count x k must be at most 1000 (got 100 x 11)');
      expect(embedQueriesStub).to.not.have.been.called;
    });
    it('accepts topics x k exactly at the match cap', async () => {
      const rawTopics = Array.from({ length: 10 }, (_, i) => `t${i}`);
      expect((await run({ rawTopics, params: { k: 100 } })).error).to.equal(undefined);
    });
    it('rejects a non-string fields param before any embed/search', async () => {
      const res = await run({ rawTopics: ['a'], params: { fields: 123 } });
      expect(res.error).to.equal('fields must be a string');
      expect(getEmbeddingClient).to.not.have.been.called;
      expect(embedQueriesStub).to.not.have.been.called;
      expect(lookupByTopicStub).to.not.have.been.called;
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
      expect(lookupByTopicStub.firstCall.args[1].entityTypes).to.deep.equal([]);
    });

    it('searches only the types the caller may see when none are requested', async () => {
      await run({ rawTopics: ['a'], allowedEntityTypes: ['reddit-analysis', 'broken-backlinks'] });
      expect(lookupByTopicStub.firstCall.args[1].entityTypes)
        .to.deep.equal(['reddit-analysis', 'broken-backlinks']);
    });

    it('intersects requested entityTypes with the visible ones', async () => {
      await run({
        rawTopics: ['a'],
        params: { entityTypes: ['cited-analysis', 'reddit-analysis'] },
        allowedEntityTypes: ['reddit-analysis'],
      });
      expect(lookupByTopicStub.firstCall.args[1].entityTypes).to.deep.equal(['reddit-analysis']);
    });

    it('drops malformed allowed types instead of failing the search', async () => {
      await run({ rawTopics: ['a'], allowedEntityTypes: ['reddit-analysis', '', 42, 'x'.repeat(256), 'reddit-analysis'] });
      expect(lookupByTopicStub.firstCall.args[1].entityTypes).to.deep.equal(['reddit-analysis']);
    });

    // No registry of indexed types here: a caller limited to never-indexed types still embeds and
    // searches, and gets every topic unmatched.
    it('searches non-indexed visible types and returns every topic unmatched', async () => {
      const res = await run({ rawTopics: ['a', 'b'], allowedEntityTypes: ['broken-backlinks'] });
      expect(embedQueriesStub).to.have.been.calledOnce;
      expect(lookupByTopicStub.firstCall.args[1].entityTypes).to.deep.equal(['broken-backlinks']);
      expect(res.response).to.deep.equal({ results: [], opportunities: {}, unmatchedTopics: ['a', 'b'] });
    });

    it('returns every topic unmatched, without embedding or searching, when no type is visible', async () => {
      const noneAllowed = await run({ rawTopics: ['a', 'b', 'a'], allowedEntityTypes: [] });
      expect(noneAllowed.response).to.deep.equal({ results: [], opportunities: {}, unmatchedTopics: ['a', 'b'] });
      const noneOfRequested = await run({
        rawTopics: ['a'], params: { entityTypes: ['cited-analysis'] }, allowedEntityTypes: ['reddit-analysis'],
      });
      expect(noneOfRequested.response.unmatchedTopics).to.deep.equal(['a']);
      expect(getEmbeddingClient).to.not.have.been.called;
      expect(embedQueriesStub).to.not.have.been.called;
      expect(lookupByTopicStub).to.not.have.been.called;
    });

    it('forwards the visible statuses to the search by default', async () => {
      await run({ rawTopics: ['a'] });
      expect(lookupByTopicStub.firstCall.args[1].statuses).to.deep.equal(VISIBLE_STATUSES);
    });

    it('searches the explicitly requested statuses', async () => {
      await run({ rawTopics: ['a'], params: { status: 'IGNORED' } });
      expect(lookupByTopicStub.firstCall.args[1].statuses).to.deep.equal(['IGNORED']);
    });
  });

  describe('lookupByTopic search', () => {
    it('passes the parsed matchFieldTypes and entityTypes to the shared search', async () => {
      perTopicSearchStub.resolves([]);
      await run({
        rawTopics: ['pricing'],
        params: { matchFieldTypes: ['topic', 'topic'], entityTypes: ['reddit-analysis'] },
      });
      expect(lookupByTopicStub).to.have.been.calledOnce;
      const args = lookupByTopicStub.firstCall.args[1];
      expect(args.matchFieldTypes).to.deep.equal(['topic']);
      expect(args.entityTypes).to.deep.equal(['reddit-analysis']);
      expect(args).to.not.have.any.keys('model', 'dims');
    });

    it('embeds the topics via embedQueries, runs the search, projects survivors, and logs', async () => {
      embeddingClient.createEmbeddings.resolves([vec(0.1)]);
      perTopicSearchStub.resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.9 },
        { entityId: 'o2', entityType: 'cited-analysis', score: 0.7 },
      ]);
      const res = await run({ rawTopics: ['pricing'], fetchEntities: fetchFrom([opp('o1'), opp('o2')]) });

      expect(embedQueriesStub).to.have.been.calledOnceWith(PG, embeddingClient, ['pricing'], {
        timeoutMs: 10_000, log,
      });
      expect(lookupByTopicStub).to.have.been.calledOnceWith(PG, {
        siteId: SITE,
        matchFieldTypes: [],
        entityTypes: [],
        statuses: VISIBLE_STATUSES,
        vectors: [vec(0.1)],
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
      expect(log.info).to.have.been.calledWithMatch(/\[lookup-by-topic\].*cacheHits=0 cacheMisses=1 cacheReadFailed=false/);
    });

    it('flags a failed cache read in the summary log', async () => {
      embedQueriesStub.callsFake(async (pg, client, texts) => ({
        vectors: await client.createEmbeddings(texts),
        cacheWrites: Promise.resolve(),
        hits: 0,
        misses: texts.length,
        cacheError: new Error('cache down'),
      }));
      await run({ rawTopics: ['pricing'] });
      expect(log.info).to.have.been.calledWithMatch(/cacheReadFailed=true/);
    });

    it('propagates an EmbeddingUnavailableError from embedQueries without searching', async () => {
      const cause = new EmbeddingUnavailableError('Embedding call failed: 429', { misses: 2 });
      embedQueriesStub.rejects(cause);
      await expect(run({ rawTopics: ['alpha', 'beta'] })).to.be.rejectedWith(cause);
      expect(lookupByTopicStub).to.not.have.been.called;
    });

    it('passes a custom embedding timeout to embedQueries', async () => {
      await run({ rawTopics: ['a'], embeddingTimeoutMs: 5 });
      expect(embedQueriesStub.firstCall.args[3]).to.deep.equal({ timeoutMs: 5, log });
    });

    it('searches every distinct topic in one batched call and propagates its failure', async () => {
      lookupByTopicStub.rejects(new Error('rpc boom'));
      const rawTopics = Array.from({ length: 25 }, (_, i) => `t${i}`);
      await expect(run({ rawTopics })).to.be.rejectedWith('rpc boom');
      expect(embedQueriesStub).to.have.been.calledOnce;
      expect(lookupByTopicStub).to.have.been.calledOnce;
      expect(lookupByTopicStub.firstCall.args[1].vectors).to.have.length(25);
    });

    it('awaits the cache writes even when the search fails', async () => {
      let cacheWritesSettled = false;
      embedQueriesStub.callsFake(async (pg, client, texts) => ({
        vectors: texts.map(() => vec(1)),
        cacheWrites: new Promise((resolve) => {
          setTimeout(() => {
            cacheWritesSettled = true;
            resolve();
          }, 5);
        }),
        hits: 0,
        misses: texts.length,
      }));
      lookupByTopicStub.rejects(new Error('rpc boom'));
      await expect(run({ rawTopics: ['a'] })).to.be.rejectedWith('rpc boom');
      expect(cacheWritesSettled).to.equal(true);
    });

    it('logs the cache hit and miss counts reported by embedQueries', async () => {
      embedQueriesStub.callsFake(async (pg, client, texts) => ({
        vectors: texts.map(() => vec(1)), cacheWrites: Promise.resolve(), hits: 2, misses: 1,
      }));
      await run({ rawTopics: ['a', 'b', 'c'] });
      expect(log.info).to.have.been.calledWithMatch(/cacheHits=2 cacheMisses=1/);
    });

    it('keeps each topic paired with its own vector', async () => {
      embeddingClient.createEmbeddings.resolves([vec(0.1), vec(0.2), vec(0.3)]);
      await run({ rawTopics: ['a', 'b', 'c'] });
      expect(lookupByTopicStub.firstCall.args[1].vectors)
        .to.deep.equal([vec(0.1), vec(0.2), vec(0.3)]);
    });

    it('passes k and minScore through to the RPC', async () => {
      await run({ rawTopics: ['x'], params: { k: 3, minScore: 0.5 } });
      expect(lookupByTopicStub.firstCall.args[1]).to.include({ k: 3, minScore: 0.5 });
    });

    it('dedupes case/whitespace-variant topics to one embed + one ANN but returns one result per input', async () => {
      perTopicSearchStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      // Case/whitespace variants share one embed + one search; each input still gets a result.
      const res = await run({ rawTopics: ['Invoicing', 'invoicing', '  invoicing '], fetchEntities: fetchFrom([opp('o1')]) });

      expect(embedQueriesStub.firstCall.args[2]).to.deep.equal(['invoicing']);
      expect(perTopicSearchStub).to.have.been.calledOnce;
      expect(res.response.results).to.have.length(3);
      expect(res.response.results.map((r) => r.topic)).to.deep.equal(['Invoicing', 'invoicing', '  invoicing ']);
      expect(res.response.results[0]).to.deep.equal({ topic: 'Invoicing', matches: [{ opportunityId: 'o1', score: 0.9 }] });
      expect(res.response.results[1].matches).to.deep.equal(res.response.results[0].matches);
      expect(res.response.results[2].matches).to.deep.equal(res.response.results[0].matches);
    });

    it('unions ids across topics and hydrates once', async () => {
      perTopicSearchStub.onCall(0).resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      perTopicSearchStub.onCall(1).resolves([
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
      perTopicSearchStub.onCall(0).resolves([{ entityId: 'o2', entityType: 'cited-analysis', score: 0.8 }]);
      perTopicSearchStub.onCall(1).resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      perTopicSearchStub.onCall(2).resolves([]);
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
      perTopicSearchStub.resolves([
        { entityId: 'o1', entityType: 'cited-analysis', score: 0.9 },
        { entityId: 'ghost', entityType: 'cited-analysis', score: 0.8 },
      ]);
      await run({ rawTopics: ['a'], fetchEntities: fetchFrom([opp('o1')]) });
      expect(log.warn).to.have.been.calledWithMatch(/could not be hydrated/);
    });

    it('drops matches whose opportunity is excluded by the default status filter (IGNORED)', async () => {
      perTopicSearchStub.resolves([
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
      perTopicSearchStub.resolves([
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
      perTopicSearchStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      await run({ rawTopics: ['a'], fetchEntities: fetchFrom([opp('o1', 'NEW')]) });
      expect(log.warn).to.not.have.been.calledWithMatch(/by status/);
    });

    it('applies filterEntities before status filtering', async () => {
      perTopicSearchStub.resolves([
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
      perTopicSearchStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      const res = await run({ rawTopics: ['a'], params: { fields: 'title' }, fetchEntities: fetchFrom([opp('o1')]) });
      expect(res.response.opportunities.o1).to.deep.equal({ id: 'o1', title: 't-o1' });
    });

    it('surfaces a projection error for an invalid (unknown) fields param', async () => {
      perTopicSearchStub.resolves([{ entityId: 'o1', entityType: 'cited-analysis', score: 0.9 }]);
      const res = await run({ rawTopics: ['a'], params: { fields: 'nope' }, fetchEntities: fetchFrom([opp('o1')]) });
      expect(res.error).to.match(/Invalid fields/);
    });
  });

  describe('embedding client', () => {
    it('propagates a failure to build the embedding client', async () => {
      getEmbeddingClient.throws(new EmbeddingUnavailableError('no client'));
      await expect(run({ rawTopics: ['a'] })).to.be.rejectedWith(EmbeddingUnavailableError, 'no client');
      expect(embedQueriesStub).to.not.have.been.called;
    });
  });
});
