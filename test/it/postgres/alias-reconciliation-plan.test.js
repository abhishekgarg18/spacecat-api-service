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

import sinon from 'sinon';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { AsyncJob, createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { getBrandById } from '../../../src/support/brands-storage.js';
import { clearSerenityFlagCache } from '../../../src/support/serenity/serenity-active.js';
import { ctx } from './harness.js';
import { resetPostgres, seedAliasReconciliationPlanFixture } from './seed.js';
import aliasReconciliationPlanTests from '../shared/tests/alias-reconciliation-plan.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { ORG_1_ID, BRAND_1_ID, SERENITY_ORG_PARENT_WS_ID } from '../shared/seed-ids.js';
import { SERENITY_ALIAS_PLAN_JOB_ID } from './seed-data/async-jobs.js';

const ENV_KEYS = [
  'SERENITY_ALIAS_RECONCILIATION_PLAN_ENABLED',
  'SERENITY_JOB_RUNNER_QUEUE_URL',
  'SERENITY_MARKET_JOBS_QUEUE_URL',
];
let savedEnv;
let send;
let client;
let removeFailure;

aliasReconciliationPlanTests(() => ctx.httpClient, resetPostgres, {
  seed: seedAliasReconciliationPlanFixture,
  configure({ enabled = true, queue = true } = {}) {
    if (!savedEnv) {
      savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
      const dataAccess = createDataAccess({
        postgrestUrl: process.env.POSTGREST_URL,
        postgrestSchema: 'public',
        postgrestApiKey: POSTGREST_WRITER_JWT,
        region: 'us-east-1',
      }, console);
      client = dataAccess.services.postgrestClient;
      send = sinon.stub(SQSClient.prototype, 'send').callsFake(async (command) => {
        if (!(command instanceof SendMessageCommand)) {
          throw new Error('Unexpected SQS command in alias planning integration test');
        }
        return { MessageId: 'it-message' };
      });
    }
    clearSerenityFlagCache();
    process.env.SERENITY_ALIAS_RECONCILIATION_PLAN_ENABLED = String(enabled);
    process.env.SERENITY_JOB_RUNNER_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/000000000000/it-shared';
    if (queue) {
      process.env.SERENITY_MARKET_JOBS_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/000000000000/it-planning';
    } else {
      delete process.env.SERENITY_MARKET_JOBS_QUEUE_URL;
    }
  },
  restore() {
    removeFailure?.restore();
    removeFailure = undefined;
    send?.restore();
    for (const key of ENV_KEYS) {
      if (savedEnv?.[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    savedEnv = undefined;
    clearSerenityFlagCache();
  },
  rejectQueue() {
    send.rejects(new Error('Integration queue unavailable'));
  },
  rejectRemoval() {
    removeFailure = sinon.stub(AsyncJob.prototype, 'remove')
      .rejects(new Error('Integration removal unavailable'));
  },
  messages() {
    return send.getCalls().map(({ args: [command] }) => JSON.parse(command.input.MessageBody));
  },
  queueUrls() {
    return send.getCalls().map(({ args: [command] }) => command.input.QueueUrl);
  },
  async expireJob({ legacy = false, corrupt = false, terminal = false } = {}) {
    const { data: row, error: readError } = await client.from('async_jobs').select('metadata,result')
      .eq('id', SERENITY_ALIAS_PLAN_JOB_ID).single();
    if (readError) {
      throw readError;
    }
    const metadata = { ...row.metadata };
    if (legacy) {
      delete metadata.deadlineAt;
    } else {
      metadata.deadlineAt = corrupt ? null : new Date(Date.now() - 60_001).toISOString();
    }
    const { error } = await client.from('async_jobs').update({
      status: terminal ? 'FAILED' : 'IN_PROGRESS',
      metadata,
      result: { ...row.result, stage: terminal ? 'BLOCKED' : 'PLANNING' },
      ...(legacy ? { created_at: new Date(Date.now() - 46 * 60_000 - 1).toISOString() } : {}),
    }).eq('id', SERENITY_ALIAS_PLAN_JOB_ID);
    if (error) {
      throw error;
    }
  },
  async readJobs() {
    const { data, error } = await client.from('async_jobs').select('*')
      .eq('metadata->>jobType', 'serenity-alias-reconciliation-plan');
    if (error) {
      throw error;
    }
    return data;
  },
  async readJob(id) {
    const { data, error } = await client.from('async_jobs').select('*').eq('id', id).maybeSingle();
    if (error) {
      throw error;
    }
    return data;
  },
  async corruptResult(result, status) {
    const { error } = await client.from('async_jobs').update({ result, status })
      .eq('id', SERENITY_ALIAS_PLAN_JOB_ID);
    if (error) {
      throw error;
    }
  },
  readBrand() {
    return getBrandById(ORG_1_ID, BRAND_1_ID, client);
  },
  async repointJob() {
    const { data: row, error: readError } = await client.from('async_jobs').select('metadata')
      .eq('id', SERENITY_ALIAS_PLAN_JOB_ID).single();
    if (readError) {
      throw readError;
    }
    const { error } = await client.from('async_jobs').update({
      metadata: { ...row.metadata, workspaceId: SERENITY_ORG_PARENT_WS_ID },
    }).eq('id', SERENITY_ALIAS_PLAN_JOB_ID);
    if (error) {
      throw error;
    }
  },
});
