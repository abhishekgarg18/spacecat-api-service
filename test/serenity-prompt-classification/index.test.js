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
import { ProjectEngineApiError } from '@adobe-aem-sites/spacecat-shared-project-engine-client';
import { createSerenityTransport, SerenityTransportError } from '../../src/support/serenity/rest-transport.js';
import { ErrorWithStatusCode } from '../../src/support/utils.js';
import {
  classifyPromptsHandler as realClassifyPromptsHandler,
} from '../../src/support/serenity/handlers/classify-prompts-job.js';
import {
  ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS,
} from '../../src/support/serenity/handlers/alias-reconciliation-plan-job.js';
import {
  PROVISION_WORKSPACE_JOB_TYPE,
  REAUTH_REQUIRED_MESSAGE,
} from '../../src/support/serenity/handlers/provision-workspace-job.js';

use(chaiAsPromised);
use(sinonChai);

function makeJob(
  initialStatus = 'IN_PROGRESS',
  jobType = 'serenity-classify-prompts',
  mode = undefined,
) {
  let status = initialStatus;
  let error;
  let result;
  let endedAt;
  let metadata = {
    jobType,
    orgId: 'org',
    brandId: 'brand',
    workspaceId: 'workspace-1',
    serenityV2: false,
    promiseToken: { promise_token: 'ptok' },
    ...(mode ? { mode } : {}),
  };
  return {
    getId: () => 'job-123',
    getCreatedAt: () => new Date().toISOString(),
    getMetadata: () => metadata,
    setMetadata: (m) => { metadata = m; },
    setStatus: (s) => { status = s; },
    getStatus: () => status,
    setError: (e) => { error = e; },
    getError: () => error,
    setResult: (r) => { result = r; },
    getResult: () => result,
    setEndedAt: (time) => { endedAt = time; },
    getEndedAt: () => endedAt,
    save: sinon.stub().resolves(),
  };
}

