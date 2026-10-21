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
import {
  ORG_1_ID, ORG_3_ID, BRAND_1_ID, FLAT_MODE_BRAND_ID, SERENITY_MOCK_WORKSPACE_ID,
} from '../seed-ids.js';
import { SERENITY_ALIAS_PLAN_JOB_ID } from '../../postgres/seed-data/async-jobs.js';

const HEADERS = {
  'x-promise-token': 'it-planning-token',
  'x-promise-audience': 'semrush',
};
const ALIASES = [{ name: 'Alias Planning IT', regions: ['us'] }];
const BASE = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`;

export default function aliasReconciliationPlanTests(getHttpClient, resetData, controls) {
  const readCreatedJobs = async () => (await controls.readJobs())
    .filter((job) => job.id !== SERENITY_ALIAS_PLAN_JOB_ID);
  describe('guarded alias planning HTTP/database contract', () => {
    beforeEach(async () => {
      await resetData();
      await controls.seed();
      controls.configure();
    });
    afterEach(() => controls.restore());

    it('accepts a saved alias edit with durable scoped metadata and a secret-free queue payload', async () => {
      const response = await getHttpClient().admin.patch(BASE, { brandAliases: ALIASES }, HEADERS);
      expect(response.status).to.equal(200);
      expect(response.body).to.include({
        semrushSyncPending: true,
        semrushReconciliationMode: 'plan-only',
      });
      const jobs = await readCreatedJobs();
      expect(jobs).to.have.length(1);
      expect(response.body.semrushReconciliationJobId).to.equal(jobs[0].id);
      expect(jobs[0].metadata).to.include({
        jobType: 'serenity-alias-reconciliation-plan',
        orgId: ORG_1_ID,
        brandId: BRAND_1_ID,
        workspaceId: SERENITY_MOCK_WORKSPACE_ID,
        mode: 'plan-only',
        promisePair: 'SEMRUSH',
      });
      expect(jobs[0].metadata.classificationRevision).to.match(/^[a-f0-9]{64}$/);
      const acceptedDeadline = Date.parse(jobs[0].metadata.deadlineAt);
      expect(acceptedDeadline).to.be.within(Date.now() + 44 * 60_000, Date.now() + 45 * 60_000);
      expect((await controls.readBrand()).brandAliases).to.deep.equal(ALIASES);
      const messages = controls.messages();
      expect(messages).to.have.length(1);
      expect(controls.queueUrls()).to.deep.equal([
        'https://sqs.us-east-1.amazonaws.com/000000000000/it-planning',
      ]);
      expect(messages[0]).to.include({ jobId: jobs[0].id, type: jobs[0].metadata.jobType });
      expect(Object.keys(messages[0]).sort()).to.deep.equal(['jobId', 'timestamp', 'type']);
      const poll = await getHttpClient().admin.get(`${BASE}/serenity/prompts/jobs/${jobs[0].id}`);
      expect(poll.status).to.equal(200);
      expect(poll.body).to.include({ jobType: 'aliasReconciliationPlan', status: 'IN_PROGRESS' });
      expect(JSON.stringify(poll.body)).not.to.include('it-planning-token');
      expect(poll.body).not.to.have.property('metadata');
    });

    it('rejects invalid audience before persistence and never dispatches', async () => {
      const before = await controls.readBrand();
      const response = await getHttpClient().admin.patch(BASE, { brandAliases: ALIASES }, {
        ...HEADERS, 'x-promise-audience': 'wrong-pair',
      });
      expect(response.status).to.equal(400);
      expect((await controls.readBrand()).brandAliases).to.deep.equal(before.brandAliases);
      expect(await readCreatedJobs()).to.have.length(0);
      expect(controls.messages()).to.have.length(0);
    });

    ['urls', 'socialAccounts', 'earnedContent', 'competitors'].forEach((field) => {
      it(`rejects changed aliases combined with ${field} before saving`, async () => {
        const before = await controls.readBrand();
        const response = await getHttpClient().admin.patch(BASE, {
          brandAliases: ALIASES, [field]: [],
        }, HEADERS);
        expect(response.status).to.equal(400);
        expect((await controls.readBrand()).brandAliases).to.deep.equal(before.brandAliases);
        expect(await readCreatedJobs()).to.have.length(0);
        expect(controls.messages()).to.have.length(0);
      });
    });

    it('does not accept a new plan for an unchanged alias round-trip', async () => {
      const before = await controls.readBrand();
      const response = await getHttpClient().admin.patch(BASE, {
        brandAliases: before.brandAliases,
      }, HEADERS);
      expect(response.status).to.equal(200);
      expect(response.body).not.to.have.property('semrushReconciliationJobId');
      expect(await readCreatedJobs()).to.have.length(0);
      expect(controls.messages()).to.have.length(0);
    });

    it('rejects missing queue configuration without claiming the brand was saved', async () => {
      controls.configure({ queue: false });
      const before = await controls.readBrand();
      const response = await getHttpClient().admin.patch(BASE, { brandAliases: ALIASES }, HEADERS);
      expect(response.status).to.equal(503);
      expect(response.body).not.to.have.property('brandSaved');
      expect((await controls.readBrand()).brandAliases).to.deep.equal(before.brandAliases);
      expect(await readCreatedJobs()).to.have.length(0);
    });

    it('reports a real dispatch failure after save and rolls back the unaccepted durable job', async () => {
      controls.rejectQueue();
      const response = await getHttpClient().admin.patch(BASE, { brandAliases: ALIASES }, HEADERS);
      expect(response.status).to.equal(503);
      expect(response.body).to.deep.equal({
        error: 'reconciliationNotAccepted',
        message: 'Brand saved, but reconciliation planning was not accepted',
        brandSaved: true,
        brandId: BRAND_1_ID,
        semrushSyncPending: true,
      });
      expect((await controls.readBrand()).brandAliases).to.deep.equal(ALIASES);
      const attemptedId = controls.messages()[0].jobId;
      expect(await controls.readJob(attemptedId)).to.equal(null);
      expect(await readCreatedJobs()).to.have.length(0);
    });

    it('distinguishes a retained ENQUEUE_FAILED fallback row from actual rollback', async () => {
      controls.rejectQueue();
      controls.rejectRemoval();
      const response = await getHttpClient().admin.patch(BASE, { brandAliases: ALIASES }, HEADERS);
      expect(response.status).to.equal(503);
      const attemptedId = controls.messages()[0].jobId;
      const retained = await controls.readJob(attemptedId);
      expect(retained.status).to.equal('FAILED');
      expect(retained.error).to.deep.equal({
        code: 'ENQUEUE_FAILED', message: 'Async job enqueue failed',
      });
      expect(retained.metadata.promiseToken.promise_token).to.equal('it-planning-token');
      expect((await readCreatedJobs()).map((job) => job.id)).to.deep.equal([attemptedId]);
      expect(JSON.stringify(response.body)).not.to.include('it-planning-token');
    });

    ['IN_PROGRESS', 'FAILED', 'COMPLETED'].forEach((status) => {
      it(`projects corrupt stored progress without a poll 500 or durable mutation (${status})`, async () => {
        const result = {
          mode: 'plan-only',
          stage: 'BLOCKED',
          published: false,
          projectCount: 1,
          plannedProjectCount: 2,
          scannedPromptCount: 1,
          changedPromptCount: 0,
          unchangedPromptCount: 0,
          private: 'do-not-leak-result',
        };
        await controls.corruptResult(result, status);
        const response = await getHttpClient().admin.get(
          `${BASE}/serenity/prompts/jobs/${SERENITY_ALIAS_PLAN_JOB_ID}`,
        );
        expect(response.status).to.equal(200);
        expect(response.body).to.include({ status: 'FAILED', result: null });
        expect(response.body.error).to.include({ code: 'reconciliationScanFailed', retryable: false });
        expect(JSON.stringify(response.body)).not.to.include('do-not-leak');
        const stored = await controls.readJob(SERENITY_ALIAS_PLAN_JOB_ID);
        expect(stored.status).to.equal(status);
        expect(stored.result).to.deep.equal(result);
      });
    });

    it('returns allowlisted blocked counts without stored tokens, text or internal errors', async () => {
      const response = await getHttpClient().admin.get(
        `${BASE}/serenity/prompts/jobs/${SERENITY_ALIAS_PLAN_JOB_ID}`,
      );
      expect(response.status).to.equal(200);
      expect(response.body).to.include({ jobType: 'aliasReconciliationPlan', status: 'FAILED' });
      expect(response.body.result).to.include({
        stage: 'BLOCKED', blockedBy: 'LLMO-8273', published: false, changedPromptCount: 1,
      });
      expect(response.body.error).to.include({ code: 'reconciliationBlocked', retryable: false });
      expect(JSON.stringify(response.body)).not.to.include('do-not-leak');
      expect(response.body).not.to.have.property('metadata');
    });

    it('reports null accepted deadline as failed scope without settling the durable row', async () => {
      await controls.expireJob({ corrupt: true });
      const response = await getHttpClient().admin.get(
        `${BASE}/serenity/prompts/jobs/${SERENITY_ALIAS_PLAN_JOB_ID}`,
      );
      expect(response.status).to.equal(200);
      expect(response.body.status).to.equal('FAILED');
      expect(response.body.result.stage).to.equal('FAILED');
      expect(response.body.error).to.include({ code: 'reconciliationInvalidScope', retryable: false });
      expect(JSON.stringify(response.body)).not.to.include('do-not-leak');
      const jobs = await controls.readJobs();
      const job = jobs.find((row) => row.id === SERENITY_ALIAS_PLAN_JOB_ID);
      expect(job.status).to.equal('IN_PROGRESS');
      expect(job.metadata.deadlineAt).to.equal(null);
    });

    it('keeps an overdue stored terminal blocked outcome authoritative', async () => {
      await controls.expireJob({ terminal: true });
      const response = await getHttpClient().admin.get(
        `${BASE}/serenity/prompts/jobs/${SERENITY_ALIAS_PLAN_JOB_ID}`,
      );
      expect(response.status).to.equal(200);
      expect(response.body.status).to.equal('FAILED');
      expect(response.body.result.stage).to.equal('BLOCKED');
      expect(response.body.error).to.include({ code: 'reconciliationBlocked', retryable: false });
    });

    [false, true].forEach((legacy) => {
      it(`reports an overdue ${legacy ? 'legacy' : 'accepted'} plan terminal without mutating the row`, async () => {
        await controls.expireJob({ legacy });
        const response = await getHttpClient().admin.get(
          `${BASE}/serenity/prompts/jobs/${SERENITY_ALIAS_PLAN_JOB_ID}`,
        );
        expect(response.status).to.equal(200);
        expect(response.body).to.include({ jobType: 'aliasReconciliationPlan', status: 'FAILED' });
        expect(response.body.result).to.include({ stage: 'FAILED', published: false });
        expect(response.body.error).to.include({
          code: 'reconciliationDeadlineExceeded', retryable: false,
        });
        expect(JSON.stringify(response.body)).not.to.include('do-not-leak');
        expect(response.body).not.to.have.property('metadata');
        const jobs = await controls.readJobs();
        expect(jobs.find((job) => job.id === SERENITY_ALIAS_PLAN_JOB_ID).status).to.equal('IN_PROGRESS');
      });
    });

    [
      `/v2/orgs/${ORG_3_ID}/brands/${BRAND_1_ID}`,
      `/v2/orgs/${ORG_1_ID}/brands/${FLAT_MODE_BRAND_ID}`,
    ].forEach((base) => {
      it(`does not disclose the plan through a foreign scope (${base})`, async () => {
        const response = await getHttpClient().admin.get(
          `${base}/serenity/prompts/jobs/${SERENITY_ALIAS_PLAN_JOB_ID}`,
        );
        expect(response.status).to.equal(404);
        expect(JSON.stringify(response.body)).not.to.include('do-not-leak');
      });
    });

    it('hides a plan whose persisted workspace no longer matches the brand', async () => {
      await controls.repointJob();
      const response = await getHttpClient().admin.get(
        `${BASE}/serenity/prompts/jobs/${SERENITY_ALIAS_PLAN_JOB_ID}`,
      );
      expect(response.status).to.equal(404);
    });

    it('leaves gate-off legacy alias saves without creating a planning job', async () => {
      controls.configure({ enabled: false });
      const response = await getHttpClient().admin.patch(BASE, { brandAliases: ALIASES });
      expect(response.status).to.equal(200);
      expect(response.body).not.to.have.property('semrushReconciliationJobId');
      expect(await readCreatedJobs()).to.have.length(0);
      expect(controls.messages()).to.have.length(0);
    });
  });
}
