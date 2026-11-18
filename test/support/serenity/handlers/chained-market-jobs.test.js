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
import { assertChainedJobStillApplies } from '../../../../src/support/serenity/handlers/chained-job-guard.js';
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';

use(sinonChai);

const TOKEN = { promise_token: 'live-token' };
const SRC = '../../../../src/support/serenity/handlers';

// Table-driven so another chained market job can join: each differs only in the run*
// orchestration it calls and the job type it exports.
const JOBS = [
  {
    file: 'activate-markets-job.js',
    handlerName: 'activateMarketsJobHandler',
    typeName: 'ACTIVATE_MARKETS_JOB_TYPE',
    type: 'serenity-activate-markets',
    orchestration: 'activate-markets-orchestration.js',
    runName: 'runActivateMarkets',
    jobName: 'activate-markets-job',
  },
];

JOBS.forEach((spec) => {
  describe(`handlers/${spec.file}`, () => {
    let mod;
    let runStub;
    let flagStub;
    let guardStub;
    let transportStub;
    let enqueueStub;
    let context;
    let transport;

    const makeMetadata = (overrides = {}) => ({
      brandId: 'brand-1',
      workspaceId: 'ws-1',
      parentWorkspaceId: 'parent-1',
      orgId: 'org-1',
      requestBody: { market: 'us', languageCode: 'en' },
      callerId: 'user-9',
      promiseToken: TOKEN,
      ...overrides,
    });
    const makeJob = (metadata) => ({ getMetadata: () => metadata });
    const call = (metadata) => mod[spec.handlerName](context, makeJob(metadata), 'access-tok');

    before(async () => {
      runStub = sinon.stub();
      flagStub = sinon.stub();
      guardStub = sinon.stub();
      transportStub = sinon.stub();
      enqueueStub = sinon.stub();
      const support = await esmock(`${SRC}/chained-market-job-support.js`, {
        [`${SRC}/../async-prompt-gen.js`]: {
          maybeEnqueueMarketGeneration: (...args) => enqueueStub(...args),
        },
      });
      mod = await esmock(`${SRC}/${spec.file}`, {
        [`${SRC}/../../data-access.js`]: {
          createWriterDataAccess: (ctx) => ctx.writerDataAccess ?? ctx.dataAccess,
        },
        [`${SRC}/../rest-transport.js`]: { createSerenityTransport: (...a) => transportStub(...a) },
        [`${SRC}/${spec.orchestration}`]: { [spec.runName]: (...a) => runStub(...a) },
        [`${SRC}/chained-job-guard.js`]: { assertChainedJobStillApplies: (...a) => guardStub(...a) },
        [`${SRC}/chained-market-job-support.js`]: support,
        [`${SRC}/../mapping-rows.js`]: {
          requiresCompleteProjectRows: (...a) => flagStub(...a),
        },
      });
    });

    beforeEach(() => {
      clearSerenityFlagCache();
      transport = { name: 'transport' };
      transportStub.reset();
      transportStub.returns(transport);
      guardStub.reset();
      guardStub.resolves({ ok: true });
      flagStub.reset();
      flagStub.resolves(false);
      runStub.reset();
      runStub.resolves({ status: 201, body: { geoTargetId: 2840 } });
      enqueueStub.reset();
      enqueueStub.resolves({ jobId: 'gen-1', status: 'provisioning', reused: false });
      context = {
        env: { E: 1 },
        log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
        dataAccess: { services: { postgrestClient: { pg: true } } },
      };
    });

    it(`exports the ${spec.type} job type`, () => {
      expect(mod[spec.typeName]).to.equal(spec.type);
    });

    it('uses the serenity_v2 flag the runner stamped on the job (WP 1 P1b gate)', async () => {
      flagStub.resolves(false);
      await call({ ...makeMetadata(), serenityV2: true });
      expect(flagStub).not.to.have.been.called;
      expect(runStub.firstCall.args[0].auth.serenityV2).to.equal(true);
    });

    it('marks the run serenity_v2 from the org flag (WP 1 P1b gate)', async () => {
      flagStub.resolves(true);
      await call(makeMetadata());
      expect(flagStub.firstCall.args[1]).to.equal('org-1');
      expect(runStub.firstCall.args[0].auth.serenityV2).to.equal(true);
    });

    it('runs the orchestration with a synthesized ctx against the pre-resolved workspace', async () => {
      const result = await call(makeMetadata());

      expect(result).to.deep.equal({ status: 201, body: { geoTargetId: 2840 } });
      expect(guardStub).to.have.been.calledOnceWith(sinon.match({
        brandId: 'brand-1',
        workspaceId: 'ws-1',
        postgrestClient: { pg: true },
        jobName: spec.jobName,
        jobType: spec.type,
      }));
      expect(transportStub).to.have.been.calledOnceWith({ env: context.env, imsToken: 'access-tok' });
      const args = runStub.firstCall.args[0];
      expect(args.transport).to.equal(transport);
      expect(args.auth).to.deep.equal({
        mode: 'subworkspace', brandUuid: 'brand-1', workspaceId: 'ws-1', parentWorkspaceId: 'parent-1', serenityV2: false,
      });
      expect(args.ctx.params.spaceCatId).to.equal('org-1');
      expect(args.ctx.data).to.deep.equal({ market: 'us', languageCode: 'en' });
      expect(args.writeDeadline).to.be.a('number');
      expect(await args.deps.ensureSubworkspace()).to.equal('ws-1');
    });

    it('stands down without acting when the chain was superseded', async () => {
      guardStub.resolves({ ok: false, reason: 'workspace-repointed-or-cleared' });
      const result = await call(makeMetadata());
      expect(result).to.deep.equal({
        status: 207, body: { brandId: 'brand-1', status: 'superseded', markets: [] },
      });
      expect(runStub).to.not.have.been.called;
      expect(transportStub).to.not.have.been.called;
    });

    it('supersedes a real markets-only activation after a v2 flip without executing writes', async () => {
      const brandId = '55555555-5555-4555-8555-555555555555';
      const workspaceId = '22222222-2222-4222-8222-222222222222';
      const parentWorkspaceId = '11111111-1111-4111-8111-111111111111';
      const upsert = sinon.stub().throws(new Error('Mapping writes must not run'));
      const rows = [{
        brand_id: brandId,
        semrush_workspace_id: workspaceId,
        semrush_project_id: '44444444-4444-4444-8444-444444444444',
        semrush_location_id: 2840,
        language: 'en',
      }];
      const client = {
        from(table) {
          return {
            select() { return this; },
            eq() { return this; },
            is() { return this; },
            upsert,
            maybeSingle: async () => ({
              data: {
                id: brandId, organization_id: 'org-1', status: 'active', semrush_sub_workspace_id: workspaceId,
              },
            }),
            then: (resolve, reject) => Promise.resolve(table === 'feature_flags'
              ? { data: [{ brand_id: null, flag_value: true }], error: null }
              : { data: rows, count: rows.length, error: null }).then(resolve, reject),
          };
        },
      };
      context.dataAccess.services.postgrestClient = client;
      context.dataAccess.Organization = {
        findById: sinon.stub().resolves({ getSemrushWorkspaceId: () => parentWorkspaceId }),
      };
      guardStub.callsFake(assertChainedJobStillApplies);
      transport.createProject = sinon.stub();
      transport.listWorkspaceFamily = sinon.stub().resolves([
        { id: parentWorkspaceId, parent_id: null },
        { id: workspaceId, parent_id: parentWorkspaceId, title: 'Current workspace' },
      ]);
      transport.getWorkspaceRole = sinon.stub().resolves({ role: 'editor' });
      const result = await call(makeMetadata({
        brandId,
        workspaceId,
        parentWorkspaceId,
        requestBody: { markets: [{ market: 'DE', languageCode: 'de' }] },
      }));
      expect(result).to.deep.equal({
        status: 207, body: { brandId, status: 'superseded', markets: [] },
      });
      expect(runStub).not.to.have.been.called;
      expect(upsert).not.to.have.been.called;
      expect(transport.createProject).not.to.have.been.called;
      expect(transportStub).not.to.have.been.called;
      expect(enqueueStub).not.to.have.been.called;
    });

    it('fails fast, before any work, on incomplete metadata', async () => {
      let caught;
      try {
        await call(makeMetadata({ workspaceId: undefined }));
      } catch (e) {
        caught = e;
      }
      expect(caught.code).to.equal('invalid_job_metadata');
      expect(guardStub).to.not.have.been.called;
    });

    it('takes callerId from metadata and does not invent one when absent', async () => {
      await call(makeMetadata());
      expect(runStub.firstCall.args[0].deps.resolveCallerId({})).to.equal('user-9');
      await call(makeMetadata({ callerId: undefined }));
      expect(runStub.secondCall.args[0].deps.resolveCallerId({})).to.equal(undefined);
    });

    it('forwards the token only to a newly enqueued generation job and flags the hand-off', async () => {
      runStub.callsFake(async ({ ctx, deps }) => {
        const promptGeneration = await deps.maybeEnqueueMarketGeneration(ctx, {
          enabled: true, generateRequested: true, producerParams: { market: 'US' },
        });
        return { status: 201, body: { promptGeneration } };
      });
      const result = await call(makeMetadata());
      expect(enqueueStub.firstCall.args[1].producerParams.promiseToken).to.equal(TOKEN);
      expect(result.tokenHandedOff).to.equal(true);
      expect(result.body.promptGeneration.jobId).to.equal('gen-1');
    });

    it('does not flag a hand-off when the generation job was reused', async () => {
      enqueueStub.resolves({ jobId: 'live-1', status: 'provisioning', reused: true });
      runStub.callsFake(async ({ ctx, deps }) => {
        await deps.maybeEnqueueMarketGeneration(ctx, {
          enabled: true, generateRequested: true, producerParams: {},
        });
        return { status: 201, body: {} };
      });
      const result = await call(makeMetadata());
      expect(result).to.not.have.property('tokenHandedOff');
    });

    it('never logs the promise token, on failure or otherwise', async () => {
      runStub.rejects(new Error('upstream exploded'));
      let caught;
      try {
        await call(makeMetadata());
      } catch (e) {
        caught = e;
      }
      expect(caught.message).to.equal('upstream exploded');

      runStub.callsFake(async ({ ctx, deps }) => {
        await deps.maybeEnqueueMarketGeneration(ctx, {
          enabled: true, generateRequested: true, producerParams: {},
        });
        throw new Error('late failure');
      });
      const result = await call(makeMetadata());
      expect(result.tokenHandedOff).to.equal(true);
      expect(result.terminalFailure).to.include({ code: 'serenityMarketJobFailed' });

      const logged = JSON.stringify(['info', 'warn', 'error'].map((l) => context.log[l].args));
      expect(logged).to.not.contain('live-token');
      expect(logged).to.not.contain('promiseToken');
    });
  });
});
