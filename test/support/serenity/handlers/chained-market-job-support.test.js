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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

const TOKEN = { promise_token: 'live-token' };

describe('handlers/chained-market-job-support.js', () => {
  let mod;
  let enqueueStub;
  let handleCreateStub;
  let resolveModelsStub;
  let log;

  before(async () => {
    enqueueStub = sinon.stub();
    handleCreateStub = sinon.stub().resolves({ status: 201 });
    resolveModelsStub = sinon.stub().resolves(['default-model']);
    mod = await esmock('../../../../src/support/serenity/handlers/chained-market-job-support.js', {
      '../../../../src/support/serenity/async-prompt-gen.js': {
        maybeEnqueueMarketGeneration: (...args) => enqueueStub(...args),
      },
      '../../../../src/support/serenity/handlers/markets-subworkspace.js': {
        handleCreateMarketSubworkspace: (...args) => handleCreateStub(...args),
      },
      '../../../../src/support/serenity/default-models.js': {
        resolveDefaultModelIds: (...args) => resolveModelsStub(...args),
      },
    });
  });

  beforeEach(() => {
    enqueueStub.reset();
    enqueueStub.resolves({ jobId: 'gen-1', status: 'provisioning', reused: false });
    handleCreateStub.resetHistory();
    resolveModelsStub.resetHistory();
    log = { error: sinon.stub(), warn: sinon.stub(), info: sinon.stub() };
  });

  describe('assertChainedMarketMetadata', () => {
    it('throws a non-retryable coded error when identifiers are missing', () => {
      let caught;
      try {
        mod.assertChainedMarketMetadata({ brandId: 'b', orgId: 'o' }, 'x-job');
      } catch (e) {
        caught = e;
      }
      expect(caught.code).to.equal('invalid_job_metadata');
      expect(caught.message).to.not.contain('promise');
    });

    it('accepts complete metadata', () => {
      expect(() => mod.assertChainedMarketMetadata(
        {
          brandId: 'b', workspaceId: 'w', orgId: 'o', parentWorkspaceId: 'p',
        },
        'x-job',
      )).to.not.throw();
    });

    it('refuses a job whose workspace is the org parent, or that lacks the parent id', () => {
      expect(() => mod.assertChainedMarketMetadata(
        {
          brandId: 'b', workspaceId: 'p', orgId: 'o', parentWorkspaceId: 'p',
        },
        'x-job',
      )).to.throw(/org parent/);
      expect(() => mod.assertChainedMarketMetadata(
        { brandId: 'b', workspaceId: 'w', orgId: 'o' },
        'x-job',
      )).to.throw(/parentWorkspaceId/);
    });
  });

  describe('buildChainedMarketInputs', () => {
    it('synthesizes ctx and auth from metadata without carrying the promise token', () => {
      const context = { env: { A: 1 }, dataAccess: {}, params: { keep: 1 } };
      const { ctx, auth } = mod.buildChainedMarketInputs(context, {
        brandId: 'b',
        workspaceId: 'w',
        parentWorkspaceId: 'p',
        orgId: 'o',
        requestBody: { market: 'us' },
        promiseToken: TOKEN,
      });
      expect(ctx.params).to.deep.equal({ keep: 1, spaceCatId: 'o', brandId: 'b' });
      expect(ctx.data).to.deep.equal({ market: 'us' });
      expect(ctx.env).to.equal(context.env);
      expect(JSON.stringify(ctx)).to.not.contain('live-token');
      expect(auth).to.deep.equal({
        mode: 'subworkspace', brandUuid: 'b', workspaceId: 'w', parentWorkspaceId: 'p',
      });
    });

    it('defaults a missing request body and parent workspace', () => {
      const { ctx, auth } = mod.buildChainedMarketInputs(
        {},
        { brandId: 'b', workspaceId: 'w', orgId: 'o' },
      );
      expect(ctx.data).to.deep.equal({});
      expect(auth.parentWorkspaceId).to.equal(null);
    });
  });

  describe('createTokenHandoff', () => {
    const args = { enabled: true, generateRequested: true, producerParams: { market: 'US' } };

    it('forwards the token and reports a hand-off for a newly enqueued job', async () => {
      const handoff = mod.createTokenHandoff({ promiseToken: TOKEN });
      const handle = await handoff.enqueue({}, args);
      expect(handle.jobId).to.equal('gen-1');
      expect(enqueueStub.firstCall.args[1].producerParams)
        .to.deep.equal({ market: 'US', promiseToken: TOKEN });
      expect(handoff.handedOff()).to.equal(true);
    });

    it('forwards the token to ONE new job only; later markets are skipped, not given a shared token', async () => {
      const handoff = mod.createTokenHandoff({ promiseToken: TOKEN });
      await handoff.enqueue({}, args);
      const second = await handoff.enqueue({}, args);
      expect(second).to.equal(null);
      expect(enqueueStub).to.have.been.calledOnce;
    });

    it('does not claim a hand-off when the generation job was reused', async () => {
      enqueueStub.resolves({ jobId: 'live-1', status: 'provisioning', reused: true });
      const handoff = mod.createTokenHandoff({ promiseToken: TOKEN });
      await handoff.enqueue({}, args);
      expect(handoff.handedOff()).to.equal(false);
    });

    it('does not claim a hand-off when nothing was enqueued', async () => {
      enqueueStub.resolves(null);
      const handoff = mod.createTokenHandoff({ promiseToken: TOKEN });
      await handoff.enqueue({}, args);
      expect(handoff.handedOff()).to.equal(false);
    });

    it('retains the token after a blocked market for the next admitted market', async () => {
      const blocked = { status: 'blocked', reason: 'readiness-disabled' };
      enqueueStub.onFirstCall().resolves(blocked);
      enqueueStub.onSecondCall().resolves({ jobId: 'gen-2', status: 'provisioning' });
      const handoff = mod.createTokenHandoff({ promiseToken: TOKEN });

      expect(await handoff.enqueue({}, args)).to.equal(blocked);
      expect(handoff.handedOff()).to.equal(false);
      expect(await handoff.enqueue({}, {
        ...args, producerParams: { market: 'CA' },
      })).to.include({ jobId: 'gen-2' });
      expect(enqueueStub.secondCall.args[1].producerParams)
        .to.deep.equal({ market: 'CA', promiseToken: TOKEN });
      expect(handoff.handedOff()).to.equal(true);
    });

    it('adds no token when the job holds none', async () => {
      const handoff = mod.createTokenHandoff({});
      await handoff.enqueue({}, args);
      expect(enqueueStub.firstCall.args[1].producerParams).to.not.have.property('promiseToken');
      expect(handoff.handedOff()).to.equal(false);
    });
  });

  describe('buildChainedMarketDeps', () => {
    const build = (extra = {}) => mod.buildChainedMarketDeps({
      workspaceId: 'w', enqueueGeneration: enqueueStub, ...extra,
    });

    it('takes the caller from metadata and never stamps a placeholder', () => {
      expect(build({ callerId: 'user-1' }).resolveCallerId({})).to.equal('user-1');
      expect(build().resolveCallerId({})).to.equal(undefined);
      expect(build({ callerId: '' }).resolveCallerId({})).to.equal(undefined);
    });

    it('pins the already-resolved workspace for ensureSubworkspace and the market create', async () => {
      const deps = build();
      expect(await deps.ensureSubworkspace()).to.equal('w');
      await deps.handleCreateMarketSubworkspace('t', 'brand', 'parent', {}, log, null, 'reload', { o: 1 });
      expect(handleCreateStub.firstCall.args)
        .to.deep.equal(['t', 'brand', 'parent', {}, log, 'w', 'reload', { o: 1 }]);
    });

    it('prefers explicit modelIds, else resolves the defaults', async () => {
      expect(await build({ modelIds: ['m1'] }).resolveDefaultModelIds('t', 'w', 'b', log))
        .to.deep.equal(['m1']);
      expect(resolveModelsStub).to.not.have.been.called;
      expect(await build({ modelIds: [] }).resolveDefaultModelIds('t', 'w', 'b', log))
        .to.deep.equal(['default-model']);
    });

    it('routes generation through the supplied enqueue', () => {
      expect(build().maybeEnqueueMarketGeneration).to.equal(enqueueStub);
    });

    it('supplies findFailedProvisioningPointer, which the enqueue branch calls unguarded', () => {
      expect(build().findFailedProvisioningPointer).to.be.a('function');
    });

    it('mirrors the controller helpers', async () => {
      const deps = build();
      expect(deps.resolveBrandName({ brandDisplayName: 'Disp', brandNames: ['A'] })).to.equal('Disp');
      expect(deps.resolveBrandName({ brandNames: ['A'] })).to.equal('A');
      expect(deps.resolveBrandName({ brandNames: [] })).to.equal('');
      expect(deps.resolveBrandName({})).to.equal('');
      expect(deps.reqCtxOf({ params: { spaceCatId: 's', brandId: 'b' } }, { brandUuid: 'u', workspaceId: 'w' }))
        .to.deep.equal({
          spaceCatId: 's', brandId: 'b', brandUuid: 'u', workspaceId: 'w',
        });

      const findById = sinon.stub().resolves({ getSemrushSubWorkspaceId: () => 'ptr' });
      const ctx = { dataAccess: { Brand: { findById } } };
      expect(await deps.brandPointerReloader(ctx, 'u')()).to.equal('ptr');
      expect(await deps.brandPointerReloader({}, 'u')()).to.equal(null);
      expect(await deps.loadBrand(ctx, 'u')).to.have.property('getSemrushSubWorkspaceId');

      findById.resolves(null);
      expect(await deps.brandPointerReloader(ctx, 'u')()).to.equal(null);
      let notFound;
      try {
        await deps.loadBrand(ctx, 'u');
      } catch (e) {
        notFound = e;
      }
      expect(notFound.status).to.equal(404);
      let noModel;
      try {
        await deps.loadBrand({}, 'u');
      } catch (e) {
        noModel = e;
      }
      expect(noModel.status).to.equal(500);
    });
  });

  describe('runChainedMarketJob', () => {
    const base = () => ({ brandId: 'b', log, jobName: 'x-job' });

    it('returns the result untouched when no token was handed off', async () => {
      const out = await mod.runChainedMarketJob({
        ...base(),
        run: async () => ({ status: 201, body: {} }),
        handoff: { handedOff: () => false },
      });
      expect(out).to.deep.equal({ status: 201, body: {} });
    });

    it('flags the hand-off on success', async () => {
      const out = await mod.runChainedMarketJob({
        ...base(), run: async () => ({ status: 201, body: {} }), handoff: { handedOff: () => true },
      });
      expect(out).to.deep.equal({ status: 201, body: {}, tokenHandedOff: true });
    });

    it('rethrows a failure when no token was handed off', async () => {
      const boom = new Error('boom');
      let caught;
      try {
        await mod.runChainedMarketJob({
          ...base(), run: async () => { throw boom; }, handoff: { handedOff: () => false },
        });
      } catch (e) {
        caught = e;
      }
      expect(caught).to.equal(boom);
    });

    it('keeps the hand-off flag on a post-hand-off failure and logs only safe fields', async () => {
      const out = await mod.runChainedMarketJob({
        ...base(),
        run: async () => { throw new Error('late failure'); },
        handoff: { handedOff: () => true },
      });
      expect(out.tokenHandedOff).to.equal(true);
      expect(out.status).to.equal(500);
      expect(log.error.firstCall.args[1]).to.deep.equal({ brandId: 'b', error: 'late failure' });
    });
  });
});
