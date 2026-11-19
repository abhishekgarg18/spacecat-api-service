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
import sinonChai from 'sinon-chai';
import sinon from 'sinon';
import esmock from 'esmock';

import {
  isAsyncPromptGenEnabled,
  resolveJobStarterId,
  callerMayReauth,
  toGenerationJobDto,
} from '../../../src/support/serenity/async-prompt-gen.js';

use(chaiAsPromised);
use(sinonChai);

function ctxWithProfile(profile) {
  return { attributes: { authInfo: { getProfile: () => profile } } };
}

function jobStub({
  status, result, error, metadata = {},
} = {}) {
  return {
    getId: () => 'job-9',
    getStatus: () => status,
    getResult: () => result,
    getError: () => error,
    getMetadata: () => metadata,
    getCreatedAt: () => '2026-09-01T00:00:00.000Z',
    getUpdatedAt: () => '2026-09-02T00:00:00.000Z',
  };
}

describe('async-prompt-gen', () => {
  describe('isAsyncPromptGenEnabled', () => {
    it('is on only for the explicit "true" flag', () => {
      expect(isAsyncPromptGenEnabled({ SERENITY_ASYNC_PROMPT_GEN: 'true' })).to.equal(true);
      expect(isAsyncPromptGenEnabled({ SERENITY_ASYNC_PROMPT_GEN: 'TRUE' })).to.equal(true);
      expect(isAsyncPromptGenEnabled({ SERENITY_ASYNC_PROMPT_GEN: 'false' })).to.equal(false);
      expect(isAsyncPromptGenEnabled({})).to.equal(false);
      expect(isAsyncPromptGenEnabled(undefined)).to.equal(false);
    });
  });

  describe('resolveJobStarterId (the job starter, as enterprise sessions carry it)', () => {
    it('reads user_id, else sub, else email, and null when none is present', () => {
      // user_id wins when present, so jobs stamped before sub was accepted still match.
      expect(resolveJobStarterId(ctxWithProfile({ user_id: 'U1', sub: 'S1' }))).to.equal('U1');
      expect(resolveJobStarterId(ctxWithProfile({ sub: 'S1', email: 'e@x' }))).to.equal('S1');
      expect(resolveJobStarterId(ctxWithProfile({ email: 'e@x' }))).to.equal('e@x');
      expect(resolveJobStarterId(ctxWithProfile({}))).to.equal(null);
      expect(resolveJobStarterId({})).to.equal(null);
    });
  });

  describe('callerMayReauth (fail-closed strict equality)', () => {
    it('permits only a matching, resolvable pair of ids', () => {
      expect(callerMayReauth('U1', 'U1')).to.equal(true);
      expect(callerMayReauth('U1', 'U2')).to.equal(false);
      expect(callerMayReauth(null, 'U1')).to.equal(false);
      expect(callerMayReauth('U1', null)).to.equal(false);
      expect(callerMayReauth('', '')).to.equal(false);
    });
  });

  describe('toGenerationJobDto (token-safe projection)', () => {
    it('never leaks the promise token or raw metadata', () => {
      const dto = toGenerationJobDto(jobStub({
        status: 'IN_PROGRESS',
        metadata: { promiseToken: { promise_token: 'SECRET' }, seeds: [1, 2], jobType: 'x' },
      }));
      const serialized = JSON.stringify(dto);
      expect(serialized).to.not.contain('SECRET');
      expect(serialized).to.not.contain('promiseToken');
      expect(serialized).to.not.contain('seeds');
      expect(dto).to.have.keys(['jobId', 'jobType', 'status', 'result', 'error', 'createdAt', 'updatedAt']);
      expect(dto.jobType).to.equal('generateSemrushMarket');
    });

    it('projects a whitelisted result only when COMPLETED', () => {
      const dto = toGenerationJobDto(jobStub({
        status: 'COMPLETED',
        result: {
          promptCount: 5, projectId: 'p9', published: true, verdict: 'ship', secretField: 'x',
        },
      }));
      expect(dto.result).to.deep.equal({
        promptCount: 5, projectId: 'p9', published: true, verdict: 'ship',
      });
      expect(dto.error).to.equal(null);
    });

    it('surfaces a needsReauth flag on a NEEDS_REAUTH failure', () => {
      const dto = toGenerationJobDto(jobStub({
        status: 'FAILED',
        error: { code: 'NEEDS_REAUTH', message: 'dead token', retryable: false },
      }));
      expect(dto.result).to.equal(null);
      expect(dto.error).to.deep.equal({
        code: 'NEEDS_REAUTH', message: 'dead token', retryable: false, needsReauth: true,
      });
    });
  });

  describe('maybeEnqueueMarketGeneration', () => {
    let enqueueStub;
    let maybeEnqueueMarketGeneration;

    let getBrandBaseSiteIdStub;
    let sandbox;
    before(async () => {
      ({ maybeEnqueueMarketGeneration } = await esmock('../../../src/support/serenity/async-prompt-gen.js', {
        '../../../src/support/serenity/handlers/semrush-market-generation-job.js': {
          enqueueSemrushMarketGeneration: (...args) => enqueueStub(...args),
          SEMRUSH_MARKET_GENERATION_PUBLIC_JOB_TYPE: 'generateSemrushMarket',
        },
        '../../../src/support/brands-storage.js': {
          getBrandBaseSiteId: (...args) => getBrandBaseSiteIdStub(...args),
        },
      }));
    });
    beforeEach(() => {
      sandbox = sinon.createSandbox();
      enqueueStub = sandbox.stub();
      getBrandBaseSiteIdStub = sandbox.stub().resolves('site-xyz');
    });
    afterEach(() => sandbox.restore());

    function siteCtx() {
      return {
        params: { spaceCatId: 'org-1' },
        dataAccess: { services: { postgrestClient: { from: () => ({}) } } },
        attributes: { authInfo: { getProfile: () => ({ user_id: 'U1' }) } },
      };
    }

    it('resolves siteId from the brand base site when the entry point supplies none (SEC-5 scoping)', async () => {
      getBrandBaseSiteIdStub.resolves('site-xyz');
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      await maybeEnqueueMarketGeneration(siteCtx(), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b' },
      });
      expect(getBrandBaseSiteIdStub).to.have.been.calledWith('org-1', 'b');
      expect(enqueueStub.firstCall.args[1].siteId).to.equal('site-xyz');
    });

    it('keeps a supplied siteId and does not resolve the brand base site', async () => {
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      await maybeEnqueueMarketGeneration(siteCtx(), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b', siteId: 'supplied-site' },
      });
      expect(getBrandBaseSiteIdStub).to.not.have.been.called;
      expect(enqueueStub.firstCall.args[1].siteId).to.equal('supplied-site');
    });

    it('blocks without creating an unpollable job when the brand base-site resolve throws', async () => {
      getBrandBaseSiteIdStub.rejects(new Error('unresolvable'));
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      const outcome = await maybeEnqueueMarketGeneration(siteCtx(), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b' },
      });
      expect(outcome).to.deep.equal({ status: 'blocked', reason: 'site-unavailable', retryable: false });
      expect(enqueueStub).to.not.have.been.called;
    });

    it('blocks when neither the market nor the brand has an owning site', async () => {
      getBrandBaseSiteIdStub.resolves(null);
      const outcome = await maybeEnqueueMarketGeneration(siteCtx(), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b' },
      });
      expect(outcome).to.deep.equal({ status: 'blocked', reason: 'site-unavailable', retryable: false });
      expect(enqueueStub).to.not.have.been.called;
    });

    it('returns null (no enqueue) when the feature is off or not requested', async () => {
      const off = await maybeEnqueueMarketGeneration({}, {
        enabled: false, generateRequested: true, producerParams: {},
      });
      const notRequested = await maybeEnqueueMarketGeneration({}, {
        enabled: true, generateRequested: false, producerParams: {},
      });
      expect(off).to.equal(null);
      expect(notRequested).to.equal(null);
      expect(enqueueStub).to.not.have.been.called;
    });

    it('returns a blocked outcome without a job identity on an empty catalogue', async () => {
      enqueueStub.resolves({ enqueued: false, reason: 'no-seeds' });
      const out = await maybeEnqueueMarketGeneration(ctxWithProfile({ user_id: 'U1' }), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b' },
      });
      expect(out).to.deep.equal({ status: 'blocked', reason: 'no-seeds', retryable: false });
    });

    it('keeps disabled and unavailable readiness actionable without inventing a job', async () => {
      for (const reason of ['readiness-disabled', 'readiness-unavailable']) {
        enqueueStub.resolves({ enqueued: false, reason });
        // eslint-disable-next-line no-await-in-loop
        const out = await maybeEnqueueMarketGeneration(ctxWithProfile({ user_id: 'U1' }), {
          enabled: true, generateRequested: true, producerParams: { brandId: 'b' },
        });
        expect(out).to.deep.equal({ status: 'blocked', reason, retryable: true });
      }
    });

    it('passes the caller stable id and maps an enqueued job to a provisioning handle', async () => {
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      const out = await maybeEnqueueMarketGeneration(ctxWithProfile({ user_id: 'U1' }), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b' },
      });
      expect(out).to.deep.equal({ jobId: 'job-1', status: 'provisioning', reused: false });
      expect(enqueueStub.firstCall.args[1].imsUserId).to.equal('U1');
    });

    it('stamps an enterprise starter (no user_id) by the IMS user id in sub', async () => {
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      await maybeEnqueueMarketGeneration(ctxWithProfile({ sub: 'ENT@AdobeID', email: 'ENT@AdobeID' }), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b', siteId: 's' },
      });
      expect(enqueueStub.firstCall.args[1].imsUserId).to.equal('ENT@AdobeID');
    });

    it('stamps no starter when the session carries no IMS user id', async () => {
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      await maybeEnqueueMarketGeneration(ctxWithProfile({}), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b', siteId: 's' },
      });
      expect(enqueueStub.firstCall.args[1].imsUserId).to.equal(null);
    });

    it('maps a reused live job to a provisioning handle', async () => {
      enqueueStub.resolves({ enqueued: false, reused: true, jobId: 'job-1' });
      const out = await maybeEnqueueMarketGeneration(ctxWithProfile({ user_id: 'U1' }), {
        enabled: true, generateRequested: true, producerParams: {},
      });
      expect(out).to.deep.equal({ jobId: 'job-1', status: 'provisioning', reused: true });
    });

    it('defaults an omitted organizationId to context.params.spaceCatId', async () => {
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      await maybeEnqueueMarketGeneration(siteCtx(), {
        enabled: true, generateRequested: true, producerParams: { brandId: 'b', siteId: 's' },
      });
      expect(enqueueStub.firstCall.args[1].organizationId).to.equal('org-1');
    });

    it('preserves an explicit producer organizationId over the context default', async () => {
      enqueueStub.resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      await maybeEnqueueMarketGeneration(siteCtx(), {
        enabled: true,
        generateRequested: true,
        producerParams: { brandId: 'b', siteId: 's', organizationId: 'explicit-org' },
      });
      expect(enqueueStub.firstCall.args[1].organizationId).to.equal('explicit-org');
    });
  });

  describe('enqueueMarketGenerations', () => {
    let enqueueStub;
    let mod;
    let log;

    before(async () => {
      enqueueStub = sinon.stub();
      mod = await esmock('../../../src/support/serenity/async-prompt-gen.js', {
        '../../../src/support/serenity/handlers/semrush-market-generation-job.js': {
          enqueueSemrushMarketGeneration: (...args) => enqueueStub(...args),
          SEMRUSH_MARKET_GENERATION_PUBLIC_JOB_TYPE: 'generateSemrushMarket',
        },
        '../../../src/support/brands-storage.js': {
          getBrandBaseSiteId: sinon.stub().resolves('site-xyz'),
        },
      });
    });

    beforeEach(() => {
      enqueueStub = sinon.stub().resolves({ enqueued: true, jobId: 'job-1', status: 'IN_PROGRESS' });
      log = { warn: sinon.stub() };
    });

    const ctx = (extra = {}) => ({
      params: { spaceCatId: 'org-1' },
      attributes: { authInfo: { getProfile: () => ({ user_id: 'U1' }) } },
      ...extra,
    });
    const inputs = [{ brandId: 'b', market: 'US', languageCode: 'en' }];

    it('does not export a resolveBrandName (the controller keeps its own closure)', () => {
      expect(mod.resolveBrandName).to.equal(undefined);
    });

    it('returns 0 without enqueuing for empty or missing inputs', async () => {
      expect(await mod.enqueueMarketGenerations(ctx(), { inputs: [], log })).to.equal(0);
      expect(await mod.enqueueMarketGenerations(ctx(), { log })).to.equal(0);
      expect(enqueueStub).to.not.have.been.called;
    });

    it('threads the promiseToken into the producer params when present', async () => {
      const token = { promise_token: 'pt' };
      const n = await mod.enqueueMarketGenerations(ctx(), {
        inputs, transport: {}, brandUuid: 'b', log, promiseToken: token, imsOrgId: 'ims',
      });
      expect(n).to.equal(1);
      const params = enqueueStub.firstCall.args[1];
      expect(params.promiseToken).to.equal(token);
      expect(params.imsOrgId).to.equal('ims');
      expect(params).to.not.have.property('callerId');
    });

    it('forwards a token to one new job only, never sharing it across markets', async () => {
      const token = { promise_token: 'pt' };
      const n = await mod.enqueueMarketGenerations(ctx(), {
        inputs: [...inputs, { ...inputs[0], market: 'DE' }],
        transport: {},
        brandUuid: 'b',
        log,
        promiseToken: token,
        imsOrgId: 'ims',
      });
      expect(n).to.equal(1);
      expect(enqueueStub).to.have.been.calledOnce;
    });

    it('stamps the callerId when given and does not count a reused job as enqueued', async () => {
      enqueueStub.resolves({ enqueued: false, reused: true, jobId: 'live-1' });
      const n = await mod.enqueueMarketGenerations(ctx(), {
        inputs, transport: {}, brandUuid: 'b', log, imsOrgId: 'ims', callerId: 'c1',
      });
      expect(n).to.equal(0);
      expect(enqueueStub.firstCall.args[1].callerId).to.equal('c1');
    });

    it('omits the promiseToken key entirely when none is given', async () => {
      await mod.enqueueMarketGenerations(ctx(), {
        inputs, transport: {}, brandUuid: 'b', log, imsOrgId: 'ims', callerId: 'c1',
      });
      const params = enqueueStub.firstCall.args[1];
      expect(params).to.not.have.property('promiseToken');
      expect(params.callerId).to.equal('c1');
    });

    it('resolves imsOrgId from the organization, falling back to the space id', async () => {
      const findById = sinon.stub().resolves({ getImsOrgId: () => 'ims-from-org' });
      await mod.enqueueMarketGenerations(ctx({ dataAccess: { Organization: { findById } } }), {
        inputs, transport: {}, brandUuid: 'b', log,
      });
      expect(enqueueStub.firstCall.args[1].imsOrgId).to.equal('ims-from-org');

      const org = (finder) => ctx({ dataAccess: { Organization: { findById: finder } } });
      const failing = sinon.stub().rejects(new Error('boom'));
      await mod.enqueueMarketGenerations(org(failing), {
        inputs, transport: {}, brandUuid: 'b', log,
      });
      expect(enqueueStub.secondCall.args[1].imsOrgId).to.equal('org-1');

      await mod.enqueueMarketGenerations(org(async () => ({})), {
        inputs, transport: {}, brandUuid: 'b', log,
      });
      expect(enqueueStub.thirdCall.args[1].imsOrgId).to.equal('org-1');
    });

    it('annotates the matching market entry and counts only real enqueues', async () => {
      enqueueStub.onSecondCall().resolves({ enqueued: false, reason: 'no-seeds' });
      const markets = [
        { market: 'US', languageCode: 'en', body: { id: 1 } },
        { market: 'DE', languageCode: 'de', body: {} },
      ];
      const n = await mod.enqueueMarketGenerations(ctx(), {
        inputs: [
          { brandId: 'b', market: 'US', languageCode: 'en' },
          { brandId: 'b', market: 'DE', languageCode: 'de' },
          { brandId: 'b', market: 'FR', languageCode: 'fr' },
        ],
        markets,
        transport: {},
        brandUuid: 'b',
        log,
        imsOrgId: 'ims',
      });
      expect(n).to.equal(2);
      expect(markets[0].body).to.deep.equal({
        id: 1, promptGeneration: { jobId: 'job-1', status: 'provisioning', reused: false },
      });
      expect(markets[1].body).to.deep.equal({
        promptGeneration: { status: 'blocked', reason: 'no-seeds', retryable: false },
      });
    });

    it('does not consume a forwarded token when the first market is blocked', async () => {
      enqueueStub.onFirstCall().resolves({ enqueued: false, reason: 'no-seeds' });
      const promiseToken = { promise_token: 'forwarded-once' };
      const n = await mod.enqueueMarketGenerations(ctx(), {
        inputs: [
          { brandId: 'b', market: 'US', languageCode: 'en' },
          { brandId: 'b', market: 'CA', languageCode: 'fr' },
        ],
        promiseToken,
        transport: {},
        brandUuid: 'b',
        log,
        imsOrgId: 'ims',
      });
      expect(n).to.equal(1);
      expect(enqueueStub).to.have.been.calledTwice;
      expect(enqueueStub.secondCall.args[1].promiseToken).to.equal(promiseToken);
    });

    it('is best-effort: an enqueue failure is logged and does not abort the batch', async () => {
      enqueueStub.onFirstCall().rejects(new Error('sqs down'));
      const n = await mod.enqueueMarketGenerations(ctx(), {
        inputs: [
          { brandId: 'b', market: 'US', languageCode: 'en' },
          { brandId: 'b', market: 'DE', languageCode: 'de' },
        ],
        transport: {},
        brandUuid: 'b',
        log,
        imsOrgId: 'ims',
      });
      expect(n).to.equal(1);
      expect(log.warn).to.have.been.calledOnce;
    });

    it('tolerates a missing log when an enqueue fails', async () => {
      enqueueStub.rejects(new Error('x'));
      expect(await mod.enqueueMarketGenerations(ctx(), {
        inputs, transport: {}, brandUuid: 'b', imsOrgId: 'ims',
      })).to.equal(0);
    });
  });
});
