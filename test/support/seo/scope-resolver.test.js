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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import { buildEnvelopeScope, resolveScope } from '../../../src/support/seo/scope-resolver.js';
import { createSeoSession } from '../../../src/support/seo/session.js';
import { ElementsTransportError } from '../../../src/support/elements/errors.js';
import { SeoError, SeoNetworkError, toSeoError } from '../../../src/support/seo/errors.js';
import { brandHosts } from '../../../src/support/seo/domain-utils.js';
import { SEO_ELEMENT_IDS as IDS } from '../../../src/support/seo/element-ids.js';
import {
  ENV, IMS_TOKEN, PROJECT_BRAND, PROJECT_DRAFT, PROJECT_EMPTY, PROJECT_FAVOURITE, PROJECT_FOREIGN,
  SEGMENT_ID, TARGETS, TARGET_DESKTOP, TARGET_OTHER, TARGET_PHONE, WORKSPACE_ID,
  createFakeUpstream, fakeResponse, makeBrand, makeProjectItems,
} from './seo-fixtures.js';

use(chaiAsPromised);

const blankQuery = (overrides = {}) => ({
  projectId: null,
  targetId: null,
  domain: null,
  compareDomain: null,
  startDate: '2026-09-15',
  endDate: '2026-10-13',
  granularity: null,
  serpFeatures: [],
  intents: [],
  tags: [],
  metrics: [],
  segmentId: null,
  urlEquals: null,
  urlContains: null,
  view: null,
  groupBy: null,
  ...overrides,
});
const WITH_TARGET = { project: 'default', target: true };