describe('serenity-prompt-classification worker entry', () => {
  let sandbox;
  let exchangeAndPersistStub;
  let invalidateStub;
  let isRetryableJobError;
  let isPromptImportJob;
  let NeedsReauthError;
  let retryableJobError;
  let persistTerminalWithoutCredentials;
  let safeErrorLogFields;
  let run;

  let classifyPromptsHandlerStub;
  let bulkTagsHandlerStub;
  let semrushMarketGenerationHandlerStub;
  let aliasReconciliationPlanHandlerStub;
  let activateMarketsJobHandlerStub;
  let claimJobLeaseStub;
  let clearJobLeaseStub;
  let deleteStoredCsvStub;
  let archiveFailedPromptImportCsvStub;
  let claimPromptImportAlertStub;
  let promoteProvisioningFailedStub;
  let recordTerminalFailureStub;
  let reportCsvImportStub;
  let createTransportStub;

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    exchangeAndPersistStub = sandbox.stub();
    invalidateStub = sandbox.stub().resolves();
    classifyPromptsHandlerStub = sandbox.stub().resolves({ created: [] });
    bulkTagsHandlerStub = sandbox.stub().resolves({ outcome: 'SUCCEEDED' });
    semrushMarketGenerationHandlerStub = sandbox.stub()
      .resolves({ promptCount: 3, published: true });
    aliasReconciliationPlanHandlerStub = sandbox.stub();
    activateMarketsJobHandlerStub = sandbox.stub().resolves({ status: 200, body: {} });
    claimJobLeaseStub = sandbox.stub().resolves(true);
    clearJobLeaseStub = sandbox.stub();
    deleteStoredCsvStub = sandbox.stub().resolves();
    archiveFailedPromptImportCsvStub = sandbox.stub().callsFake(async (_context, params) => ({
      bucket: 'private-bucket',
      key: `serenity/failed-prompt-imports/${params.orgId}/${params.brandId}/${params.jobId}.csv`,
    }));
    claimPromptImportAlertStub = sandbox.stub().resolves(true);
    promoteProvisioningFailedStub = sandbox.stub().resolves({ id: 'brand-1' });
    recordTerminalFailureStub = sandbox.stub();
    reportCsvImportStub = sandbox.stub().resolves('posted');
    createTransportStub = sandbox.stub().callsFake(createSerenityTransport);

    ({
      NeedsReauthError,
      isPromptImportJob,
      isRetryableJobError,
      retryableJobError,
      persistTerminalWithoutCredentials,
      safeErrorLogFields,
    } = await import('../../src/support/serenity/async-job-runner.js'));

    ({ run } = await esmock('../../src/serenity-prompt-classification/index.js', {
      '../../src/support/serenity/rest-transport.js': {
        createSerenityTransport: createTransportStub,
      },
      '../../src/support/serenity/async-job-runner.js': {
        exchangeAndPersistPromiseToken: exchangeAndPersistStub,
        isPromptImportJob,
        invalidateJobPromiseToken: invalidateStub,
        isRetryableJobError,
        NeedsReauthError,
        persistTerminalWithoutCredentials,
        safeErrorLogFields,
      },
      '../../src/support/serenity/job-lease.js': {
        claimJobLease: claimJobLeaseStub,
        clearJobLease: clearJobLeaseStub,
        newLeaseToken: () => 'lease-token-abc',
      },
      '../../src/support/serenity/prompt-import.js': {
        archiveFailedPromptImportCsv: archiveFailedPromptImportCsvStub,
        deleteStoredCsv: deleteStoredCsvStub,
      },
      '../../src/support/serenity/csv-import-alerts.js': {
        claimPromptImportAlert: claimPromptImportAlertStub,
        reportCsvImport: reportCsvImportStub,
      },
      '../../src/support/serenity/handlers/classify-prompts-job.js': {
        classifyPromptsHandler: classifyPromptsHandlerStub,
        CLASSIFY_PROMPTS_JOB_TYPE: 'serenity-classify-prompts',
      },
      '../../src/support/serenity/handlers/bulk-tags-job.js': {
        bulkTagsHandler: bulkTagsHandlerStub,
        BULK_TAGS_JOB_TYPE: 'serenity-bulk-tags',
      },
      '../../src/support/serenity/handlers/alias-reconciliation-plan-job.js': {
        aliasReconciliationPlanHandler: aliasReconciliationPlanHandlerStub,
      },
      '../../src/support/serenity/handlers/semrush-market-generation-job.js': {
        semrushMarketGenerationHandler: semrushMarketGenerationHandlerStub,
        SEMRUSH_MARKET_GENERATION_JOB_TYPE: 'serenity-generate-semrush-market',
      },
      '../../src/support/serenity/handlers/activate-markets-job.js': {
        activateMarketsJobHandler: activateMarketsJobHandlerStub,
        ACTIVATE_MARKETS_JOB_TYPE: 'serenity-activate-markets',
      },
      '../../src/support/brands-storage.js': {
        promoteProvisioningFailed: promoteProvisioningFailedStub,
      },
      '../../src/support/serenity/provisioning-metrics.js': {
        recordProvisioningTerminalFailure: recordTerminalFailureStub,
      },
    }));
  });

  afterEach(() => sandbox.restore());

  function makeContext(job) {
    const query = {
      select: () => query,
      eq: () => query,
      is: () => query,
      maybeSingle: async () => ({ data: { organization_id: 'org' }, error: null }),
      then: (resolve) => resolve({ data: [], error: null }),
    };
    return {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(),
      },
      dataAccess: {
        AsyncJob: { findById: sandbox.stub().resolves(job) },
        Organization: {
          findById: sandbox.stub().resolves({ getSemrushWorkspaceId: () => 'root' }),
        },
        Brand: {
          findById: sandbox.stub().resolves({ getSemrushSubWorkspaceId: () => 'workspace-1' }),
        },
        services: { postgrestClient: { from: () => query } },
      },
    };
  }

  it('fails a root-targeted project job before dispatch and still cleans up its token', async () => {
    const job = makeJob();
    job.setMetadata({ ...job.getMetadata(), workspaceId: 'root' });
    exchangeAndPersistStub.resolves('access-token');
    const context = makeContext(job);
    context.dataAccess.Brand.findById.resolves({ getSemrushSubWorkspaceId: () => 'root' });
    await run({ jobId: job.getId(), type: 'serenity-classify-prompts' }, context);
    expect(classifyPromptsHandlerStub).not.to.have.been.called;
    expect(job.getStatus()).to.equal('FAILED');
    expect(invalidateStub).to.have.been.calledOnce;
  });

  it('retains the token and releases the lease when queued ownership storage is unavailable', async () => {
    const job = makeJob('IN_PROGRESS', 'serenity-generate-semrush-market');
    const context = makeContext(job);
    context.dataAccess.services.postgrestClient.from('brands').maybeSingle = sandbox.stub()
      .resolves({ error: { message: 'temporarily unavailable' } });
    exchangeAndPersistStub.resolves('access-token');
    await expect(run({ jobId: job.getId(), type: 'serenity-generate-semrush-market' }, context))
      .to.be.rejectedWith('temporarily unavailable')
      .and.eventually.have.property('code', 'RETRY_JOB');
    expect(job.getStatus()).to.equal('IN_PROGRESS');
    expect(semrushMarketGenerationHandlerStub).not.to.have.been.called;
    expect(invalidateStub).not.to.have.been.called;
    expect(clearJobLeaseStub).to.have.been.calledOnce;
  });

  it('retries an import ownership lookup within its deadline before executing project work', async () => {
    const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
    job.setMetadata({
      ...job.getMetadata(),
      input: { kind: 'csv' },
      deadlineAt: new Date(Date.now() + 120_000).toISOString(),
    });
    const context = makeContext(job);
    const ownerRead = sandbox.stub()
      .onFirstCall().resolves({ error: { message: 'temporarily unavailable' } })
      .onSecondCall()
      .resolves({ data: { organization_id: 'org' }, error: null });
    context.dataAccess.services.postgrestClient.from('brands').maybeSingle = ownerRead;
    exchangeAndPersistStub.resolves('access-token');
    await run({ jobId: job.getId(), type: 'serenity-classify-prompts' }, context);
    expect(ownerRead).to.have.been.calledTwice;
    expect(classifyPromptsHandlerStub).to.have.been.calledOnce;
    expect(job.getStatus()).to.equal('COMPLETED');
    expect(exchangeAndPersistStub).to.have.been.calledOnce;
    expect(invalidateStub).to.have.been.calledOnce;
  });

  [true, false].forEach((callerTokenAvailable) => {
    it(`keeps v2 bulk-tags retryable without proof: token=${callerTokenAvailable}`, async () => {
      const root = '11111111-1111-4111-8111-111111111111';
      const workspaceId = '22222222-2222-4222-8222-222222222222';
      const job = makeJob('IN_PROGRESS', 'serenity-bulk-tags');
      job.setMetadata({ ...job.getMetadata(), workspaceId, serenityV2: true });
      const context = makeContext(job);
      context.dataAccess.Organization.findById.resolves({ getSemrushWorkspaceId: () => root });
      context.dataAccess.services.postgrestClient.from = (table) => {
        const query = {
          select: () => query,
          eq: () => query,
          is: () => query,
          maybeSingle: async () => ({ data: { organization_id: 'org' }, error: null }),
          then: (resolve) => resolve({
            data: table === 'feature_flags'
              ? [{ flag_value: true }]
              : [{ semrush_workspace_id: workspaceId }],
            error: null,
          }),
        };
        return query;
      };
      createTransportStub.returns({
        listWorkspaceFamily: sandbox.stub().resolves([
          { id: root, parent_id: null }, { id: workspaceId, title: 'Child', parent_id: root },
        ]),
        getWorkspaceRole: sandbox.stub().rejects(new SerenityTransportError(503, 'unavailable')),
      });
      exchangeAndPersistStub.resolves(callerTokenAvailable ? 'access-token' : undefined);
      await expect(run({ jobId: job.getId(), type: 'serenity-bulk-tags' }, context))
        .to.be.rejectedWith('temporarily unavailable')
        .and.eventually.have.property('code', 'RETRY_JOB');
      expect(job.getStatus()).to.equal('IN_PROGRESS');
      if (callerTokenAvailable) {
        expect(createTransportStub.returnValues[0].getWorkspaceRole)
          .to.have.been.calledOnceWithExactly(workspaceId);
      } else {
        expect(createTransportStub).not.to.have.been.called;
      }
      expect(bulkTagsHandlerStub).not.to.have.been.called;
      expect(invalidateStub).not.to.have.been.called;
    });
  });

  describe('CSV publication recovery artifacts', () => {
    const sourceKey = 'serenity/prompt-imports/org/job.csv';
    const archiveKey = 'serenity/failed-prompt-imports/org/brand/job-123.csv';

    function publicationJob(status = 'IN_PROGRESS', publishStatus = 'running') {
      const job = makeJob(status, 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        input: { kind: 'csv', s3Key: sourceKey },
      });
      job.setResult({
        outcome: 'PARTIAL_FAILURE',
        created: [{ text: 'saved prompt' }],
        updated: [],
        skipped: [],
        failed: [],
        published: false,
        publishResults: [{ projectId: 'project-1', published: false, publishStatus }],
      });
      return job;
    }

    ['failed', 'timed_out', 'running', null].forEach((publishStatus) => {
      it(`archives saved CSV rows before cleanup when publication is ${publishStatus}`, async () => {
        const job = publicationJob('IN_PROGRESS', publishStatus);
        const result = job.getResult();
        const context = makeContext(job);
        exchangeAndPersistStub.resolves('access-token');
        classifyPromptsHandlerStub.resolves(result);
        job.save.callsFake(async () => {
          expect(job.getMetadata().failureArtifact).to.include({
            status: 'preserved', bucket: 'private-bucket', key: archiveKey,
          });
        });

        await run({ jobId: job.getId() }, context);

        expect(archiveFailedPromptImportCsvStub).to.have.been.calledOnceWithExactly(context, {
          sourceKey, orgId: 'org', brandId: 'brand', jobId: job.getId(),
        });
        expect(archiveFailedPromptImportCsvStub).to.have.been.calledBefore(job.save);
        expect(job.save).to.have.been.calledBefore(deleteStoredCsvStub);
        expect(deleteStoredCsvStub).to.have.been.calledOnceWithExactly(context, sourceKey);
        expect(job.getStatus()).to.equal('COMPLETED');
        expect(job.getResult()).to.equal(result);
        expect(result).not.to.have.property('failureArtifact');
        expect(classifyPromptsHandlerStub).to.have.been.calledOnce;
        expect(claimPromptImportAlertStub).not.to.have.been.called;
        expect(reportCsvImportStub).not.to.have.been.called;
        const pendingLog = context.log.info.getCalls()
          .find((call) => call.args[0] === 'SERENITY_CSV_IMPORT');
        expect(pendingLog.args[1]).to.include({ kind: 'pending', outcome: 'publishUnconfirmed' });
      });
    });

    it('retains the source when publication is unconfirmed and archiving fails', async () => {
      const job = publicationJob();
      const result = job.getResult();
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves(result);
      archiveFailedPromptImportCsvStub.rejects(Object.assign(new Error('archive unavailable'), {
        code: 'S3_UNAVAILABLE',
      }));

      await run({ jobId: job.getId() }, context);

      expect(archiveFailedPromptImportCsvStub).to.have.been.calledTwice;
      expect(job.save).to.have.been.calledOnce;
      expect(job.getMetadata().failureArtifact).to.include({
        status: 'archive_failed', stagingKey: sourceKey, errorCode: 'S3_UNAVAILABLE',
      });
      expect(deleteStoredCsvStub).not.to.have.been.called;
      expect(job.getStatus()).to.equal('COMPLETED');
      expect(job.getResult()).to.equal(result);
      expect(reportCsvImportStub).not.to.have.been.called;
    });

    it('retains the source when the unconfirmed publication result cannot be saved', async () => {
      const job = publicationJob();
      const context = makeContext(job);
      context.getRemainingTimeInMillis = () => 0;
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves(job.getResult());
      job.save.rejects(new Error('terminal save unavailable'));

      await expect(run({ jobId: job.getId() }, context))
        .to.be.rejectedWith('terminal save unavailable');

      expect(archiveFailedPromptImportCsvStub).to.have.been.calledOnce;
      expect(job.save).to.have.been.calledOnce;
      expect(deleteStoredCsvStub).not.to.have.been.called;
      expect(invalidateStub).not.to.have.been.called;
    });

    it('retains an older unconfirmed upload without an archive on duplicate delivery', async () => {
      const job = publicationJob('COMPLETED');

      await run({ jobId: job.getId() }, makeContext(job));

      expect(deleteStoredCsvStub).not.to.have.been.called;
      expect(archiveFailedPromptImportCsvStub).not.to.have.been.called;
      expect(exchangeAndPersistStub).not.to.have.been.called;
      expect(classifyPromptsHandlerStub).not.to.have.been.called;
    });

    [false, true].forEach((saveFails) => {
      it(`recovers an unconfirmed upload archive on redelivery; metadata save fails: ${saveFails}`, async () => {
        const job = publicationJob('COMPLETED');
        const result = job.getResult();
        job.setMetadata({
          ...job.getMetadata(),
          failureArtifact: { status: 'archive_failed', stagingKey: sourceKey },
        });
        if (saveFails) {
          job.save.rejects(new Error('archive metadata unavailable'));
        }
        const context = makeContext(job);

        await run({ jobId: job.getId() }, context);

        expect(archiveFailedPromptImportCsvStub).to.have.been.calledOnce;
        expect(job.save).to.have.been.calledOnce;
        expect(job.getMetadata().failureArtifact).to.include({
          status: 'preserved', key: archiveKey,
        });
        if (saveFails) {
          expect(deleteStoredCsvStub).not.to.have.been.called;
        } else {
          expect(deleteStoredCsvStub).to.have.been.calledOnceWithExactly(context, sourceKey);
          expect(job.save).to.have.been.calledBefore(deleteStoredCsvStub);
        }
        expect(job.getStatus()).to.equal('COMPLETED');
        expect(job.getResult()).to.equal(result);
        expect(exchangeAndPersistStub).not.to.have.been.called;
        expect(classifyPromptsHandlerStub).not.to.have.been.called;
      });
    });

    it('reuses a preserved publication archive without repeating processing on redelivery', async () => {
      const job = publicationJob('COMPLETED');
      job.setMetadata({
        ...job.getMetadata(),
        failureArtifact: { status: 'preserved', bucket: 'private-bucket', key: archiveKey },
      });
      const context = makeContext(job);

      await run({ jobId: job.getId() }, context);

      expect(deleteStoredCsvStub).to.have.been.calledOnceWithExactly(context, sourceKey);
      expect(archiveFailedPromptImportCsvStub).not.to.have.been.called;
      expect(job.save).not.to.have.been.called;
      expect(exchangeAndPersistStub).not.to.have.been.called;
      expect(classifyPromptsHandlerStub).not.to.have.been.called;
    });

    it('cleans up a confirmed successful CSV import without creating an archive', async () => {
      const job = publicationJob();
      const context = makeContext(job);
      const result = {
        ...job.getResult(),
        outcome: 'SUCCEEDED',
        published: true,
        publishResults: [{ projectId: 'project-1', published: true, publishStatus: 'done' }],
      };
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves(result);

      await run({ jobId: job.getId() }, context);

      expect(deleteStoredCsvStub).to.have.been.calledOnceWithExactly(context, sourceKey);
      expect(job.save).to.have.been.calledBefore(deleteStoredCsvStub);
      expect(archiveFailedPromptImportCsvStub).not.to.have.been.called;
      expect(job.getMetadata()).not.to.have.property('failureArtifact');
      expect(job.getStatus()).to.equal('COMPLETED');
      expect(job.getResult()).to.equal(result);
    });
  });

  it('leases planning work, preserves blocked progress, fails explicitly and cleans up the token', async () => {
    const job = makeJob('IN_PROGRESS', 'serenity-alias-reconciliation-plan');
    exchangeAndPersistStub.resolves({ access_token: 'ims' });
    const error = Object.assign(new Error('Draft safety contract required'), {
      code: 'RECONCILIATION_BLOCKED',
    });
    aliasReconciliationPlanHandlerStub.callsFake(async () => {
      job.setResult({ stage: 'BLOCKED', blockedBy: 'LLMO-8273', published: false });
      throw error;
    });
    const ctx = makeContext(job);
    await run({ jobId: job.getId(), type: 'serenity-alias-reconciliation-plan' }, ctx);
    expect(job.getStatus()).to.equal('FAILED');
    sinon.assert.notCalled(ctx.log.error);
    expect(job.getError().code).to.equal('RECONCILIATION_BLOCKED');
    expect(job.getResult()).to.deep.equal({
      stage: 'BLOCKED', blockedBy: 'LLMO-8273', published: false,
    });
    sinon.assert.callOrder(
      claimJobLeaseStub,
      exchangeAndPersistStub,
      aliasReconciliationPlanHandlerStub,
      invalidateStub,
    );
    await run({ jobId: job.getId(), type: 'serenity-alias-reconciliation-plan' }, ctx);
    sinon.assert.calledOnce(aliasReconciliationPlanHandlerStub);
  });

  it('does not exchange or run a duplicate planning delivery without its lease', async () => {
    claimJobLeaseStub.resolves(false);
    const job = makeJob('IN_PROGRESS', 'serenity-alias-reconciliation-plan');
    await run({ jobId: job.getId(), type: 'serenity-alias-reconciliation-plan' }, makeContext(job));
    sinon.assert.notCalled(exchangeAndPersistStub);
    sinon.assert.notCalled(aliasReconciliationPlanHandlerStub);
  });

  [
    { deadlineAt: new Date(0).toISOString(), code: 'RECONCILIATION_DEADLINE_EXCEEDED' },
    { deadlineAt: null, code: 'RECONCILIATION_INVALID_SCOPE' },
    { createdAt: 'invalid', code: 'RECONCILIATION_INVALID_SCOPE' },
  ].forEach(({ deadlineAt, createdAt, code }) => {
    it(`settles late or corrupt planning delivery before token exchange (${code}, ${createdAt ?? deadlineAt})`, async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-alias-reconciliation-plan');
      if (createdAt) {
        job.getCreatedAt = () => createdAt;
      } else {
        job.setMetadata({ ...job.getMetadata(), deadlineAt });
      }
      job.setResult({ stage: 'PLANNING', published: false });
      const context = makeContext(job);
      await run({ jobId: job.getId(), type: 'serenity-alias-reconciliation-plan' }, context);
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError()).to.include({ code, retryable: false });
      expect(job.getResult()).to.include({ stage: 'FAILED', published: false });
      expect(job.getMetadata()).not.to.have.property('promiseToken');
      expect(job.getEndedAt()).to.be.a('string');
      sinon.assert.notCalled(exchangeAndPersistStub);
      sinon.assert.notCalled(aliasReconciliationPlanHandlerStub);
      sinon.assert.calledOnce(clearJobLeaseStub);
      sinon.assert.callOrder(claimJobLeaseStub, job.save, invalidateStub);
      expect(invalidateStub.firstCall.args[2]).to.deep.include({
        promiseToken: { promise_token: 'ptok' },
      });
    });
  });

  [-1, 0].forEach((offset) => {
    it(`honors the alias start-reserve boundary at offset ${offset}ms`, async () => {
      const deadline = Date.parse('2026-10-19T12:00:00.000Z');
      sandbox.useFakeTimers({
        now: deadline - ALIAS_RECONCILIATION_PLAN_SHUTDOWN_RESERVE_MS + offset,
        toFake: ['Date'],
      });
      const job = makeJob('IN_PROGRESS', 'serenity-alias-reconciliation-plan');
      job.setMetadata({ ...job.getMetadata(), deadlineAt: new Date(deadline).toISOString() });
      exchangeAndPersistStub.resolves('access-token');
      aliasReconciliationPlanHandlerStub.resolves({ stage: 'BLOCKED', published: false });

      await run({ jobId: job.getId() }, makeContext(job));

      sinon.assert.calledOnce(claimJobLeaseStub);
      if (offset < 0) {
        sinon.assert.callOrder(
          claimJobLeaseStub,
          exchangeAndPersistStub,
          aliasReconciliationPlanHandlerStub,
        );
        expect(job.getStatus()).to.equal('COMPLETED');
      } else {
        expect(job.getStatus()).to.equal('FAILED');
        expect(job.getError().code).to.equal('RECONCILIATION_DEADLINE_EXCEEDED');
        sinon.assert.notCalled(exchangeAndPersistStub);
        sinon.assert.notCalled(aliasReconciliationPlanHandlerStub);
        sinon.assert.callOrder(claimJobLeaseStub, job.save, invalidateStub);
      }
    });
  });

  it('retains the token when a late alias delivery cannot persist failure', async () => {
    const job = makeJob('IN_PROGRESS', 'serenity-alias-reconciliation-plan');
    job.setMetadata({ ...job.getMetadata(), deadlineAt: new Date(0).toISOString() });
    job.save.rejects(new Error('terminal save unavailable'));
    await expect(run({ jobId: job.getId() }, makeContext(job)))
      .to.be.rejectedWith('terminal save unavailable');
    sinon.assert.notCalled(exchangeAndPersistStub);
    sinon.assert.notCalled(aliasReconciliationPlanHandlerStub);
    sinon.assert.notCalled(invalidateStub);
    expect(job.getMetadata().promiseToken).to.deep.equal({ promise_token: 'ptok' });
    expect(job.getEndedAt()).to.equal(undefined);
  });

  it('does not settle an expired alias plan without winning its lease', async () => {
    const job = makeJob('IN_PROGRESS', 'serenity-alias-reconciliation-plan');
    job.setMetadata({ ...job.getMetadata(), deadlineAt: new Date(0).toISOString() });
    claimJobLeaseStub.resolves(false);
    await run({ jobId: job.getId() }, makeContext(job));
    expect(job.getStatus()).to.equal('IN_PROGRESS');
    sinon.assert.notCalled(job.save);
    sinon.assert.notCalled(invalidateStub);
    sinon.assert.notCalled(exchangeAndPersistStub);
  });

  it('drops the message when the job cannot be found', async () => {
    const context = makeContext(null);

    await run({ jobId: 'missing' }, context);

    expect(exchangeAndPersistStub).to.not.have.been.called;
  });

  it('marks the job FAILED with NEEDS_REAUTH and does not dispatch when the exchange needs reauth', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(job.getStatus()).to.equal('FAILED');
    expect(job.getError().code).to.equal('NEEDS_REAUTH');
    expect(invalidateStub).to.not.have.been.called;
    expect(job.save).to.have.been.called;
  });

  // LLMO-8443: a promise token IMS rejects fails inside the RUNNER's own exchange, before the
  // handler is dispatched, so `provisionWorkspaceHandler`'s own failure bookkeeping never runs.
  // Without the recorder below the brand row stayed `pending` with a NULL error and nothing ever
  // revisited it (there is no scheduled sweep), which is how a paying customer's brand was
  // stranded for hours with no in-product recovery.
  describe('NEEDS_REAUTH on a provisioning job', () => {
    function makeProvisioningJob() {
      const job = makeJob('IN_PROGRESS', PROVISION_WORKSPACE_JOB_TYPE);
      job.setMetadata({
        ...job.getMetadata(),
        brandId: 'brand-1',
        organizationId: 'org-1',
        attemptId: 'attempt-1',
      });
      return job;
    }

    function makeProvisioningContext(job) {
      const ctx = makeContext(job);
      ctx.dataAccess.services = { postgrestClient: { from: () => {} } };
      return ctx;
    }

    it('records the failure on the brand row with the retry-oriented message', async () => {
      const job = makeProvisioningJob();
      const ctx = makeProvisioningContext(job);
      exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));

      await run({ jobId: job.getId(), type: PROVISION_WORKSPACE_JOB_TYPE }, ctx);

      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError().code).to.equal('NEEDS_REAUTH');
      expect(promoteProvisioningFailedStub).to.have.been.calledOnce;
      // The attempt id is what scopes the underlying compare-and-set, so a newer attempt that
      // already superseded this one cannot be clobbered (that CAS itself is covered in
      // test/support/brands-storage-provisioning.test.js).
      expect(promoteProvisioningFailedStub.firstCall.args[0]).to.include({
        brandId: 'brand-1',
        organizationId: 'org-1',
        attemptId: 'attempt-1',
        error: REAUTH_REQUIRED_MESSAGE,
      });
      // Pin where the client comes from: reading it from the wrong place would silently
      // reintroduce the stranded-brand bug with every other assertion still green.
      expect(promoteProvisioningFailedStub.firstCall.args[0].postgrestClient)
        .to.equal(ctx.dataAccess.services.postgrestClient);
      expect(recordTerminalFailureStub).to.have.been.calledWith('pre-dispatch-reauth');
    });

    // An earlier hop that detached the canonical pointer requeues with this flag. The handler's
    // own failure paths demote in that case; skipping it here would leave an `active` brand with
    // a NULL sub-workspace, which elmo's brand-presence view filters out entirely.
    it('demotes an unbound brand when an earlier hop abandoned the pointer', async () => {
      const job = makeProvisioningJob();
      job.setMetadata({ ...job.getMetadata(), abandonedCanonicalPointer: true });
      const ctx = makeProvisioningContext(job);
      exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));

      await run({ jobId: job.getId(), type: PROVISION_WORKSPACE_JOB_TYPE }, ctx);

      expect(promoteProvisioningFailedStub.firstCall.args[0].demoteIfUnbound).to.equal(true);
    });

    it('does not demote when no hop abandoned a pointer', async () => {
      const job = makeProvisioningJob();
      const ctx = makeProvisioningContext(job);
      exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));

      await run({ jobId: job.getId(), type: PROVISION_WORKSPACE_JOB_TYPE }, ctx);

      expect(promoteProvisioningFailedStub.firstCall.args[0].demoteIfUnbound).to.equal(false);
    });

    it('logs and emits nothing when the attempt was already superseded', async () => {
      // The CAS matched no pending row: a newer attempt won, or the brand was deleted mid-flight.
      // Correct behaviour, but it must be distinguishable from a successful record.
      const job = makeProvisioningJob();
      const ctx = makeProvisioningContext(job);
      exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));
      promoteProvisioningFailedStub.resolves(null);

      await run({ jobId: job.getId(), type: PROVISION_WORKSPACE_JOB_TYPE }, ctx);

      expect(job.getError().code).to.equal('NEEDS_REAUTH');
      expect(ctx.log.info).to.have.been.called;
      expect(recordTerminalFailureStub).to.not.have.been.called;
    });

    it('leaves the brand row alone for a non-provisioning job type', async () => {
      // Full provisioning metadata ON PURPOSE: with ids missing, this test would pass via the
      // identifier guard and would not fail if the job-type check were deleted.
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts');
      job.setMetadata({
        ...job.getMetadata(), brandId: 'brand-1', organizationId: 'org-1', attemptId: 'attempt-1',
      });
      const ctx = makeProvisioningContext(job);
      exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));

      await run({ jobId: job.getId(), type: 'serenity-classify-prompts' }, ctx);

      expect(job.getError().code).to.equal('NEEDS_REAUTH');
      expect(promoteProvisioningFailedStub).to.not.have.been.called;
    });

    // Metadata predating the attempt columns: there is nothing to scope the CAS to, and guessing
    // would risk clobbering an unrelated attempt. Each id is dropped on its own so the test fails
    // if any one of them stops being required.
    ['brandId', 'organizationId', 'attemptId'].forEach((missing) => {
      it(`skips the write when ${missing} is absent`, async () => {
        const job = makeProvisioningJob();
        const metadata = { ...job.getMetadata() };
        delete metadata[missing];
        job.setMetadata(metadata);
        const ctx = makeProvisioningContext(job);
        exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));

        await run({ jobId: job.getId(), type: PROVISION_WORKSPACE_JOB_TYPE }, ctx);

        expect(job.getError().code).to.equal('NEEDS_REAUTH');
        expect(promoteProvisioningFailedStub).to.not.have.been.called;
        expect(ctx.log.warn).to.have.been.called;
      });
    });

    it('still reaches terminal state when the brand-row write throws', async () => {
      // Best-effort: a secondary failure here must never mask the terminal job state the caller
      // is about to persist, nor turn a handled reauth into an unhandled rejection.
      const job = makeProvisioningJob();
      const ctx = makeProvisioningContext(job);
      exchangeAndPersistStub.rejects(new NeedsReauthError('dead token'));
      promoteProvisioningFailedStub.rejects(new Error('postgrest down'));

      await run({ jobId: job.getId(), type: PROVISION_WORKSPACE_JOB_TYPE }, ctx);

      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError().code).to.equal('NEEDS_REAUTH');
      expect(job.save).to.have.been.called;
      expect(ctx.log.error).to.have.been.called;
    });
  });

  it('rethrows non-reauth exchange errors', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.rejects(new Error('network blip'));

    await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
      .to.be.rejectedWith('network blip');
  });

  it('marks the job FAILED with UNKNOWN_JOB_TYPE and invalidates the token for an unregistered type', async () => {
    // The STORED jobType (not the message type) drives dispatch.
    const job = makeJob('IN_PROGRESS', 'not-a-real-type');
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');

    await run({ jobId: 'job-123', type: 'not-a-real-type' }, context);

    expect(job.getStatus()).to.equal('FAILED');
    expect(job.getError().code).to.equal('UNKNOWN_JOB_TYPE');
    expect(invalidateStub).to.have.been.called;
    expect(job.save).to.have.been.called;
  });

  it('dispatches on the STORED jobType and drops a message whose type contradicts it', async () => {
    // Stored jobType is classify; a spoofed/poisoned message claims bulk-tags.
    const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts');
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');

    await run({ jobId: 'job-123', type: 'serenity-bulk-tags' }, context);

    // The mismatched message is dropped; neither handler runs, the job is untouched.
    expect(classifyPromptsHandlerStub).to.not.have.been.called;
    expect(bulkTagsHandlerStub).to.not.have.been.called;
    expect(exchangeAndPersistStub).to.not.have.been.called;
    expect(job.getStatus()).to.equal('IN_PROGRESS');
  });

  it('dispatches serenity-classify-prompts to classifyPromptsHandler (serenity-docs#33)', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(classifyPromptsHandlerStub).to.have.been.calledOnceWith(context, job, 'access-token');
    expect(job.getStatus()).to.equal('COMPLETED');
    expect(job.getResult()).to.deep.equal({ created: [] });
    expect(invalidateStub).to.have.been.called;
  });

  it('does not invalidate the promise token when the handler self-requeued (token ownership transferred)', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.resolves({ created: [], requeuedJobId: 'job-followup' });

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(job.getStatus()).to.equal('COMPLETED');
    expect(invalidateStub).to.not.have.been.called;
    expect(job.save).to.have.been.called;
  });

  it('keeps the promise token alive when the handler chained a follow-up job', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.resolves({ provisioningStatus: 'ready', chainedJobId: 'job-chained' });

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(job.getStatus()).to.equal('COMPLETED');
    expect(invalidateStub).to.not.have.been.called;
  });

  it('honours tokenHandedOff and strips it from the stored result', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.resolves({ provisioningStatus: 'ready', tokenHandedOff: true });

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(invalidateStub).to.not.have.been.called;
    expect(job.getResult()).to.deep.equal({ provisioningStatus: 'ready' });
  });

  it('ends FAILED, keeps the token and strips the signal when a handed-off job reports terminalFailure', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.resolves({
      status: 500,
      tokenHandedOff: true,
      terminalFailure: { code: 'serenityMarketJobFailed', message: 'boom' },
    });

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(invalidateStub).to.not.have.been.called;
    expect(job.getStatus()).to.equal('FAILED');
    expect(job.getError()).to.include({ code: 'serenityMarketJobFailed', retryable: false });
    expect(job.getResult()).to.deep.equal({ status: 500 });
  });

  it('leaves a bulk job IN_PROGRESS and rethrows when the handler requests SQS retry', async () => {
    const job = makeJob('IN_PROGRESS', 'serenity-bulk-tags');
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    bulkTagsHandlerStub.rejects(retryableJobError('retry publish'));

    await expect(run({ jobId: 'job-123', type: 'serenity-bulk-tags' }, context))
      .to.be.rejectedWith('retry publish');

    expect(bulkTagsHandlerStub).to.have.been.calledOnceWith(context, job, 'access-token');
    expect(job.getStatus()).to.equal('IN_PROGRESS');
    expect(job.getResult()).to.equal(undefined);
    expect(invalidateStub).not.to.have.been.called;
  });

  it('marks unknown application errors non-retryable', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.rejects(new Error('classification blew up'));

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(job.getStatus()).to.equal('FAILED');
    expect(job.getError()).to.deep.equal({
      code: 'JOB_FAILED', message: 'classification blew up', retryable: false,
    });
    expect(invalidateStub).to.have.been.called;
    expect(job.save).to.have.been.called;
  });

  it('marks plain TypeError and RangeError application bugs non-retryable', async () => {
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.onFirstCall().rejects(new TypeError('bad property access'));
    classifyPromptsHandlerStub.onSecondCall().rejects(new RangeError('bad range'));
    const typeJob = makeJob();
    const rangeJob = makeJob();

    await run(
      { jobId: 'job-123', type: 'serenity-classify-prompts' },
      makeContext(typeJob),
    );
    await run(
      { jobId: 'job-123', type: 'serenity-classify-prompts' },
      makeContext(rangeJob),
    );

    expect(typeJob.getError().retryable).to.equal(false);
    expect(rangeJob.getError().retryable).to.equal(false);
  });

  it('marks a known network failure retryable', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.rejects(
      Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }),
    );

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(job.getError()).to.deep.equal({
      code: 'ECONNRESET', message: 'socket reset', retryable: true,
    });
  });

  it('marks typed upstream 5xx retryable and 4xx non-retryable', async () => {
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.onFirstCall()
      .rejects(new SerenityTransportError(503, 'upstream unavailable'));
    classifyPromptsHandlerStub.onSecondCall()
      .rejects(new SerenityTransportError(400, 'bad upstream request'));
    const serverJob = makeJob();
    const clientJob = makeJob();

    await run(
      { jobId: 'job-123', type: 'serenity-classify-prompts' },
      makeContext(serverJob),
    );
    await run(
      { jobId: 'job-123', type: 'serenity-classify-prompts' },
      makeContext(clientJob),
    );

    expect(serverJob.getError().retryable).to.equal(true);
    expect(clientJob.getError().retryable).to.equal(false);
  });

  it('does not convert a business-handler 503 into an ownership-proof retry', async () => {
    const job = makeJob();
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.rejects(new ErrorWithStatusCode('business operation unavailable', 503));
    await run({ jobId: job.getId(), type: 'serenity-classify-prompts' }, makeContext(job));
    expect(job.getStatus()).to.equal('FAILED');
    expect(invalidateStub).to.have.been.calledOnce;
  });

  it('marks a wrapped upstream timeout retryable', async () => {
    const job = makeJob();
    const context = makeContext(job);
    exchangeAndPersistStub.resolves('access-token');
    classifyPromptsHandlerStub.rejects(new ProjectEngineApiError(
      undefined,
      'GET',
      null,
      { cause: new SerenityTransportError(504, 'request timed out') },
    ));

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(job.getError().retryable).to.equal(true);
  });

  it('drops a duplicate delivery for a job already in a terminal state, without re-exchanging the token', async () => {
    const job = makeJob('COMPLETED');
    const context = makeContext(job);

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(exchangeAndPersistStub).to.not.have.been.called;
    expect(classifyPromptsHandlerStub).to.not.have.been.called;
    expect(job.getStatus()).to.equal('COMPLETED');
  });

  it('deletes the staging CSV on duplicate delivery of a terminally failed prompt import whose archive is preserved', async () => {
    const job = makeJob('FAILED', 'serenity-classify-prompts', 'promptImport');
    job.setError({ code: 'JOB_FAILED', message: 'failed' });
    job.setMetadata({
      ...job.getMetadata(),
      input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      failureArtifact: {
        status: 'preserved',
        bucket: 'private-bucket',
        key: 'serenity/failed-prompt-imports/org/brand/job-123.csv',
      },
    });
    const context = makeContext(job);

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(archiveFailedPromptImportCsvStub).to.not.have.been.called;
    expect(deleteStoredCsvStub).to.have.been.calledOnceWith(
      context,
      'serenity/prompt-imports/org/job.csv',
    );
  });

  it('retains the staging CSV and warns on duplicate delivery when no failure artifact was recorded', async () => {
    const job = makeJob('FAILED', 'serenity-classify-prompts', 'promptImport');
    job.setError({ code: 'JOB_FAILED', message: 'failed' });
    job.setMetadata({
      ...job.getMetadata(),
      input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
    });
    const context = makeContext(job);

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(archiveFailedPromptImportCsvStub).to.not.have.been.called;
    expect(deleteStoredCsvStub).to.not.have.been.called;
    expect(context.log.warn).to.have.been.calledWith(
      '[serenity-job-runner] Retaining failed prompt-import source CSV because no archive artifact was recorded',
      { jobId: 'job-123', sourceKey: 'serenity/prompt-imports/org/job.csv' },
    );
  });

  it('retries archiving once on duplicate delivery when the prior attempt recorded archive_failed', async () => {
    const job = makeJob('FAILED', 'serenity-classify-prompts', 'promptImport');
    job.setError({ code: 'JOB_FAILED', message: 'failed' });
    job.setMetadata({
      ...job.getMetadata(),
      input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      failureArtifact: {
        status: 'archive_failed',
        stagingKey: 'serenity/prompt-imports/org/job.csv',
        errorCode: 'S3_UNAVAILABLE',
      },
    });
    const context = makeContext(job);

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(archiveFailedPromptImportCsvStub).to.have.been.calledOnce;
    expect(job.save).to.have.been.calledOnce;
    expect(job.getMetadata().failureArtifact).to.include({
      status: 'preserved',
      key: 'serenity/failed-prompt-imports/org/brand/job-123.csv',
    });
    expect(deleteStoredCsvStub).to.have.been.calledOnceWith(
      context,
      'serenity/prompt-imports/org/job.csv',
    );
    expect(job.save).to.have.been.calledBefore(deleteStoredCsvStub);
  });

  it('retains the staging CSV when a recovered archive cannot be persisted', async () => {
    const job = makeJob('FAILED', 'serenity-classify-prompts', 'promptImport');
    const originalError = { code: 'JOB_FAILED', message: 'failed' };
    job.setError(originalError);
    job.setMetadata({
      ...job.getMetadata(),
      input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      failureArtifact: {
        status: 'archive_failed',
        stagingKey: 'serenity/prompt-imports/org/job.csv',
        errorCode: 'S3_UNAVAILABLE',
      },
    });
    const context = makeContext(job);
    job.save.rejects(Object.assign(new Error('database unavailable: sensitive content'), {
      code: 'ECONNRESET',
    }));

    await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

    expect(archiveFailedPromptImportCsvStub).to.have.been.calledOnce;
    expect(job.getMetadata().failureArtifact).to.include({
      status: 'preserved',
      key: 'serenity/failed-prompt-imports/org/brand/job-123.csv',
    });
    expect(job.save).to.have.been.calledOnce;
    expect(deleteStoredCsvStub).not.to.have.been.called;
    expect(exchangeAndPersistStub).not.to.have.been.called;
    expect(classifyPromptsHandlerStub).not.to.have.been.called;
    expect(job.getStatus()).to.equal('FAILED');
    expect(job.getError()).to.deep.equal(originalError);
    expect(context.log.warn).to.have.been.calledWith(
      '[serenity-job-runner] Failed to persist recovered prompt-import archive metadata',
      { jobId: 'job-123', errorName: 'Error', errorCode: 'ECONNRESET' },
    );
    expect(JSON.stringify(context.log.warn.args)).not.to.include('sensitive content');
  });

  [
    ['serenity-activate-markets', () => activateMarketsJobHandlerStub],
  ].forEach(([jobType, stub]) => {
    describe(`chained ${jobType} job`, () => {
      it('claims the lease, exchanges the token and dispatches the handler', async () => {
        const job = makeJob('IN_PROGRESS', jobType);
        const context = makeContext(job);
        exchangeAndPersistStub.resolves('access-token');

        await run({ jobId: 'job-123', type: jobType }, context);

        expect(claimJobLeaseStub).to.have.been.calledOnce;
        expect(stub()).to.have.been.calledOnceWith(context, job, 'access-token');
        expect(job.getStatus()).to.equal('COMPLETED');
        expect(invalidateStub).to.have.been.called;
      });

      it('drops a duplicate delivery that loses the lease', async () => {
        claimJobLeaseStub.resolves(false);
        const job = makeJob('IN_PROGRESS', jobType);

        await run({ jobId: 'job-123', type: jobType }, makeContext(job));

        expect(stub()).to.not.have.been.called;
        expect(exchangeAndPersistStub).to.not.have.been.called;
      });

      it('keeps the token alive when the handler handed it to a generation job', async () => {
        const job = makeJob('IN_PROGRESS', jobType);
        exchangeAndPersistStub.resolves('access-token');
        stub().resolves({ status: 201, body: {}, tokenHandedOff: true });

        await run({ jobId: 'job-123', type: jobType }, makeContext(job));

        expect(invalidateStub).to.not.have.been.called;
        expect(job.getResult()).to.deep.equal({ status: 201, body: {} });
      });
    });
  });

  describe('Semrush-market generation (lease-required, deferred-exchange)', () => {
    it('claims the lease and dispatches WITHOUT exchanging the token up front (handler exchanges after DRS)', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-generate-semrush-market');
      const context = makeContext(job);

      await run({ jobId: 'job-123', type: 'serenity-generate-semrush-market' }, context);

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      // Deferred exchange: the runner does NOT exchange; the handler gets a null token.
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(semrushMarketGenerationHandlerStub).to.have.been.calledOnceWith(context, job, null);
      expect(job.getStatus()).to.equal('COMPLETED');
      expect(invalidateStub).to.have.been.called;
      expect(clearJobLeaseStub).to.have.been.called;
    });

    it('drops the duplicate delivery when the lease is held by another delivery (one set of writes)', async () => {
      claimJobLeaseStub.resolves(false);
      const job = makeJob('IN_PROGRESS', 'serenity-generate-semrush-market');
      const context = makeContext(job);

      await run({ jobId: 'job-123', type: 'serenity-generate-semrush-market' }, context);

      expect(semrushMarketGenerationHandlerStub).to.not.have.been.called;
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('IN_PROGRESS');
    });

    it('fails closed (rethrows for redelivery) when the lease claim query errors', async () => {
      claimJobLeaseStub.rejects(new Error('postgrest down'));
      const job = makeJob('IN_PROGRESS', 'serenity-generate-semrush-market');
      const context = makeContext(job);

      await expect(run({ jobId: 'job-123', type: 'serenity-generate-semrush-market' }, context))
        .to.be.rejectedWith('postgrest down');
      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(semrushMarketGenerationHandlerStub).to.not.have.been.called;
    });

    it('releases the lease and rethrows on a retryable handler failure (redelivery re-claims)', async () => {
      semrushMarketGenerationHandlerStub.rejects(retryableJobError('DRS throttled'));
      const job = makeJob('IN_PROGRESS', 'serenity-generate-semrush-market');
      const context = makeContext(job);

      await expect(run({ jobId: 'job-123', type: 'serenity-generate-semrush-market' }, context))
        .to.be.rejectedWith('DRS throttled');
      expect(clearJobLeaseStub).to.have.been.called;
      expect(job.getStatus()).to.equal('IN_PROGRESS');
      expect(invalidateStub).to.not.have.been.called;
    });

    it('marks the job FAILED with NEEDS_REAUTH when the deferred-exchange handler needs reauth', async () => {
      // The handler exchanges the token itself (deferred) and can throw
      // NeedsReauthError; the runner must surface error.code === NEEDS_REAUTH so the
      // reauth endpoint/UI can recover it (not a generic JOB_FAILED).
      semrushMarketGenerationHandlerStub.rejects(new NeedsReauthError('promise token dead'));
      const job = makeJob('IN_PROGRESS', 'serenity-generate-semrush-market');
      const context = makeContext(job);

      await run({ jobId: 'job-123', type: 'serenity-generate-semrush-market' }, context);

      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError().code).to.equal('NEEDS_REAUTH');
      expect(job.getError().retryable).to.equal(false);
    });

    it('claims a lease for prompt-import classify jobs before exchanging and writing', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(exchangeAndPersistStub).to.have.been.called;
      expect(deleteStoredCsvStub)
        .to.have.been.calledOnceWith(context, 'serenity/prompt-imports/org/job.csv');
    });

    it('retries a transient prompt-import lease error and dispatches exactly once', async () => {
      claimJobLeaseStub.onFirstCall().rejects(Object.assign(new Error('connection reset'), {
        code: 'ECONNRESET',
      }));
      claimJobLeaseStub.onSecondCall().resolves(true);
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(), input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledTwice;
      expect(claimJobLeaseStub.firstCall.args[2])
        .to.deep.equal({ leaseToken: 'lease-token-abc' });
      expect(claimJobLeaseStub.secondCall.args[2])
        .to.deep.equal({ leaseToken: 'lease-token-abc' });
      expect(classifyPromptsHandlerStub)
        .to.have.been.calledOnceWith(context, job, 'access-token');
      expect(job.getStatus()).to.equal('COMPLETED');
    });

    it('retries a PostgREST status-zero lease fetch failure before processing', async () => {
      claimJobLeaseStub.onFirstCall().rejects(Object.assign(new Error('lease claim query failed'), {
        status: 0,
        cause: { message: 'TypeError: fetch failed', code: '' },
      }));
      claimJobLeaseStub.onSecondCall().resolves(true);
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledTwice;
      expect(claimJobLeaseStub.firstCall.args[2])
        .to.deep.equal(claimJobLeaseStub.secondCall.args[2]);
      expect(classifyPromptsHandlerStub)
        .to.have.been.calledOnceWith(context, job, 'access-token');
      expect(job.getStatus()).to.equal('COMPLETED');
    });

    it('does not retry a permanent PostgREST lease-query error', async () => {
      claimJobLeaseStub.rejects(Object.assign(new Error('unavailable schema'), { status: 406 }));
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      const context = makeContext(job);

      await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
        .to.be.rejectedWith('unavailable schema');

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
    });

    it('does not dispatch when an ambiguous prompt-import claim retry confirms another owner', async () => {
      claimJobLeaseStub.onFirstCall().rejects(Object.assign(new Error('connection reset'), {
        code: 'ECONNRESET',
      }));
      claimJobLeaseStub.onSecondCall().resolves(false);
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      const context = makeContext(job);

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledTwice;
      expect(claimJobLeaseStub.firstCall.args[2])
        .to.deep.equal(claimJobLeaseStub.secondCall.args[2]);
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('IN_PROGRESS');
    });

    it('retries a transient CSV read inside the worker and completes the job', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(), input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.onFirstCall().rejects(Object.assign(new Error('S3 temporarily unavailable'), {
        $metadata: { httpStatusCode: 503 },
      }));
      classifyPromptsHandlerStub.onSecondCall().resolves({ outcome: 'SUCCEEDED', created: [] });

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(classifyPromptsHandlerStub).to.have.been.calledTwice;
      expect(job.getStatus()).to.equal('COMPLETED');
      expect(job.getResult()).to.deep.equal({ outcome: 'SUCCEEDED', created: [] });
      expect(deleteStoredCsvStub).to.have.been.calledOnceWith(context, 'serenity/prompt-imports/org/job.csv');
      expect(archiveFailedPromptImportCsvStub).not.to.have.been.called;
      expect(invalidateStub).to.have.been.calledOnce;
    });

    it('retries a successful import terminal save without re-running work or auth', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        input: { kind: 'csv' },
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        promisePair: 'SEMRUSH',
      });
      const context = makeContext(job);
      const result = {
        outcome: 'SUCCEEDED',
        created: [{ id: 'created-1' }],
        updated: [],
        skipped: [],
        failed: [],
      };
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves(result);
      job.save.onFirstCall().callsFake(async () => {
        expect(job.getMetadata()).not.to.have.property('promiseToken');
        expect(job.getMetadata()).not.to.have.property('promisePair');
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
        throw new Error('PostgREST response lost');
      });
      job.save.onSecondCall().callsFake(async () => {
        expect(job.getMetadata()).not.to.have.property('promiseToken');
        expect(job.getMetadata()).not.to.have.property('promisePair');
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
      });

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(job.save).to.have.been.calledTwice;
      expect(job.save.secondCall).to.have.been.calledBefore(invalidateStub.firstCall);
      expect(invalidateStub).to.have.been.calledOnce;
      expect(invalidateStub.firstCall.args[2]).to.deep.equal({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      expect(job.getMetadata()).not.to.have.property('promiseToken');
      expect(job.getMetadata()).not.to.have.property('promisePair');
      expect(exchangeAndPersistStub).to.have.been.calledOnce;
      expect(classifyPromptsHandlerStub).to.have.been.calledOnce;
      expect(job.getStatus()).to.equal('COMPLETED');
      expect(job.getResult()).to.equal(result);
      expect(claimPromptImportAlertStub).not.to.have.been.called;
      expect(reportCsvImportStub).not.to.have.been.called;
      const successLog = context.log.info.getCalls()
        .find((call) => call.args[0] === 'SERENITY_CSV_IMPORT');
      expect(successLog.args[1]).to.include({
        jobId: job.getId(),
        operationId: job.getId(),
        kind: 'succeeded',
        path: 'async',
      });
      expect(job.save.secondCall).to.have.been.calledBefore(successLog);
    });

    it('claims and reports a COMPLETED partial CSV failure only after the terminal save', async () => {
      const order = [];
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        orgId: 'org',
        brandId: 'brand',
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      job.save.callsFake(async () => {
        order.push('save');
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves({
        outcome: 'PARTIAL_FAILURE',
        created: [{ text: 'accepted prompt' }],
        updated: [],
        skipped: [],
        failed: [{ text: 'rejected prompt' }],
        published: true,
      });
      archiveFailedPromptImportCsvStub.callsFake(async () => {
        order.push('archive');
        return { bucket: 'private-bucket', key: 'serenity/failed-prompt-imports/org/brand/job-123.csv' };
      });
      claimPromptImportAlertStub.callsFake(async () => {
        order.push('claim');
        return true;
      });
      reportCsvImportStub.callsFake(async () => {
        order.push('report');
        return 'posted';
      });

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(job.getStatus()).to.equal('COMPLETED');
      expect(order).to.deep.equal(['archive', 'save', 'claim', 'report']);
      expect(reportCsvImportStub.firstCall.args[0]).to.include({
        kind: 'failed', outcome: 'partialFailure', rowsWritten: 1, rowsFailed: 1,
      });
      expect(archiveFailedPromptImportCsvStub).to.have.been.calledOnce;
      expect(job.getMetadata().failureArtifact).to.include({
        status: 'preserved',
        key: 'serenity/failed-prompt-imports/org/brand/job-123.csv',
      });
      expect(job.getResult()).to.not.have.property('failureArtifact');
      expect(deleteStoredCsvStub).to.have.been.calledOnceWith(
        context,
        'serenity/prompt-imports/org/job.csv',
      );
      expect(reportCsvImportStub.firstCall.args[0].failureArtifactKey)
        .to.equal('serenity/failed-prompt-imports/org/brand/job-123.csv');
    });

    it('claims and reports a durable CSV failure before invalidating its token', async () => {
      const order = [];
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        orgId: 'org',
        brandId: 'brand',
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      job.save.callsFake(async () => {
        order.push('save');
      });
      const context = makeContext(job);
      context.invocation = { id: 'worker-request-123' };
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(new Error('non-retryable failure'));
      archiveFailedPromptImportCsvStub.callsFake(async () => {
        order.push('archive');
        return { bucket: 'private-bucket', key: 'serenity/failed-prompt-imports/org/brand/job-123.csv' };
      });
      claimPromptImportAlertStub.callsFake(async () => {
        order.push('claim');
        return true;
      });
      reportCsvImportStub.callsFake(async () => {
        order.push('report');
        return 'posted';
      });
      invalidateStub.callsFake(async () => {
        order.push('invalidate');
      });

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(order).to.deep.equal(['archive', 'save', 'claim', 'report', 'invalidate']);
      expect(reportCsvImportStub.firstCall.args[0]).to.include({ kind: 'failed', outcome: 'jobFailed' });
      expect(reportCsvImportStub.firstCall.args[0].failureArtifactKey)
        .to.equal('serenity/failed-prompt-imports/org/brand/job-123.csv');
      expect(job.getMetadata().failureArtifact.workerRequestId).to.equal('worker-request-123');
    });

    it('continues token invalidation if the CSV alert notifier throws after terminal save', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({ ...job.getMetadata(), input: { kind: 'csv' } });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(new Error('non-retryable failure'));
      reportCsvImportStub.rejects(new Error('Slack notifier failed'));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(job.save).to.have.been.calledOnce;
      expect(invalidateStub).to.have.been.calledOnce;
      expect(context.log.error).to.have.been.calledWith(
        '[serenity-job-runner] Prompt import failure alert failed',
      );
    });

    it('logs an alert-claim failure after save but still invalidates the token', async () => {
      const order = [];
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({ ...job.getMetadata(), input: { kind: 'csv' } });
      job.save.callsFake(async () => {
        order.push('save');
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(new Error('non-retryable failure'));
      claimPromptImportAlertStub.callsFake(async () => {
        order.push('claim');
        throw new Error('claim unavailable');
      });
      reportCsvImportStub.callsFake(async () => {
        order.push('report');
      });
      invalidateStub.callsFake(async () => {
        order.push('invalidate');
      });

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(order).to.deep.equal(['save', 'claim', 'invalidate']);
      expect(reportCsvImportStub).not.to.have.been.called;
      expect(context.log.error).to.have.been.calledWith('SERENITY_CSV_IMPORT_ALERT_CLAIM_FAILED');
    });

    it('does not claim or report a durable manual prompt import failure', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({ ...job.getMetadata(), input: { kind: 'manual' } });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(new Error('non-retryable failure'));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimPromptImportAlertStub).not.to.have.been.called;
      expect(reportCsvImportStub).not.to.have.been.called;
      expect(invalidateStub).to.have.been.calledOnce;
      expect(archiveFailedPromptImportCsvStub).not.to.have.been.called;
    });

    it('keeps the original terminal failure when archiving fails and retains the staging CSV', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        orgId: 'org',
        brandId: 'brand',
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      context.requestId = 'fallback-request-456';
      context.s3 = { s3Bucket: 'spacecat-stage-importer' };
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(Object.assign(new Error('primary upload failure'), {
        code: 'PRIMARY_FAILURE',
      }));
      archiveFailedPromptImportCsvStub.rejects(Object.assign(
        new Error('storage unavailable: prompt contents must not be logged'),
        { code: 'S3_UNAVAILABLE' },
      ));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError()).to.include({ code: 'PRIMARY_FAILURE', message: 'primary upload failure' });
      expect(job.getResult()).to.equal(undefined);
      expect(job.getMetadata().failureArtifact).to.include({
        status: 'archive_failed',
        stagingBucket: 'spacecat-stage-importer',
        stagingKey: 'serenity/prompt-imports/org/job.csv',
        errorCode: 'S3_UNAVAILABLE',
        workerRequestId: 'fallback-request-456',
      });
      expect(deleteStoredCsvStub).not.to.have.been.called;
      expect(reportCsvImportStub.firstCall.args[0]).to.include({
        failureArtifactBucket: undefined,
        failureArtifactStatus: 'archive_failed',
        failureArtifactErrorCode: 'S3_UNAVAILABLE',
        stagingBucket: 'spacecat-stage-importer',
        stagingKey: 'serenity/prompt-imports/org/job.csv',
      });
      expect(JSON.stringify(context.log.error.getCalls())).not.to.include('prompt contents');
      expect(context.log.error).to.have.been.calledWith(
        'SERENITY_CSV_IMPORT_ARTIFACT_PRESERVATION_FAILED',
        sinon.match({
          errorCode: 'S3_UNAVAILABLE',
          jobId: 'job-123',
          workerRequestId: 'fallback-request-456',
        }),
      );
      expect(context.log.warn).to.have.been.calledWith(
        '[serenity-job-runner] Retaining failed prompt-import source CSV because its archive failed',
        { jobId: 'job-123', sourceKey: 'serenity/prompt-imports/org/job.csv' },
      );
    });

    it('falls back to S3_ARCHIVE_FAILED when archiving throws an uncoded plain Error', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(new Error('non-retryable failure'));
      archiveFailedPromptImportCsvStub.rejects(new Error('plain uncoded failure'));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(job.getMetadata().failureArtifact).to.include({
        status: 'archive_failed',
        errorCode: 'S3_ARCHIVE_FAILED',
      });
      expect(reportCsvImportStub.firstCall.args[0].failureArtifactErrorCode)
        .to.equal('S3_ARCHIVE_FAILED');
    });

    it('throws and logs only result counts when terminal save retries are exhausted', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        promisePair: 'SEMRUSH',
      });
      job.setEndedAt('2026-09-29T00:00:00.000Z');
      const context = makeContext(job);
      const result = {
        outcome: 'PARTIAL_FAILURE',
        created: [{ text: 'sensitive prompt' }],
        updated: [{ text: 'another prompt' }],
        skipped: [],
        failed: [{ text: 'failed prompt' }],
      };
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves(result);
      job.save.rejects(new Error('database unavailable: sensitive prompt and secret token'));

      await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
        .to.be.rejectedWith('database unavailable');

      expect(job.save).to.have.been.calledTwice;
      expect(invalidateStub).to.not.have.been.called;
      expect(job.getMetadata().promiseToken.promise_token).to.equal('ptok');
      expect(job.getMetadata().promisePair).to.equal('SEMRUSH');
      expect(job.getEndedAt()).to.equal('2026-09-29T00:00:00.000Z');
      expect(exchangeAndPersistStub).to.have.been.calledOnce;
      expect(classifyPromptsHandlerStub).to.have.been.calledOnce;
      expect(context.log.error).to.have.been.calledWith(
        '[serenity-job-runner] Prompt import terminal save failed',
        sinon.match({
          jobId: 'job-123',
          outcome: 'PARTIAL_FAILURE',
          created: 1,
          updated: 1,
          skipped: 0,
          failed: 1,
        }),
      );
      expect(JSON.stringify(context.log.error.lastCall.args)).to.not.include('sensitive prompt');
      expect(JSON.stringify(context.log.error.lastCall.args)).to.not.include('secret token');
      expect(deleteStoredCsvStub).to.not.have.been.called; // Terminal state was not persisted.
    });

    it('does not delay for a terminal-save retry without remaining Lambda budget', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
      });
      const context = makeContext(job);
      context.getRemainingTimeInMillis = sandbox.stub();
      context.getRemainingTimeInMillis.onFirstCall().returns(120_000);
      context.getRemainingTimeInMillis.onSecondCall().returns(1_000);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves({ outcome: 'SUCCEEDED', created: [] });
      job.save.rejects(new Error('database unavailable'));

      await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
        .to.be.rejectedWith('database unavailable');

      expect(job.save).to.have.been.calledOnce;
      expect(invalidateStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.have.been.calledOnce;
      expect(context.log.error).to.have.been.calledWith(
        '[serenity-job-runner] Prompt import terminal save failed',
      );
    });

    it('terminally fails an import when its immediate transient retry is exhausted', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(), input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(Object.assign(new Error('S3 still unavailable'), {
        $metadata: { httpStatusCode: 503 },
      }));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(classifyPromptsHandlerStub).to.have.been.calledTwice;
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError().retryable).to.equal(true);
      expect(deleteStoredCsvStub).to.have.been.calledOnceWith(context, 'serenity/prompt-imports/org/job.csv');
      expect(invalidateStub).to.have.been.calledOnce;
    });

    it('saves an early handler failure without either credential field before invalidation', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({ ...job.getMetadata(), promisePair: 'SEMRUSH' });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(new Error('Project Engine GET 404'));
      job.save.callsFake(async () => {
        expect(job.getStatus()).to.equal('FAILED');
        expect(job.getMetadata()).not.to.have.property('promiseToken');
        expect(job.getMetadata()).not.to.have.property('promisePair');
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
        expect(invalidateStub).to.not.have.been.called;
      });

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(job.save).to.have.been.calledOnce;
      expect(invalidateStub).to.have.been.calledOnce;
      expect(invalidateStub.firstCall.args[2]).to.deep.equal({
        promiseToken: { promise_token: 'ptok' }, promisePair: 'SEMRUSH',
      });
      expect(job.getMetadata()).not.to.have.property('promiseToken');
      expect(job.getMetadata()).not.to.have.property('promisePair');
    });

    it('retains the token and pair when a failed import cannot save terminal evidence', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        promisePair: 'SEMRUSH',
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      job.setEndedAt('2026-09-29T00:00:00.000Z');
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(new Error('Project Engine GET 404'));
      job.save.rejects(new Error('terminal database failure'));

      await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
        .to.be.rejectedWith('terminal database failure');

      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getMetadata().promiseToken.promise_token).to.equal('ptok');
      expect(job.getMetadata().promisePair).to.equal('SEMRUSH');
      expect(job.getEndedAt()).to.equal('2026-09-29T00:00:00.000Z');
      expect(context.log.error).to.have.been.calledWith(
        '[serenity-job-runner] Prompt import failure save failed; token retained',
        { jobId: 'job-123', errorName: 'Error' },
      );
      expect(invalidateStub).to.not.have.been.called;
      expect(deleteStoredCsvStub).to.not.have.been.called;
    });

    it('persists retryable FAILED before touching a late prompt import whose real handler returns FAILED', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        orgId: 'org',
        brandId: 'brand',
        deadlineAt: new Date(Date.now() + 30_000).toISOString(),
        promisePair: 'SEMRUSH',
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      context.env = { SEMRUSH_PROJECTS_BASE_URL: 'https://example.test' };
      job.save.callsFake(async () => {
        expect(job.getMetadata()).not.to.have.property('promiseToken');
        expect(job.getMetadata()).not.to.have.property('promisePair');
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
      });

      // This is the old cross-layer trap: the real handler reports a terminal
      // result with outcome FAILED, which the old runner then mislabeled COMPLETED.
      const realHandlerResult = await realClassifyPromptsHandler(context, job, 'access-token');
      expect(realHandlerResult.outcome).to.equal('FAILED');
      classifyPromptsHandlerStub.callsFake(realClassifyPromptsHandler);

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getResult()).to.equal(undefined);
      expect(job.getMetadata().failureArtifact).to.include({
        status: 'preserved',
        key: 'serenity/failed-prompt-imports/org/brand/job-123.csv',
      });
      expect(job.getError()).to.deep.equal({
        code: 'JOB_FAILED',
        message: 'Prompt import could not be completed before its deadline',
        retryable: true,
      });
      expect(invalidateStub).to.have.been.calledOnce;
      expect(invalidateStub.firstCall.args[2]).to.deep.equal({
        promiseToken: { promise_token: 'ptok' },
        promisePair: 'SEMRUSH',
      });
      expect(job.getMetadata()).not.to.have.property('promiseToken');
      expect(job.getMetadata()).not.to.have.property('promisePair');
      expect(clearJobLeaseStub).to.have.been.calledOnceWith(job);
      expect(job.save.firstCall).to.have.been.calledBefore(invalidateStub.firstCall);
      expect(job.save).to.have.been.calledOnce;
      expect(deleteStoredCsvStub).to.have.been.calledOnceWith(
        context,
        'serenity/prompt-imports/org/job.csv',
      );

      // A later delivery observes the durable terminal state and cannot turn it
      // into COMPLETED by executing the handler.
      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.save).to.have.been.calledOnce;
    });

    it('finishes cleanup on a late delivery after the sweeper has already claimed the alert', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      const alertedAt = new Date(Date.now() - 60_000).toISOString();
      job.setMetadata({
        ...job.getMetadata(),
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
        csvFailureAlertedAt: alertedAt,
        promisePair: 'SEMRUSH',
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      claimPromptImportAlertStub.resolves(false);

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getMetadata().csvFailureAlertedAt).to.equal(alertedAt);
      expect(invalidateStub).to.have.been.calledOnce;
      expect(deleteStoredCsvStub).to.have.been.calledOnceWith(
        context,
        'serenity/prompt-imports/org/job.csv',
      );
    });

    it('retains credentials when an expired import failure cannot be saved', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        promisePair: 'SEMRUSH',
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      job.setEndedAt('2026-09-29T00:00:00.000Z');
      job.save.rejects(new Error('terminal save failed'));
      const context = makeContext(job);

      await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
        .to.be.rejectedWith('terminal save failed');

      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
      expect(job.getMetadata().promiseToken.promise_token).to.equal('ptok');
      expect(job.getMetadata().promisePair).to.equal('SEMRUSH');
      expect(job.getEndedAt()).to.equal('2026-09-29T00:00:00.000Z');
      expect(invalidateStub).to.not.have.been.called;
      expect(deleteStoredCsvStub).to.not.have.been.called;
    });

    it('does not fail a late duplicate when another delivery owns the lease', async () => {
      claimJobLeaseStub.resolves(false);
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        deadlineAt: new Date(Date.now() - 1000).toISOString(),
      });
      const context = makeContext(job);

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(job.getStatus()).to.equal('IN_PROGRESS');
      expect(job.save).to.not.have.been.called;
      expect(invalidateStub).to.not.have.been.called;
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
    });

    it('retries a transient promise-token exchange before the import deadline', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(), input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      exchangeAndPersistStub.onFirstCall().rejects(Object.assign(new Error('IMS unavailable'), {
        $metadata: { httpStatusCode: 503 },
      }));
      exchangeAndPersistStub.onSecondCall().resolves('access-token');

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(exchangeAndPersistStub).to.have.been.calledTwice;
      expect(classifyPromptsHandlerStub).to.have.been.calledOnceWith(context, job, 'access-token');
      expect(job.getStatus()).to.equal('COMPLETED');
      expect(deleteStoredCsvStub).to.have.been.calledOnce;
    });

    it('terminally fails and cleans up an import whose token exchange needs reauthentication', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      job.setMetadata({ ...job.getMetadata(), promisePair: 'SEMRUSH' });
      job.save.callsFake(async () => {
        expect(job.getMetadata()).not.to.have.property('promiseToken');
        expect(job.getMetadata()).not.to.have.property('promisePair');
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
      });
      exchangeAndPersistStub.rejects(new NeedsReauthError('promise token dead'));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError()).to.deep.equal({
        code: 'NEEDS_REAUTH',
        message: 'promise token dead',
        retryable: false,
      });
      expect(clearJobLeaseStub).to.have.been.calledOnceWith(job);
      expect(job.save).to.have.been.calledOnce;
      expect(invalidateStub).to.have.been.calledOnce;
      expect(invalidateStub.firstCall.args[2]).to.deep.equal({
        promiseToken: { promise_token: 'ptok' }, promisePair: 'SEMRUSH',
      });
      expect(job.getMetadata()).not.to.have.property('promiseToken');
      expect(job.getMetadata()).not.to.have.property('promisePair');
      expect(deleteStoredCsvStub).to.have.been.calledOnceWith(
        context,
        'serenity/prompt-imports/org/job.csv',
      );
    });

    it('retains credentials when a needs-reauth terminal save fails', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        promisePair: 'SEMRUSH',
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      job.setEndedAt('2026-09-29T00:00:00.000Z');
      job.save.rejects(new Error('terminal save failed'));
      const context = makeContext(job);
      exchangeAndPersistStub.rejects(new NeedsReauthError('promise token dead'));

      await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
        .to.be.rejectedWith('terminal save failed');

      expect(job.getMetadata().promiseToken.promise_token).to.equal('ptok');
      expect(job.getMetadata().promisePair).to.equal('SEMRUSH');
      expect(job.getEndedAt()).to.equal('2026-09-29T00:00:00.000Z');
      expect(invalidateStub).to.not.have.been.called;
      expect(deleteStoredCsvStub).to.not.have.been.called;
      expect(context.log.error).to.have.been.calledWith(
        '[serenity-job-runner] Prompt import failure save failed; token retained',
        { jobId: 'job-123', errorName: 'Error' },
      );
    });

    it('terminally fails an import when both token exchange attempts fail', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(), input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      job.setMetadata({ ...job.getMetadata(), promisePair: 'SEMRUSH' });
      job.save.callsFake(async () => {
        expect(job.getMetadata()).not.to.have.property('promiseToken');
        expect(job.getMetadata()).not.to.have.property('promisePair');
        expect(Date.parse(job.getEndedAt())).to.be.within(Date.now() - 5000, Date.now());
        expect(invalidateStub).to.not.have.been.called;
      });
      exchangeAndPersistStub.rejects(Object.assign(new Error('IMS unavailable'), {
        $metadata: { httpStatusCode: 503 },
      }));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(exchangeAndPersistStub).to.have.been.calledTwice;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError().retryable).to.equal(true);
      expect(deleteStoredCsvStub).to.have.been.calledOnce;
      expect(invalidateStub).to.have.been.calledOnce;
      expect(job.save.firstCall).to.have.been.calledBefore(invalidateStub.firstCall);
      expect(invalidateStub.firstCall.args[2]).to.deep.equal({
        promiseToken: { promise_token: 'ptok' }, promisePair: 'SEMRUSH',
      });
    });

    it('retains credentials when an exhausted exchange failure cannot be saved', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(),
        promisePair: 'SEMRUSH',
        deadlineAt: new Date(Date.now() + 120_000).toISOString(),
        input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      job.setEndedAt('2026-09-29T00:00:00.000Z');
      job.save.rejects(new Error('terminal save failed'));
      const context = makeContext(job);
      exchangeAndPersistStub.rejects(Object.assign(new Error('IMS unavailable'), {
        $metadata: { httpStatusCode: 503 },
      }));

      await expect(run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context))
        .to.be.rejectedWith('terminal save failed');

      expect(exchangeAndPersistStub).to.have.been.calledTwice;
      expect(job.getMetadata().promiseToken.promise_token).to.equal('ptok');
      expect(job.getMetadata().promisePair).to.equal('SEMRUSH');
      expect(job.getEndedAt()).to.equal('2026-09-29T00:00:00.000Z');
      expect(invalidateStub).to.not.have.been.called;
      expect(deleteStoredCsvStub).to.not.have.been.called;
    });

    it('terminally fails and removes a CSV for a non-retryable handler error', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'promptImport');
      job.setMetadata({
        ...job.getMetadata(), input: { kind: 'csv', s3Key: 'serenity/prompt-imports/org/job.csv' },
      });
      const context = makeContext(job);
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(Object.assign(new Error('invalid CSV input'), { status: 400 }));

      await run({ jobId: 'job-123', type: 'serenity-classify-prompts' }, context);

      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError().retryable).to.equal(false);
      expect(deleteStoredCsvStub).to.have.been.calledOnceWith(context, 'serenity/prompt-imports/org/job.csv');
      expect(invalidateStub).to.have.been.calledOnce;
    });

    it('keeps legacy create and reclassify jobs leaseless', async () => {
      exchangeAndPersistStub.resolves('access-token');
      const createJob = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'create');
      const reclassifyJob = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassify');

      await run(
        { jobId: 'job-123', type: 'serenity-classify-prompts' },
        makeContext(createJob),
      );
      await run(
        { jobId: 'job-123', type: 'serenity-classify-prompts' },
        makeContext(reclassifyJob),
      );

      expect(claimJobLeaseStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.have.been.calledTwice;
    });
  });

  describe('project intent reclassification', () => {
    const message = { jobId: 'job-123', type: 'serenity-classify-prompts' };

    it('claims the lease before exchanging the promise token', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassifyProject');
      exchangeAndPersistStub.resolves('access-token');

      await run(message, makeContext(job));

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      sinon.assert.callOrder(
        claimJobLeaseStub,
        exchangeAndPersistStub,
        classifyPromptsHandlerStub,
      );
    });

    it('drops a duplicate delivery that loses the lease without exchanging', async () => {
      claimJobLeaseStub.resolves(false);
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassifyProject');

      await run(message, makeContext(job));

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.not.have.been.called;
      expect(job.save).to.not.have.been.called;
    });

    it('drops a hop that lost its lease to another delivery without touching the job', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassifyProject');
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(Object.assign(new Error('lease lost'), {
        code: 'JOB_LEASE_LOST',
      }));

      await expect(run(message, makeContext(job))).to.be.fulfilled;

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(job.getStatus()).to.equal('IN_PROGRESS');
      expect(job.save).to.not.have.been.called;
      expect(invalidateStub).to.not.have.been.called;
    });

    it('acknowledges and persists a terminal project budget failure', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassifyProject');
      const context = makeContext(job);
      let persisted;
      job.save = sandbox.stub().callsFake(async () => {
        persisted = { status: job.getStatus(), error: job.getError() };
      });
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(Object.assign(new Error('insufficient budget'), {
        code: 'RECLASSIFY_INSUFFICIENT_BUDGET',
      }));

      const response = await run(message, context);

      expect(response.status).to.equal(200);
      expect(job.getStatus()).to.equal('FAILED');
      expect(job.getError()).to.include({
        code: 'RECLASSIFY_INSUFFICIENT_BUDGET', retryable: false,
      });
      expect(persisted).to.deep.equal({ status: 'FAILED', error: job.getError() });
      expect(job.save).to.have.been.calledOnce;
      expect(clearJobLeaseStub).to.have.been.calledOnceWithExactly(job);
      expect(invalidateStub).to.have.been.calledOnce;
      expect(classifyPromptsHandlerStub).to.have.been.calledOnce;
    });

    it('leaves a failed checkpoint write for redelivery without acknowledging or revoking', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassifyProject');
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.rejects(retryableJobError('Checkpoint write failed'));

      await expect(run(message, makeContext(job))).to.be.rejectedWith('Checkpoint write failed');

      expect(job.getStatus()).to.equal('IN_PROGRESS');
      expect(job.getMetadata().promiseToken).to.deep.equal({ promise_token: 'ptok' });
      expect(invalidateStub).to.not.have.been.called;
    });

    it('keeps the forwarded token alive while a continuation hop is pending', async () => {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassifyProject');
      exchangeAndPersistStub.resolves('access-token');
      classifyPromptsHandlerStub.resolves({
        chainedJobId: 'job-next-hop',
        projectCompletion: { status: 'IN_PROGRESS' },
      });

      await run(message, makeContext(job));

      expect(job.getStatus()).to.equal('COMPLETED');
      expect(job.getResult().chainedJobId).to.equal('job-next-hop');
      expect(invalidateStub).to.not.have.been.called;
    });

    function jobWithPendingHandoff() {
      const job = makeJob('IN_PROGRESS', 'serenity-classify-prompts', 'reclassifyProject');
      job.setMetadata({
        ...job.getMetadata(),
        handoff: { childJobId: 'job-next-hop' },
      });
      return job;
    }

    it('replays a persisted handoff under the lease without exchanging the parent token', async () => {
      const job = jobWithPendingHandoff();
      const context = makeContext(job);
      classifyPromptsHandlerStub.resolves({
        chainedJobId: 'job-next-hop',
        projectCompletion: { status: 'IN_PROGRESS' },
      });

      await run(message, context);

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(classifyPromptsHandlerStub).to.have.been.calledOnceWith(context, job, null);
      sinon.assert.callOrder(claimJobLeaseStub, classifyPromptsHandlerStub);
      expect(invalidateStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('COMPLETED');
    });

    it('keeps a handoff replay retryable without exchanging or revoking the forwarded token', async () => {
      const job = jobWithPendingHandoff();
      classifyPromptsHandlerStub.rejects(retryableJobError('continuation enqueue uncertain'));

      await expect(run(message, makeContext(job))).to.be.rejected;

      expect(claimJobLeaseStub).to.have.been.calledOnce;
      expect(exchangeAndPersistStub).to.not.have.been.called;
      expect(invalidateStub).to.not.have.been.called;
      expect(job.getStatus()).to.equal('IN_PROGRESS');
      expect(job.getMetadata().promiseToken).to.deep.equal({ promise_token: 'ptok' });
    });

    it('replays a v2 handoff after live ownership proof without exchanging the child-owned token', async () => {
      const root = '11111111-1111-4111-8111-111111111111';
      const workspaceId = '22222222-2222-4222-8222-222222222222';
      const job = jobWithPendingHandoff();
      job.setMetadata({ ...job.getMetadata(), workspaceId, serenityV2: true });
      const context = makeContext(job);
      context.dataAccess.Organization.findById.resolves({ getSemrushWorkspaceId: () => root });
      context.dataAccess.services.postgrestClient.from = (table) => {
        const query = {
          select: () => query,
          eq: () => query,
          is: () => query,
          maybeSingle: async () => ({ data: { organization_id: 'org' }, error: null }),
          then: (resolve) => resolve({
            data: table === 'feature_flags'
              ? [{ flag_value: true }]
              : [{ semrush_workspace_id: workspaceId }],
            error: null,
          }),
        };
        return query;
      };
      classifyPromptsHandlerStub.resolves({ chainedJobId: 'job-next-hop' });

      await run(message, context);

      expect(job.getStatus()).to.equal('COMPLETED');
      expect(classifyPromptsHandlerStub).to.have.been.calledOnceWith(context, job, null);
      expect(exchangeAndPersistStub).not.to.have.been.called;
      expect(createTransportStub).not.to.have.been.called;
      expect(invalidateStub).not.to.have.been.called;
    });
  });
});

