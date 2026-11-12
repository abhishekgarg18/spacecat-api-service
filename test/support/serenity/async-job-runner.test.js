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
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { PROVISION_WORKSPACE_JOB_TYPE } from '../../../src/support/serenity/handlers/provision-workspace-job.js';

use(chaiAsPromised);
use(sinonChai);

function makeJob(initialMetadata = {}) {
  let metadata = { ...initialMetadata };
  let status;
  let error;
  let endedAt;
  return {
    getId: () => 'job-123',
    getMetadata: () => metadata,
    setMetadata: (m) => { metadata = m; },
    setStatus: (s) => { status = s; },
    getStatus: () => status,
    setError: (e) => { error = e; },
    getError: () => error,
    getEndedAt: () => endedAt,
    setEndedAt: (value) => { endedAt = value; },
    save: sinon.stub().resolves(),
    remove: sinon.stub().resolves(),
  };
}

describe('async-job-runner', () => {
  let sandbox;
  let exchangeTokenStub;
  let invalidatePromiseTokenStub;
  let getPromiseTokenStub;
  let resolvePromisePairStub;
  let createFromStub;
  let createAndEnqueueJob;
  let exchangeAndPersistPromiseToken;
  let invalidateJobPromiseToken;
  let persistTerminalWithoutCredentials;
  let assertTypedPromiseToken;
  let safeErrorLogFields;
  let PROMISE_PAIR_SEMRUSH;
  let NeedsReauthError;
  let isSerenityV2ActiveForOrgStub;
  let resolveQueuedProjectOrganizationStub;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    exchangeTokenStub = sandbox.stub();
    invalidatePromiseTokenStub = sandbox.stub().resolves();
    getPromiseTokenStub = sandbox.stub();
    resolvePromisePairStub = sandbox.stub().returns(undefined);
    isSerenityV2ActiveForOrgStub = sandbox.stub().resolves(false);
    resolveQueuedProjectOrganizationStub = sandbox.stub().resolves('owner-org');
    createFromStub = sandbox.stub().returns({
      exchangeToken: exchangeTokenStub,
      invalidatePromiseToken: invalidatePromiseTokenStub,
    });

    ({
      createAndEnqueueJob,
      exchangeAndPersistPromiseToken,
      invalidateJobPromiseToken,
      persistTerminalWithoutCredentials,
      safeErrorLogFields,
      assertTypedPromiseToken,
      PROMISE_PAIR_SEMRUSH,
      NeedsReauthError,
    } = await esmock('../../../src/support/serenity/async-job-runner.js', {
      '@adobe-aem-sites/spacecat-shared-ims-client': {
        ImsPromiseClient: {
          createFrom: createFromStub,
          CLIENT_TYPE: { CONSUMER: 'consumer', EMITTER: 'emitter' },
        },
      },
      '../../../src/support/utils.js': {
        getIMSPromiseToken: getPromiseTokenStub,
        resolvePromisePair: resolvePromisePairStub,
      },
      '../../../src/support/serenity/serenity-active.js': {
        isSerenityV2ActiveForOrg: isSerenityV2ActiveForOrgStub,
      },
      '../../../src/support/serenity/queued-project-workspace.js': {
        resolveQueuedProjectOrganization: resolveQueuedProjectOrganizationStub,
      },
    }));
  });

  afterEach(() => sandbox.restore());

  describe('safeErrorLogFields', () => {
    const cases = [
      { label: 'non-object input', error: null, expected: { errorName: 'UnknownError' } },
      {
        label: 'numeric code',
        error: Object.assign(new Error('not logged'), { code: 503 }),
        expected: { errorName: 'Error', errorCode: '503' },
      },
      {
        label: 'unsafe name',
        error: { name: 'unsafe name!' },
        expected: { errorName: 'UnknownError' },
      },
      {
        label: 'overlong name',
        error: { name: 'a'.repeat(65) },
        expected: { errorName: 'UnknownError' },
      },
      {
        label: 'unsafe code',
        error: { name: 'TypeError', code: 'unsafe code!' },
        expected: { errorName: 'TypeError' },
      },
    ];

    cases.forEach(({ label, error, expected }) => {
      it(`bounds ${label}`, () => {
        expect(safeErrorLogFields(error)).to.deep.equal(expected);
      });
    });
  });

  describe('persistTerminalWithoutCredentials', () => {
    it('saves credential-free terminal metadata and ended_at before returning the token source', async () => {
      const job = makeJob({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
        other: 'kept',
      });
      const save = sandbox.stub().callsFake(async () => {
        expect(job.getMetadata()).to.deep.equal({ other: 'kept' });
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
      });

      const tokenSource = await persistTerminalWithoutCredentials(job, save);

      expect(tokenSource).to.deep.equal({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      expect(save).to.have.been.calledOnce;
    });

    it('restores metadata and ended_at when terminal persistence fails', async () => {
      const job = makeJob({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      job.setEndedAt('2026-09-29T00:00:00.000Z');

      await expect(persistTerminalWithoutCredentials(
        job,
        sandbox.stub().rejects(new Error('database unavailable')),
      )).to.be.rejectedWith('database unavailable');

      expect(job.getMetadata()).to.deep.equal({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      expect(job.getEndedAt()).to.equal('2026-09-29T00:00:00.000Z');
    });

    it('restores credentials when the ended_at setter rejects a terminal value', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'ptok' }, promisePair: 'SEMRUSH' });
      const originalSetEndedAt = job.setEndedAt;
      job.setEndedAt = sandbox.stub();
      job.setEndedAt.onFirstCall().throws(new Error('invalid timestamp'));
      job.setEndedAt.onSecondCall().callsFake(originalSetEndedAt);
      const save = sandbox.stub().resolves();

      await expect(persistTerminalWithoutCredentials(job, save))
        .to.be.rejectedWith('invalid timestamp');

      expect(job.getMetadata()).to.deep.equal({
        promiseToken: { promise_token: 'ptok' }, promisePair: 'SEMRUSH',
      });
      expect(job.getEndedAt()).to.equal(undefined);
      expect(job.setEndedAt.secondCall.args[0]).to.equal(undefined);
      expect(save).to.not.have.been.called;
    });
  });
  describe('createAndEnqueueJob', () => {
    describe('workspace model snapshot', () => {
      let context;

      beforeEach(() => {
        context = {
          dataAccess: { AsyncJob: { create: sandbox.stub().resolves(makeJob()) } },
          sqs: { sendMessage: sandbox.stub().resolves() },
          env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
          log: { error: sandbox.stub(), warn: sandbox.stub() },
        };
        getPromiseTokenStub.resolves({ promise_token: 'ptok', expires_in: 14399 });
      });

      it('resolves a worker producer brand owner and snapshots its fresh org flag', async () => {
        isSerenityV2ActiveForOrgStub.resolves(true);
        const metadata = { brandId: 'brand-id', workspaceId: 'child-workspace' };

        await createAndEnqueueJob(context, { jobType: 'serenity-classify-prompts', metadata });

        expect(resolveQueuedProjectOrganizationStub)
          .to.have.been.calledOnceWithExactly(context, metadata);
        expect(isSerenityV2ActiveForOrgStub).to.have.been.calledOnceWithExactly(context, 'owner-org', context.log, { bypassCache: true });
        expect(context.dataAccess.AsyncJob.create.firstCall.args[0].metadata).to.include({
          brandId: 'brand-id',
          orgId: 'owner-org',
          serenityV2: true,
          workspaceId: 'child-workspace',
        });
        expect(isSerenityV2ActiveForOrgStub).to.have.been.calledBefore(getPromiseTokenStub);
        expect(metadata).to.not.have.property('serenityV2');
      });

      it('retains the root as provisioning context without treating it as a project target', async () => {
        await createAndEnqueueJob(context, {
          jobType: PROVISION_WORKSPACE_JOB_TYPE,
          metadata: {
            brandId: 'brand-id',
            organizationId: 'owner-org',
            parentWorkspaceId: 'root-workspace',
          },
        });

        expect(context.dataAccess.AsyncJob.create.firstCall.args[0].metadata).to.include({
          orgId: 'owner-org',
          serenityV2: false,
          parentWorkspaceId: 'root-workspace',
        });
        expect(resolveQueuedProjectOrganizationStub).to.not.have.been.called;
      });

      [
        ['missing owner', () => resolveQueuedProjectOrganizationStub.rejects(new Error('no owner'))],
        ['unreadable flag', () => isSerenityV2ActiveForOrgStub.rejects(new Error('flag unavailable'))],
        ['changed model', () => isSerenityV2ActiveForOrgStub.resolves(true)],
        ['request mismatch', () => { context.params = { spaceCatId: 'another-org' }; }],
      ].forEach(([name, configure]) => {
        it(`refuses ${name} before minting credentials or creating a job`, async () => {
          configure();
          const metadata = {
            brandId: 'brand-id',
            serenityV2: false,
            ...(name === 'request mismatch' ? { orgId: 'owner-org' } : {}),
          };

          const attempt = createAndEnqueueJob(context, {
            jobType: 'serenity-classify-prompts', metadata,
          });
          if (name === 'changed model' || name === 'request mismatch') {
            await expect(attempt).to.be.rejected.and.eventually.have.property('status', 409);
          } else {
            await expect(attempt).to.be.rejected;
          }

          expect(getPromiseTokenStub).to.not.have.been.called;
          expect(context.dataAccess.AsyncJob.create).to.not.have.been.called;
          expect(context.sqs.sendMessage).to.not.have.been.called;
        });
      });

      it('rejects a wrong promise pair before ownership or flag reads', async () => {
        await expect(createAndEnqueueJob(context, {
          jobType: 'serenity-classify-prompts',
          metadata: { brandId: 'brand-id' },
          promisePair: 'wrong-pair',
          requirePair: PROMISE_PAIR_SEMRUSH,
        })).to.be.rejectedWith('requires promise pair');

        expect(resolveQueuedProjectOrganizationStub).to.not.have.been.called;
        expect(isSerenityV2ActiveForOrgStub).to.not.have.been.called;
        expect(getPromiseTokenStub).to.not.have.been.called;
      });
    });

    it('creates the job with the promise token on metadata and sends only { jobId, type }', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok', expires_in: 14399 });
      const job = makeJob();
      const createStub = sandbox.stub().resolves(job);
      const sendMessageStub = sandbox.stub().resolves();
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sendMessageStub },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      const result = await createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        metadata: { foo: 'bar' },
      });

      expect(result).to.equal(job);
      expect(createStub).to.have.been.calledWith({
        status: 'IN_PROGRESS',
        metadata: {
          foo: 'bar',
          jobType: 'serenity-classify-prompts',
          promiseToken: { promise_token: 'ptok', expires_in: 14399 },
          promisePair: undefined,
        },
      });
      expect(sendMessageStub).to.have.been.calledWith('queue-url', {
        jobId: 'job-123',
        type: 'serenity-classify-prompts',
      });
    });

    it('refuses to enqueue with no queue URL, before any AsyncJob row exists', async () => {
      const createStub = sandbox.stub().resolves(makeJob());
      const sendMessageStub = sandbox.stub().resolves();
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sendMessageStub },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: '  ' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, { jobType: 'serenity-classify-prompts' }))
        .to.be.rejectedWith('No queue URL');
      expect(createStub).to.not.have.been.called;
      expect(sendMessageStub).to.not.have.been.called;
    });

    it('sends with a clamped per-message delay only when delaySeconds is an integer', async () => {
      const job = makeJob();
      const sendMessageStub = sandbox.stub().resolves();
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sendMessageStub },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };
      const base = { jobType: 'serenity-classify-prompts', promiseToken: { promise_token: 'p', expires_in: 1 } };

      await createAndEnqueueJob(context, { ...base, delaySeconds: 20 });
      await createAndEnqueueJob(context, { ...base, delaySeconds: 5000 });
      await createAndEnqueueJob(context, { ...base, delaySeconds: 2.5 });

      const msg = { jobId: 'job-123', type: 'serenity-classify-prompts' };
      expect(sendMessageStub.getCall(0).args).to.deep.equal(['queue-url', msg, undefined, { delaySeconds: 20 }]);
      expect(sendMessageStub.getCall(1).args).to.deep.equal(['queue-url', msg, undefined, { delaySeconds: 900 }]);
      expect(sendMessageStub.getCall(2).args).to.deep.equal(['queue-url', msg]);
    });

    it('uses an explicitly-supplied promiseToken instead of minting one, when provided', async () => {
      const job = makeJob();
      const createStub = sandbox.stub().resolves(job);
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sandbox.stub().resolves() },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        metadata: { mode: 'reclassify' },
        promiseToken: { promise_token: 'forwarded-ptok' },
      });

      expect(getPromiseTokenStub).to.not.have.been.called;
      // A pre-minted token must not re-derive the pair from the request header.
      expect(resolvePromisePairStub).to.not.have.been.called;
      expect(createStub).to.have.been.calledWith({
        status: 'IN_PROGRESS',
        metadata: {
          mode: 'reclassify',
          jobType: 'serenity-classify-prompts',
          promiseToken: { promise_token: 'forwarded-ptok' },
          promisePair: undefined,
        },
      });
    });

    it('mints with the audience pair from the request and persists it on metadata', async () => {
      resolvePromisePairStub.returns('SEMRUSH');
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob();
      const createStub = sandbox.stub().resolves(job);
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sandbox.stub().resolves() },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await createAndEnqueueJob(context, { jobType: 'serenity-classify-prompts' });

      expect(getPromiseTokenStub).to.have.been.calledWith(context, 'SEMRUSH');
      const created = createStub.firstCall.args[0];
      expect(created.metadata.promisePair).to.equal('SEMRUSH');
    });

    it('prefers an explicit promisePair over the request header (worker self-requeue)', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob();
      const createStub = sandbox.stub().resolves(job);
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sandbox.stub().resolves() },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        promisePair: 'SEMRUSH',
      });

      expect(resolvePromisePairStub).to.not.have.been.called;
      expect(getPromiseTokenStub).to.have.been.calledWith(context, 'SEMRUSH');
      expect(createStub.firstCall.args[0].metadata.promisePair).to.equal('SEMRUSH');
    });

    it('deletes a failed enqueue without revoking its reusable token or saving a deleted row', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob({ promiseToken: { promise_token: 'ptok' } });
      // A client-construction failure must not turn successful deletion into a
      // false remove failure with a fallback save on the deleted row.
      createFromStub.throws(new Error('client construction failed'));
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts', metadata: { mode: 'promptImport' },
      })).to.be.rejectedWith('sqs down');

      expect(job.remove).to.have.been.calledOnce;
      expect(job.save).to.not.have.been.called;
      expect(createFromStub).to.not.have.been.called;
      expect(invalidatePromiseTokenStub).to.not.have.been.called;
      expect(context.log.warn).to.not.have.been.called;
    });

    it('does not revoke a forwarded parent token after deleting a failed enqueue', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'forwarded-ptok' } });
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        metadata: { mode: 'reclassify' },
        promiseToken: { promise_token: 'forwarded-ptok' },
      })).to.be.rejectedWith('sqs down');

      expect(job.remove).to.have.been.calledOnce;
      expect(job.save).to.not.have.been.called;
      expect(createFromStub).to.not.have.been.called;
      expect(invalidatePromiseTokenStub).to.not.have.been.called;
    });

    it('uses ordinary rollback persistence for non-import classification', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob({ promiseToken: { promise_token: 'ptok' } });
      job.remove.rejects(new Error('remove failed'));
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts', metadata: { mode: 'reclassify' },
      })).to.be.rejectedWith('sqs down');

      expect(job.getStatus()).to.equal('FAILED');
      expect(job.save).to.have.been.calledOnce;
      expect(job.getMetadata().promiseToken.promise_token).to.equal('ptok');
      expect(job.getEndedAt()).to.equal(undefined);
      expect(invalidatePromiseTokenStub).to.not.have.been.called;
    });

    it('persists a credential-free terminal prompt import before invalidating after enqueue rollback', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      job.remove = sandbox.stub().rejects(new Error('remove failed'));
      job.save.callsFake(async () => {
        expect(job.getStatus()).to.equal('FAILED');
        expect(job.getError()).to.deep.equal({
          code: 'ENQUEUE_FAILED',
          message: 'Async job enqueue failed',
        });
        expect(job.getMetadata()).not.to.have.property('promiseToken');
        expect(job.getMetadata()).not.to.have.property('promisePair');
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
        expect(invalidatePromiseTokenStub).to.not.have.been.called;
      });
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        metadata: { mode: 'promptImport' },
        promisePair: 'SEMRUSH',
      })).to.be.rejectedWith('sqs down');

      expect(job.save).to.have.been.calledOnce;
      expect(invalidatePromiseTokenStub).to.have.been.calledOnceWith('ptok', false);
      expect(job.save.firstCall).to.have.been.calledBefore(invalidatePromiseTokenStub.firstCall);
    });

    it('keeps persisted terminal evidence when invalidation client construction fails', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      job.remove = sandbox.stub().rejects(Object.assign(new Error('sensitive remove detail'), {
        code: 'REMOVE_FAILED',
      }));
      createFromStub.throws(Object.assign(new Error('sensitive client detail'), {
        code: 'IMS_CLIENT_CONFIG',
      }));
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        metadata: { mode: 'promptImport' },
        promisePair: 'SEMRUSH',
      })).to.be.rejectedWith('sqs down');

      expect(job.save).to.have.been.calledOnce;
      expect(job.getMetadata()).not.to.have.property('promiseToken');
      expect(job.getMetadata()).not.to.have.property('promisePair');
      expect(context.log.warn).to.have.been.calledWith(
        '[serenity-job-runner] Failed to invalidate promise token',
        { jobId: 'job-123', errorName: 'Error', errorCode: 'IMS_CLIENT_CONFIG' },
      );
      expect(context.log.warn.args.flat().join(' ')).not.to.include('sensitive client detail');
      expect(context.log.warn.args.flat().join(' ')).not.to.include('token retained for recovery');
    });

    it('preserves the enqueue error when the invalidation warning logger throws', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      job.remove = sandbox.stub().rejects(new Error('remove failed'));
      createFromStub.throws(new Error('client construction failed'));
      const warn = sandbox.stub();
      warn.onSecondCall().throws(new Error('logger down'));
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        metadata: { mode: 'promptImport' },
        promisePair: 'SEMRUSH',
      })).to.be.rejectedWith('sqs down');

      expect(job.save).to.have.been.calledOnce;
      expect(job.getMetadata()).not.to.have.property('promiseToken');
      expect(job.getMetadata()).not.to.have.property('promisePair');
    });

    it('retains prompt-import credentials when enqueue rollback persistence fails', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      job.setEndedAt('2026-09-29T00:00:00.000Z');
      job.remove = sandbox.stub().rejects(new Error('remove failed'));
      job.save = sandbox.stub().rejects(Object.assign(
        new Error('save failed with sensitive database detail'),
        { code: 'PGRST500' },
      ));
      const warn = sandbox.stub();
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
        metadata: { mode: 'promptImport' },
        promisePair: 'SEMRUSH',
      })).to.be.rejectedWith('sqs down');

      expect(job.getMetadata()).to.deep.equal({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      expect(job.getEndedAt()).to.equal('2026-09-29T00:00:00.000Z');
      expect(invalidatePromiseTokenStub).to.not.have.been.called;
      expect(warn).to.have.been.calledWith(
        '[serenity-job-runner] Failed to persist enqueue rollback; token retained for recovery',
        { jobId: 'job-123', errorName: 'Error', errorCode: 'PGRST500' },
      );
      expect(warn.args.flat().join(' ')).not.to.include('sensitive database detail');
    });

    it('keeps a non-import token when both enqueue rollback operations fail', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok' });
      const job = makeJob({ promiseToken: { promise_token: 'ptok' } });
      job.remove = sandbox.stub().rejects(Object.assign(new Error('remove failed'), {
        code: 'REMOVE_FAILED',
      }));
      job.save = sandbox.stub().rejects(Object.assign(new Error('save failed'), {
        code: 'PGRST500',
      }));
      const context = {
        dataAccess: { AsyncJob: { create: sandbox.stub().resolves(job) } },
        sqs: { sendMessage: sandbox.stub().rejects(new Error('sqs down')) },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, { jobType: 'x' }))
        .to.be.rejectedWith('sqs down');

      expect(job.save).to.have.been.calledOnce;
      expect(job.getMetadata().promiseToken.promise_token).to.equal('ptok');
      expect(invalidatePromiseTokenStub).to.not.have.been.called;
      expect(context.log.warn).to.have.been.calledWith(
        '[serenity-job-runner] Failed to persist enqueue rollback; token retained for recovery',
        { jobId: 'job-123', errorName: 'Error', errorCode: 'PGRST500' },
      );
    });
  });

  describe('exchangeAndPersistPromiseToken', () => {
    it('exchanges the token and persists the rolled promise token before returning', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'old-ptok', token_type: 'bearer' } });
      exchangeTokenStub.resolves({
        access_token: 'access-abc',
        promise_token: 'new-ptok',
        promise_token_expires_in: 14399,
      });
      const context = { env: {} };

      const accessToken = await exchangeAndPersistPromiseToken(context, job);

      expect(accessToken).to.equal('access-abc');
      expect(exchangeTokenStub).to.have.been.calledWith('old-ptok', false);
      expect(job.getMetadata().promiseToken).to.deep.equal({
        promise_token: 'new-ptok',
        expires_in: 14399,
        token_type: 'bearer',
      });
      expect(job.save).to.have.been.called;
    });

    it('throws NeedsReauthError when IMS rejects the exchange with 401/403', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'dead-ptok' } });
      exchangeTokenStub.rejects(new Error('IMS exchangeToken request failed with status: 401'));
      const context = { env: {} };

      await expect(exchangeAndPersistPromiseToken(context, job))
        .to.be.rejectedWith(NeedsReauthError);
      expect(job.save).to.not.have.been.called;
    });

    it('rethrows non-reauth errors as-is', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'ptok' } });
      exchangeTokenStub.rejects(new Error('network error'));
      const context = { env: {} };

      await expect(exchangeAndPersistPromiseToken(context, job))
        .to.be.rejectedWith('network error');
    });

    it('exchanges on the pair stored in job metadata and keeps it on the record', async () => {
      const job = makeJob({
        promiseToken: { promise_token: 'old-ptok', token_type: 'bearer' },
        promisePair: 'SEMRUSH',
      });
      exchangeTokenStub.resolves({
        access_token: 'access-abc',
        promise_token: 'new-ptok',
        promise_token_expires_in: 14399,
      });

      await exchangeAndPersistPromiseToken({ env: {} }, job);

      const [, type, opts] = createFromStub.firstCall.args;
      expect(type).to.equal('consumer');
      expect(opts).to.deep.equal({ pair: 'SEMRUSH' });
      expect(job.getMetadata().promisePair).to.equal('SEMRUSH');
    });

    it('exchanges on the default pair when metadata carries no promisePair', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'old-ptok' } });
      exchangeTokenStub.resolves({
        access_token: 'access-abc',
        promise_token: 'new-ptok',
        promise_token_expires_in: 1,
      });

      await exchangeAndPersistPromiseToken({ env: {} }, job);

      expect(createFromStub.firstCall.args[2]).to.deep.equal({ pair: undefined });
    });
  });

  describe('invalidateJobPromiseToken', () => {
    it('invalidates the current promise token', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'ptok' } });
      const context = { env: {}, log: { warn: sandbox.stub() } };

      await invalidateJobPromiseToken(context, job);

      expect(invalidatePromiseTokenStub).to.have.been.calledWith('ptok', false);
      expect(job.getMetadata().promiseToken).to.be.undefined;
    });

    it('invalidates a snapshotted token after the job metadata was saved without it', async () => {
      const job = makeJob({ other: 'kept' });
      const context = { env: {}, log: { warn: sandbox.stub() } };
      const tokenSource = { promiseToken: { promise_token: 'ptok' }, promisePair: 'SEMRUSH' };

      await invalidateJobPromiseToken(context, job, tokenSource);

      expect(invalidatePromiseTokenStub).to.have.been.calledOnceWith('ptok', false);
      expect(createFromStub.firstCall.args[2]).to.deep.equal({ pair: 'SEMRUSH' });
      expect(job.getMetadata()).to.deep.equal({ other: 'kept' });
    });

    it('scrubs the promise token from metadata even when the invalidate call itself fails', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'ptok' }, other: 'kept' });
      invalidatePromiseTokenStub.rejects(new Error('ims down'));
      const context = { env: {}, log: { warn: sandbox.stub() } };

      await invalidateJobPromiseToken(context, job);

      expect(job.getMetadata().promiseToken).to.be.undefined;
      expect(job.getMetadata().other).to.equal('kept');
    });

    it('is a no-op when the job has no promise token', async () => {
      const job = makeJob({});
      const context = { env: {}, log: { warn: sandbox.stub() } };

      await invalidateJobPromiseToken(context, job);

      expect(invalidatePromiseTokenStub).to.not.have.been.called;
    });

    it('logs safe identity fields and swallows invalidation failures', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'ptok' } });
      invalidatePromiseTokenStub.rejects(Object.assign(new Error('sensitive IMS response'), {
        code: 'IMS_DOWN',
      }));
      const warnStub = sandbox.stub();
      const context = { env: {}, log: { warn: warnStub } };

      await expect(invalidateJobPromiseToken(context, job)).to.be.fulfilled;
      expect(warnStub).to.have.been.calledWith(
        '[serenity-job-runner] Failed to invalidate promise token',
        { jobId: 'job-123', errorName: 'Error', errorCode: 'IMS_DOWN' },
      );
      expect(warnStub.args.flat().join(' ')).not.to.include('sensitive IMS response');
    });

    it('invalidates on the pair stored in job metadata', async () => {
      const job = makeJob({ promiseToken: { promise_token: 'ptok' }, promisePair: 'SEMRUSH' });
      const context = { env: {}, log: { warn: sandbox.stub() } };

      await invalidateJobPromiseToken(context, job);

      const [, type, opts] = createFromStub.firstCall.args;
      expect(type).to.equal('consumer');
      expect(opts).to.deep.equal({ pair: 'SEMRUSH' });
    });
  });

  describe('assertTypedPromiseToken (Gap 2)', () => {
    it('accepts a typed { promise_token, ... } object', () => {
      expect(() => assertTypedPromiseToken({ promise_token: 'ptok', expires_in: 1 })).to.not.throw();
    });

    it('rejects a bare string, null, array, and empty token', () => {
      const bads = ['a-raw-string', null, undefined, {}, { promise_token: '' }, [{ promise_token: 'x' }]];
      bads.forEach((bad) => expect(() => assertTypedPromiseToken(bad)).to.throw());
    });

    it('the thrown error carries code INVALID_PROMISE_TOKEN', () => {
      try {
        assertTypedPromiseToken('bare');
        expect.fail('should have thrown');
      } catch (e) {
        expect(e.code).to.equal('INVALID_PROMISE_TOKEN');
      }
    });
  });

  describe('createAndEnqueueJob — Semrush-write pair fail-closed (Gap 1)', () => {
    it('exports the Semrush pair selector', () => {
      expect(PROMISE_PAIR_SEMRUSH).to.equal('SEMRUSH');
    });

    it('FAILS the enqueue (before minting a token) when requirePair cannot resolve', async () => {
      resolvePromisePairStub.returns(undefined); // header absent → default pair
      const createStub = sandbox.stub().resolves(makeJob());
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sandbox.stub().resolves() },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-generate-semrush-market',
        requirePair: PROMISE_PAIR_SEMRUSH,
      })).to.be.rejectedWith(/requires promise pair 'SEMRUSH'/);

      // Never minted a token, never created a job.
      expect(getPromiseTokenStub).to.not.have.been.called;
      expect(createStub).to.not.have.been.called;
    });

    it('enqueues when an explicit Semrush promisePair satisfies requirePair', async () => {
      getPromiseTokenStub.resolves({ promise_token: 'ptok', expires_in: 14399 });
      const job = makeJob();
      const createStub = sandbox.stub().resolves(job);
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sandbox.stub().resolves() },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await createAndEnqueueJob(context, {
        jobType: 'serenity-generate-semrush-market',
        promisePair: PROMISE_PAIR_SEMRUSH,
        requirePair: PROMISE_PAIR_SEMRUSH,
      });

      expect(getPromiseTokenStub).to.have.been.calledWith(context, 'SEMRUSH');
      const created = createStub.firstCall.args[0];
      expect(created.metadata.promisePair).to.equal('SEMRUSH');
    });

    it('rejects a non-typed minted token before persisting it', async () => {
      getPromiseTokenStub.resolves('a-bare-string-token');
      const createStub = sandbox.stub().resolves(makeJob());
      const context = {
        dataAccess: { AsyncJob: { create: createStub } },
        sqs: { sendMessage: sandbox.stub().resolves() },
        env: { SERENITY_JOB_RUNNER_QUEUE_URL: 'queue-url' },
        log: { error: sandbox.stub(), warn: sandbox.stub() },
      };

      await expect(createAndEnqueueJob(context, {
        jobType: 'serenity-classify-prompts',
      })).to.be.rejectedWith(/typed \{ promise_token/);
      expect(createStub).to.not.have.been.called;
    });
  });
});