describe('seo scope resolver', () => {
  let originalFetch;
  let upstream;
  const hosts = brandHosts(makeBrand());

  const resolve = (query, spec = WITH_TARGET, options = {}) => {
    upstream = options.upstream ?? createFakeUpstream();
    globalThis.fetch = upstream.fetch;
    const session = createSeoSession({ env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID });
    return resolveScope({
      session, hosts, query: blankQuery(query), spec, limitToBrand: options.limitToBrand === true,
    });
  };
  const rejection = (promise) => promise.then(() => {
    throw new Error('expected a rejection');
  }, (e) => e);

  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  describe('project', () => {
    it('defaults to the first selectable project in upstream order and says so', async () => {
      const scope = await resolve({});
      expect(scope.project.id).to.equal(PROJECT_FAVOURITE);
      expect(scope.project).to.include({ isDefault: true, isFavorite: true, matchesBrand: false });
      expect(scope.projectDefaulted).to.equal(true);
      expect(scope.target.id).to.equal(TARGET_OTHER);
    });

    it('lists the selectable projects: the empty shell and the unpublished draft are skipped', async () => {
      const scope = await resolve({});
      expect(scope.selectable.map((p) => p.id)).to.deep.equal([
        PROJECT_FAVOURITE, PROJECT_BRAND, '10000000-0000-4000-8000-000000000004',
      ]);
      expect(scope.selectable.map((p) => p.matchesBrand)).to.deep.equal([false, true, false]);
    });

    it('uses an explicitly requested project (not defaulted)', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND });
      expect(scope.project.id).to.equal(PROJECT_BRAND);
      expect(scope.project.matchesBrand).to.equal(true);
      expect(scope.projectDefaulted).to.equal(false);
      expect(scope.target.id).to.equal(TARGET_DESKTOP);
    });

    it('answers 404 projectNotAllowed for an empty project, a draft and a project outside the workspace', async () => {
      for (const projectId of [PROJECT_EMPTY, PROJECT_DRAFT, PROJECT_FOREIGN]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await rejection(resolve({ projectId }));
        expect(error, projectId).to.be.instanceOf(SeoError);
        expect(error, projectId).to.include({ status: 404, code: 'projectNotAllowed' });
      }
    });

    it('answers 404 seoNotAvailable when there is nothing to default to', async () => {
      const upstreamEmpty = createFakeUpstream({ projectItems: [makeProjectItems()[1]] });
      const error = await rejection(resolve({}, WITH_TARGET, { upstream: upstreamEmpty }));
      expect(error).to.include({ status: 404, code: 'seoNotAvailable' });
    });

    it('answers 404 seoNotAvailable on a workspace with no selectable project, for filters too', async () => {
      const upstreamEmpty = createFakeUpstream({ projectItems: [] });
      const error = await rejection(resolve({}, { ...WITH_TARGET, allowNoTarget: true }, { upstream: upstreamEmpty }));
      expect(error).to.include({ status: 404, code: 'seoNotAvailable' });
      expect(upstreamEmpty.fetch.callCount).to.equal(1);
    });

    it('answers 404 seoNotAvailable, not projectNotAllowed, for an explicit project when no project is selectable at all', async () => {
      const upstreamEmpty = createFakeUpstream({ projectItems: [] });
      const error = await rejection(resolve({ projectId: PROJECT_BRAND }, WITH_TARGET, { upstream: upstreamEmpty }));
      expect(error).to.include({ status: 404, code: 'seoNotAvailable' });
    });

    it('is workspace-wide for an operation with an optional project (portfolio): no default, no target', async () => {
      const scope = await resolve({}, { project: 'optional', target: false });
      expect(scope).to.include({ project: null, target: null, projectDefaulted: false });
      expect(upstream.fetch.callCount).to.equal(1);
      expect(scope.selectable).to.have.length(3);
    });

    it('answers 404 seoNotAvailable for an optional-project operation (portfolio) on a workspace with no selectable project', async () => {
      const spec = { project: 'optional', target: false };
      for (const projectItems of [[], [makeProjectItems()[1]], [makeProjectItems()[3]]]) {
        const upstreamNone = createFakeUpstream({ projectItems });
        // eslint-disable-next-line no-await-in-loop
        const error = await rejection(resolve({}, spec, { upstream: upstreamNone }));
        expect(error).to.be.instanceOf(SeoError);
        expect(error).to.include({ status: 404, code: 'seoNotAvailable' });
        expect(upstreamNone.fetch.callCount).to.equal(1);
      }
    });

    it('answers 404 seoNotAvailable for an explicit project of an optional-project operation in a workspace with nothing selectable', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_BRAND }, { project: 'optional', target: false }, { upstream: createFakeUpstream({ projectItems: [] }) }));
      expect(error).to.include({ status: 404, code: 'seoNotAvailable' });
    });

    it('narrows an optional-project operation to a requested project, without resolving a target', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND }, { project: 'optional', target: false });
      expect(scope.project.id).to.equal(PROJECT_BRAND);
      expect(scope.projectDefaulted).to.equal(false);
      expect(scope.target).to.equal(null);
      expect(upstream.fetch.callCount).to.equal(1);
    });
  });

  describe('project boundary (a workspace shared with other brands)', () => {
    const limited = { limitToBrand: true };

    it('is every non-empty project of the workspace when it belongs to the brand', async () => {
      const scope = await resolve({});
      expect(scope.projectsLimitedToBrand).to.equal(false);
      expect(scope.selectable.map((p) => p.id)).to.deep.equal([PROJECT_FAVOURITE, PROJECT_BRAND, '10000000-0000-4000-8000-000000000004']);
    });

    it('is only the brand-matching non-empty projects when the workspace is shared, and says so', async () => {
      const scope = await resolve({}, WITH_TARGET, limited);
      expect(scope.projectsLimitedToBrand).to.equal(true);
      expect(scope.selectable.map((p) => p.id)).to.deep.equal([PROJECT_BRAND]);
    });

    it('defaults to the first BRAND project, skipping the non-matching favourite that heads the upstream list', async () => {
      const scope = await resolve({}, WITH_TARGET, limited);
      expect(scope.project.id).to.equal(PROJECT_BRAND);
      expect(scope.project.isDefault).to.equal(true);
      expect(scope.projectDefaulted).to.equal(true);
    });

    it('answers 404 projectNotAllowed for a project of another brand\'s domain, though it is a live project of the workspace', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_FAVOURITE }, WITH_TARGET, limited));
      expect(error).to.be.instanceOf(SeoError);
      expect(error).to.include({ status: 404, code: 'projectNotAllowed' });
      // ... which the brand\'s own workspace would have allowed.
      expect((await resolve({ projectId: PROJECT_FAVOURITE })).project.id).to.equal(PROJECT_FAVOURITE);
    });

    it('still serves the brand project when it is named', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND }, WITH_TARGET, limited);
      expect(scope.project.id).to.equal(PROJECT_BRAND);
      expect(scope.projectDefaulted).to.equal(false);
    });

    it('answers 404 seoNotAvailable when no project of the shared workspace matches the brand, for every spec', async () => {
      const items = makeProjectItems().filter((i) => i.domain !== 'example-bank.com');
      for (const spec of [WITH_TARGET, { project: 'optional', target: false }, { ...WITH_TARGET, allowNoTarget: true }]) {
        // eslint-disable-next-line no-await-in-loop
        const error = await rejection(resolve({}, spec, { upstream: createFakeUpstream({ projectItems: items }), ...limited }));
        expect(error, JSON.stringify(spec)).to.include({ status: 404, code: 'seoNotAvailable' });
      }
    });

    it('keeps portfolio workspace-wide (no project) over the brand projects, and narrows nothing else', async () => {
      const scope = await resolve({}, { project: 'optional', target: false }, limited);
      expect(scope).to.include({ project: null, projectsLimitedToBrand: true });
      expect(scope.selectable.map((p) => p.id)).to.deep.equal([PROJECT_BRAND]);
    });

    it('echoes projectsLimitedToBrand in the envelope scope, never a workspace id or a source name', async () => {
      const shared = buildEnvelopeScope({ query: blankQuery(), resolved: await resolve({}, WITH_TARGET, limited) });
      const own = buildEnvelopeScope({ query: blankQuery(), resolved: await resolve({}) });
      expect(shared.projectsLimitedToBrand).to.equal(true);
      expect(own.projectsLimitedToBrand).to.equal(false);
      expect(JSON.stringify(shared)).to.not.include(WORKSPACE_ID).and.not.match(/override|source/);
    });
  });

  describe('truncated project list', () => {
    it('reports projectsTruncated (additive, only when true) when the project walk stopped at the page cap', async () => {
      globalThis.fetch = sinon.stub().callsFake(async (url) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname.endsWith('/projects')) {
          return fakeResponse(200, { total: 100000, items: [makeProjectItems()[2]], page: Number(searchParams.get('page')) });
        }
        return createFakeUpstream().fetch(url);
      });
      const session = createSeoSession({ env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID });
      const resolved = await resolveScope({
        session, hosts, query: blankQuery(), spec: { project: 'optional', target: false },
      });
      expect(resolved.projectsTruncated).to.equal(true);
      expect(buildEnvelopeScope({ query: blankQuery(), resolved }).projectsTruncated).to.equal(true);
    });

    it('leaves the flag out of the scope of a complete list', async () => {
      const resolved = await resolve({});
      expect(resolved.projectsTruncated).to.equal(false);
      expect(buildEnvelopeScope({ query: blankQuery(), resolved })).to.not.have.property('projectsTruncated');
    });
  });

  describe('network failures', () => {
    it('raises a rejected fetch of the projects list as an upstream failure (502 upstreamError), not an internal error', async () => {
      globalThis.fetch = sinon.stub().rejects(new TypeError('fetch failed'));
      const session = createSeoSession({ env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID });
      const error = await rejection(resolveScope({
        session, hosts, query: blankQuery(), spec: WITH_TARGET,
      }));
      expect(error).to.be.instanceOf(SeoNetworkError);
      expect(toSeoError(error)).to.include({ status: 502, code: 'upstreamError' });
    });

    it('raises a rejected fetch of the Tag filter element the same way', async () => {
      const real = createFakeUpstream();
      globalThis.fetch = sinon.stub().callsFake(async (url, init) => {
        if (init?.method === 'POST') {
          throw new TypeError('fetch failed');
        }
        return real.fetch(url, init);
      });
      const session = createSeoSession({ env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID });
      const error = await rejection(resolveScope({
        session, hosts, query: blankQuery({ projectId: PROJECT_BRAND, tags: ['loans'] }), spec: WITH_TARGET,
      }));
      expect(toSeoError(error)).to.include({ status: 502, code: 'upstreamError' });
    });
  });

  describe('target', () => {
    it('accepts a requested target of the project, case-insensitively', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND, targetId: TARGET_PHONE.toUpperCase() });
      expect(scope.target.id).to.equal(TARGET_PHONE);
      expect(scope.target.device).to.equal('phone');
    });

    it('compares target ids case-insensitively on both sides: the project\'s default id and the targets list may differ in case', async () => {
      const items = makeProjectItems();
      items[2].targets_stats.target.id = TARGET_DESKTOP.toUpperCase();
      const mixed = createFakeUpstream({ projectItems: items });
      const scope = await resolve({ projectId: PROJECT_BRAND, domain: 'competitor-b.com' }, WITH_TARGET, { upstream: mixed });
      expect(scope.target.id).to.equal(TARGET_DESKTOP);
      // The default target is found by id, not by falling back to the list's first entry, and
      // the benchmarks started for the default are not relaunched for a spelling difference.
      expect(mixed.metadataCalls().filter((c) => c.pathname.endsWith('/benchmarks'))).to.have.length(1);
    });

    it('picks the default target by id, not the first one, when the lists spell it differently', async () => {
      const items = makeProjectItems();
      items[2].targets_stats.target.id = TARGET_PHONE.toUpperCase();
      const scope = await resolve({ projectId: PROJECT_BRAND }, WITH_TARGET, { upstream: createFakeUpstream({ projectItems: items }) });
      expect(scope.target.id).to.equal(TARGET_PHONE);
    });

    it('answers 400 targetNotInProject for a target of another project', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_BRAND, targetId: TARGET_OTHER }));
      expect(error).to.include({ status: 400, code: 'targetNotInProject' });
    });

    it('falls back to the first target when the project\'s default target is not in its list', async () => {
      const items = makeProjectItems();
      items[2].targets_stats.target.id = '20000000-0000-4000-8000-0000000000aa';
      const scope = await resolve({ projectId: PROJECT_BRAND }, WITH_TARGET, { upstream: createFakeUpstream({ projectItems: items }) });
      expect(scope.target.id).to.equal(TARGET_DESKTOP);
    });

    it('resolves the first target when the project carries no default target at all', async () => {
      const items = makeProjectItems();
      items[2].targets_stats.target = null;
      const scope = await resolve({ projectId: PROJECT_BRAND }, WITH_TARGET, { upstream: createFakeUpstream({ projectItems: items }) });
      expect(scope.target.id).to.equal(TARGET_DESKTOP);
    });

    it('answers 400 targetNotInProject for a NAMED target of a project with an empty target list', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_BRAND, targetId: TARGET_DESKTOP }, WITH_TARGET, {
        upstream: createFakeUpstream({ targets: { ...TARGETS, [PROJECT_BRAND]: [] } }),
      }));
      expect(error).to.include({ status: 400, code: 'targetNotInProject' });
    });

    it('never answers targetNotInProject when no target was named: a project with no live target is 404 seoNotAvailable', async () => {
      const empty = createFakeUpstream({ targets: { ...TARGETS, [PROJECT_BRAND]: [] } });
      const error = await rejection(resolve({ projectId: PROJECT_BRAND }, WITH_TARGET, { upstream: empty }));
      expect(error).to.be.instanceOf(SeoError);
      expect(error).to.include({ status: 404, code: 'seoNotAvailable' });
    });

    it('lets filters (allowNoTarget) resolve such a project without a target, without a benchmarks or tag call', async () => {
      const empty = createFakeUpstream({ targets: { ...TARGETS, [PROJECT_BRAND]: [] } });
      const scope = await resolve({ projectId: PROJECT_BRAND }, { ...WITH_TARGET, allowNoTarget: true }, { upstream: empty });
      expect(scope).to.include({ target: null, projectDefaulted: false, domain: null });
      expect(scope.project.id).to.equal(PROJECT_BRAND);
      expect(empty.elementCalls()).to.deep.equal([]);
      expect(empty.metadataCalls().some((c) => c.pathname.endsWith('/benchmarks'))).to.equal(false);
    });

    it('surfaces a failing targets lookup as the transport error', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_BRAND }, WITH_TARGET, {
        upstream: createFakeUpstream({ targets: {} }),
      }));
      expect(error).to.be.instanceOf(ElementsTransportError);
      expect(error.status).to.equal(404);
    });
  });

  describe('metadata rounds (A2)', () => {
    it('needs only the projects list and the targets list when no domain, tag or segment is given', async () => {
      await resolve({ projectId: PROJECT_BRAND });
      expect(upstream.fetch.callCount).to.equal(2);
      expect(upstream.metadataCalls().map((c) => c.pathname.split('/').slice(-1)[0])).to.deep.equal(['projects', 'targets']);
      expect(upstream.elementCalls()).to.deep.equal([]);
    });

    it('does not treat a www. spelling as the project domain: only case, spaces and a slash are ignored', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_BRAND, domain: 'www.example-bank.com' }));
      expect(error).to.include({ code: 'unknownDomain', field: 'domain' });
    });

    it('uses the project domain by default, without a benchmarks call', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND });
      expect(scope.domain).to.equal('example-bank.com');
      expect(scope.compareDomain).to.equal(null);
      expect(upstream.metadataCalls().some((c) => c.pathname.endsWith('/benchmarks'))).to.equal(false);
    });

    it('accepts the project domain in another case without a benchmarks call', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND, domain: 'Example-Bank.COM/' });
      expect(scope.domain).to.equal('example-bank.com');
      expect(upstream.metadataCalls().some((c) => c.pathname.endsWith('/benchmarks'))).to.equal(false);
    });

    it('fetches the benchmarks of the resolved target once, for a domain and a compareDomain together', async () => {
      const scope = await resolve({
        projectId: PROJECT_BRAND, domain: 'COMPETITOR-B.com', compareDomain: 'northwind-markets.com/business-banking/',
      });
      expect(scope.domain).to.equal('competitor-b.com');
      expect(scope.compareDomain).to.equal('northwind-markets.com/business-banking');
      const benchmarkCalls = upstream.metadataCalls().filter((c) => c.pathname.endsWith('/benchmarks'));
      expect(benchmarkCalls).to.have.length(1);
      expect(benchmarkCalls[0].pathname).to.include(`/targets/${TARGET_DESKTOP}/benchmarks`);
    });

    it('keys the benchmarks by the requested target', async () => {
      await resolve({ projectId: PROJECT_BRAND, targetId: TARGET_PHONE, domain: 'competitor-b.com' });
      const call = upstream.metadataCalls().find((c) => c.pathname.endsWith('/benchmarks'));
      expect(call.pathname).to.include(`/targets/${TARGET_PHONE}/benchmarks`);
    });

    it('starts the benchmarks for the stale default and relaunches them for the target actually used', async () => {
      const items = makeProjectItems();
      items[2].targets_stats.target.id = '20000000-0000-4000-8000-0000000000aa';
      await resolve({ projectId: PROJECT_BRAND, domain: 'competitor-b.com' }, WITH_TARGET, {
        upstream: createFakeUpstream({ projectItems: items }),
      });
      const paths = upstream.metadataCalls().filter((c) => c.pathname.endsWith('/benchmarks')).map((c) => c.pathname);
      expect(paths).to.have.length(2);
      expect(paths[1]).to.include(TARGET_DESKTOP);
    });

    it('fetches the Tag filter only when tags are set, and the segments only when a segment is set', async () => {
      await resolve({ projectId: PROJECT_BRAND });
      expect(upstream.elementCalls()).to.have.length(0);
      expect(upstream.metadataCalls().some((c) => c.pathname.endsWith('/segments'))).to.equal(false);
      await resolve({ projectId: PROJECT_BRAND, tags: ['loans'], segmentId: SEGMENT_ID });
      expect(upstream.elementCalls().map((c) => c.elementId)).to.deep.equal([IDS.TAG_FILTER]);
      expect(upstream.metadataCalls().some((c) => c.pathname.endsWith('/segments'))).to.equal(true);
    });
  });

  describe('domain, tag and segment validation', () => {
    it('answers 400 unknownDomain on the domain field, echoing the value safely', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_BRAND, domain: 'not-a-competitor.com' }));
      expect(error).to.include({ status: 400, code: 'unknownDomain', field: 'domain' });
      expect(error.message).to.include('not-a-competitor.com');
    });

    it('answers 400 unknownDomain on the compareDomain field', async () => {
      const error = await rejection(resolve({ projectId: PROJECT_BRAND, compareDomain: 'nope.com' }));
      expect(error).to.include({ code: 'unknownDomain', field: 'compareDomain' });
    });

    it('validates the tags against the Tag filter of the project and target (exact match)', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND, tags: ['loans', 'loans__business'] });
      expect(scope.tags).to.deep.equal(['loans', 'loans__business']);
      const [call] = upstream.elementCalls();
      expect(call.body).to.deep.equal({ project_id: PROJECT_BRAND, target_id: TARGET_DESKTOP });

      const error = await rejection(resolve({ projectId: PROJECT_BRAND, tags: ['loans', 'Loans'] }));
      expect(error).to.include({ status: 400, code: 'unknownTag', field: 'tags' });
      expect(error.message).to.include('Loans');
    });

    it('validates the segment against the project\'s segments and returns its stored id', async () => {
      const scope = await resolve({ projectId: PROJECT_BRAND, segmentId: SEGMENT_ID.toUpperCase() });
      expect(scope.segmentId).to.equal(SEGMENT_ID);
      const error = await rejection(resolve({ projectId: PROJECT_BRAND, segmentId: '30000000-0000-4000-8000-0000000000ff' }));
      expect(error).to.include({ status: 400, code: 'unknownSegment', field: 'segmentId' });
    });

    it('checks the target before the domain, tags and segment', async () => {
      const error = await rejection(resolve({
        projectId: PROJECT_BRAND, targetId: TARGET_OTHER, domain: 'nope.com', tags: ['nope'], segmentId: SEGMENT_ID,
      }));
      expect(error.code).to.equal('targetNotInProject');
    });

    it('answers 400 for an unknown targetId and discards the round-2 lookups it already started for it', async () => {
      // The requested id is used, unvalidated, to start the benchmarks and Tag filter lookups in
      // parallel with the targets list (the parallelism is deliberate: at most two wasted calls,
      // inside the workspace). Their answers are fine here, and must still not be used.
      const error = await rejection(resolve({
        projectId: PROJECT_BRAND, targetId: TARGET_OTHER, domain: 'competitor-b.com', tags: ['loans'],
      }));
      expect(error).to.be.instanceOf(SeoError);
      expect(error).to.include({ status: 400, code: 'targetNotInProject' });
      expect(upstream.metadataCalls().find((c) => c.pathname.endsWith('/benchmarks')).pathname).to.include(`/targets/${TARGET_OTHER}/`);
      expect(upstream.elementCalls().map((c) => [c.elementId, c.body.target_id])).to.deep.equal([[IDS.TAG_FILTER, TARGET_OTHER]]);
      // projects, targets, benchmarks, Tag filter: nothing was relaunched for a real target, and
      // no data element was called.
      expect(upstream.calls).to.have.length(4);
    });

    it('reports the domain before the tags and the tags before the segment', async () => {
      expect((await rejection(resolve({ projectId: PROJECT_BRAND, domain: 'nope.com', tags: ['nope'] }))).code).to.equal('unknownDomain');
      expect((await rejection(resolve({ projectId: PROJECT_BRAND, tags: ['nope'], segmentId: '30000000-0000-4000-8000-0000000000ff' }))).code).to.equal('unknownTag');
    });

    it('surfaces an upstream failure of a validation lookup instead of a false "unknown" answer', async () => {
      const failing = createFakeUpstream({ elements: { [IDS.TAG_FILTER]: { status: 500, body: { message: 'x' } } } });
      const error = await rejection(resolve({ projectId: PROJECT_BRAND, tags: ['loans'] }, WITH_TARGET, { upstream: failing }));
      expect(error).to.be.instanceOf(ElementsTransportError);
      expect(error.status).to.equal(500);
    });

    it('does not leave an unhandled rejection when a started lookup fails after an earlier check fails', async () => {
      const unhandled = sinon.stub();
      process.on('unhandledRejection', unhandled);
      globalThis.fetch = sinon.stub().callsFake(async (url) => {
        if (String(url).includes('/benchmarks')) {
          return fakeResponse(500, { message: 'x' });
        }
        return createFakeUpstream().fetch(url, { method: 'GET' });
      });
      const session = createSeoSession({ env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID });
      const error = await rejection(resolveScope({
        session, hosts, query: blankQuery({ projectId: PROJECT_BRAND, targetId: TARGET_OTHER, domain: 'competitor-b.com' }), spec: WITH_TARGET,
      }));
      await new Promise((resolveTimer) => {
        setTimeout(resolveTimer, 10);
      });
      process.off('unhandledRejection', unhandled);
      expect(error.code).to.equal('targetNotInProject');
      expect(unhandled.called).to.equal(false);
    });
  });

  describe('buildEnvelopeScope', () => {
    it('echoes what was measured, with the target structured and the workspace id nowhere', async () => {
      const resolved = await resolve({ projectId: PROJECT_BRAND, tags: ['loans'], segmentId: SEGMENT_ID });
      const query = blankQuery({
        projectId: PROJECT_BRAND, serpFeatures: ['AIO'], intents: ['commercial'], urlContains: '/biz', tags: ['loans'],
      });
      const scope = buildEnvelopeScope({
        query, resolved, granularity: 'week', effective: { start: '2026-09-15', end: '2026-10-13' },
      });
      expect(scope).to.deep.equal({
        projectId: PROJECT_BRAND,
        projectTitle: 'Example Bank Business',
        projectDomain: 'example-bank.com',
        projectDefaulted: false,
        projectsLimitedToBrand: false,
        targetId: TARGET_DESKTOP,
        target: {
          engine: 'google', device: 'desktop', location: 'United Kingdom', language: 'English/en', database: 'gb',
        },
        domain: 'example-bank.com',
        compareDomain: null,
        startDate: '2026-09-15',
        endDate: '2026-10-13',
        effectiveStartDate: '2026-09-15',
        effectiveEndDate: '2026-10-13',
        granularity: 'week',
        serpFeatures: ['AIO'],
        intents: ['commercial'],
        tags: ['loans'],
        segmentId: SEGMENT_ID,
        urlEquals: null,
        urlContains: '/biz',
      });
      expect(JSON.stringify(scope)).to.not.include(WORKSPACE_ID);
    });

    it('is null where there is no project, target or effective date, and echoes projectDefaulted', async () => {
      const resolved = await resolve({}, { project: 'optional', target: false });
      const scope = buildEnvelopeScope({ query: blankQuery(), resolved });
      expect(scope).to.include({
        projectId: null,
        projectTitle: null,
        projectDomain: null,
        projectDefaulted: false,
        targetId: null,
        target: null,
        domain: null,
        compareDomain: null,
        effectiveStartDate: null,
        effectiveEndDate: null,
        granularity: null,
      });
      const defaulted = buildEnvelopeScope({ query: blankQuery(), resolved: await resolve({}) });
      expect(defaulted.projectDefaulted).to.equal(true);
    });
  });
});