describe('serenity-prompt-classification vault config', () => {
  let vaultOpts;

  before(async () => {
    ({ vaultOpts } = await import('../../src/serenity-prompt-classification/index.js'));
  });

  it('reuses api-service\'s Secrets Manager bootstrap secret (no dedicated worker bootstrap)', () => {
    expect(vaultOpts.bootstrapPath).to.equal('/mysticat/bootstrap/api-service');
  });

  it('reads api-service\'s env-scoped Vault path, resolving env from AWS_ENV', () => {
    expect(vaultOpts.name({ env: { AWS_ENV: 'prod' } })).to.equal('prod/api-service');
    expect(vaultOpts.name({ env: { AWS_ENV: 'stage' } })).to.equal('stage/api-service');
    expect(vaultOpts.name({ env: { AWS_ENV: 'dev' } })).to.equal('dev/api-service');
  });

  it('throws an actionable error when AWS_ENV is unset (no silent default, no generic ENV fallback)', () => {
    expect(() => vaultOpts.name({ env: { ENV: 'stage' } })).to.throw('AWS_ENV must be set');
    expect(() => vaultOpts.name({ env: {} })).to.throw('AWS_ENV must be set');
    expect(() => vaultOpts.name({})).to.throw('AWS_ENV must be set');
  });
});
