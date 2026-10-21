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

import { createHash } from 'node:crypto';
import { expect } from 'chai';
import sinon from 'sinon';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { acceptPromptImport } from '../../../src/support/serenity/prompt-import.js';
import { persistTerminalWithoutCredentials } from '../../../src/support/serenity/async-job-runner.js';
import { POSTGREST_WRITER_JWT } from '../shared/postgrest-jwt.js';
import { BRAND_1_ID, ORG_1_ID } from '../shared/seed-ids.js';
import { resetPostgres } from './seed.js';

const POSTGREST_URL = `http://localhost:${process.env.IT_POSTGREST_PORT || '3300'}`;
const MARKET_QUEUE_URL = 'it-market-jobs';
const S3_BUCKET = 'it-prompt-imports';
const PROMISE_TOKEN = { promise_token: 'it-promise-token' };
const PROMISE_PAIR = 'SEMRUSH';
const JOB_TYPE = 'serenity-classify-prompts';
const IDEMPOTENCY_ENDPOINT = 'serenity-prompt-import';
const WORKSPACE_ID = 'workspace-a';
const PARENT_WORKSPACE_ID = 'parent-workspace-a';
const CALLER_ID = 'prompt-import-it@example.com';

const CSV = [
  'Prompt,Category,Topic,Tags,origin,intent',
  '"What is Adobe?","Brand","Products","Campaign > Q1; Priority","human","Commercial"',
].join('\n');

function PutObjectCommand(input) {
  this.input = input;
}

function DeleteObjectCommand(input) {
  this.input = input;
}

function createIntegrationDataAccess() {
  return createDataAccess({
    postgrestUrl: POSTGREST_URL,
    postgrestSchema: 'public',
    postgrestApiKey: POSTGREST_WRITER_JWT,
    region: 'us-east-1',
  }, {
    debug() {},
    info() {},
    warn() {},
    error() {},
  });
}

function createS3Transport() {
  const objects = new Map();
  const send = sinon.stub().callsFake(async (command) => {
    if (command instanceof PutObjectCommand) {
      objects.set(command.input.Key, {
        body: command.input.Body,
        bucket: command.input.Bucket,
        contentType: command.input.ContentType,
      });
      return {};
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(command.input.Key);
      return {};
    }
    throw new Error(`Unexpected S3 command: ${command?.constructor?.name}`);
  });
  return {
    objects,
    s3: {
      s3Client: { send },
      s3Bucket: S3_BUCKET,
      PutObjectCommand,
      DeleteObjectCommand,
    },
    send,
  };
}

function createContext(dataAccess, sendMessage, s3) {
  return {
    dataAccess,
    sqs: { sendMessage },
    s3,
    env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
    log: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
  };
}

function accept({
  context,
  idempotencyKey,
  input,
}) {
  return acceptPromptImport({
    context,
    orgId: ORG_1_ID,
    brandId: BRAND_1_ID,
    workspaceId: WORKSPACE_ID,
    parentWorkspaceId: PARENT_WORKSPACE_ID,
    authMode: 'subworkspace',
    callerId: CALLER_ID,
    originValue: 'human',
    idempotencyKey,
    promiseToken: PROMISE_TOKEN,
    promisePair: PROMISE_PAIR,
    input,
  });
}

async function selectRows(client, table, configure) {
  const query = configure(client.from(table).select('*'));
  const { data, error } = await query;
  if (error) {
    throw error;
  }
  return data;
}

function storageKey(idempotencyKey) {
  return createHash('sha256')
    .update(`${IDEMPOTENCY_ENDPOINT}:${idempotencyKey}`)
    .digest('base64url');
}

function manualInput(text) {
  return {
    kind: 'manual',
    prompts: [{
      text,
      geoTargetId: 2840,
      languageCode: 'en',
      tagIds: [],
    }],
  };
}

describe('Serenity prompt-import PostgreSQL idempotency', () => {
  beforeEach(async () => {
    await resetPostgres();
  });

  it('persists FAILED prompt-import evidence without credentials or a null ended_at', async () => {
    const dataAccess = createIntegrationDataAccess();
    const job = await dataAccess.AsyncJob.create({
      status: 'IN_PROGRESS',
      metadata: {
        jobType: JOB_TYPE,
        mode: 'promptImport',
        promiseToken: PROMISE_TOKEN,
        promisePair: PROMISE_PAIR,
      },
    });
    job.setStatus('FAILED');
    job.setError({ code: 'JOB_FAILED', message: 'Upstream failed' });

    const originalEndedAt = job.getEndedAt();
    await expect(persistTerminalWithoutCredentials(job, async () => {
      throw new Error('terminal save failed');
    })).to.be.rejectedWith('terminal save failed');
    expect(job.getEndedAt()).to.equal(originalEndedAt);
    expect(job.getMetadata().promiseToken).to.deep.equal(PROMISE_TOKEN);
    expect(job.getMetadata().promisePair).to.equal(PROMISE_PAIR);

    const tokenSource = await persistTerminalWithoutCredentials(job, () => job.save());

    const rows = await selectRows(
      dataAccess.services.postgrestClient,
      'async_jobs',
      (query) => query.eq('id', job.getId()),
    );
    expect(rows).to.have.lengthOf(1);
    expect(rows[0].status).to.equal('FAILED');
    expect(rows[0].ended_at).to.be.a('string');
    expect(Date.parse(rows[0].ended_at)).not.to.be.NaN;
    expect(rows[0].metadata).not.to.have.property('promiseToken');
    expect(rows[0].metadata).not.to.have.property('promisePair');
    expect(tokenSource).to.deep.equal({ promiseToken: PROMISE_TOKEN, promisePair: PROMISE_PAIR });
  });

  it('persists a CSV job and claim, replays it, and conflicts on different bytes', async () => {
    const dataAccess = createIntegrationDataAccess();
    const sendMessage = sinon.stub().resolves();
    const s3Transport = createS3Transport();
    const context = createContext(dataAccess, sendMessage, s3Transport.s3);
    const idempotencyKey = 'prompt-import-csv-it';
    const input = {
      kind: 'csv',
      csv: CSV,
      geoTargetId: 2840,
      languageCode: 'en',
    };

    const accepted = await accept({ context, idempotencyKey, input });

    expect(accepted).to.include({ jobType: 'promptImport', status: 'IN_PROGRESS' });
    expect(accepted.jobId).to.be.a('string');
    expect(Date.parse(accepted.acceptedAt)).not.to.be.NaN;
    expect(Date.parse(accepted.deadlineAt) - Date.parse(accepted.acceptedAt))
      .to.equal(15 * 60 * 1000);

    const expectedS3Key = `serenity/prompt-imports/${ORG_1_ID}/${accepted.jobId}.csv`;
    expect(s3Transport.objects.get(expectedS3Key)).to.deep.equal({
      body: CSV,
      bucket: S3_BUCKET,
      contentType: 'text/csv; charset=utf-8',
    });
    expect(sendMessage).to.have.been.calledOnceWithExactly(MARKET_QUEUE_URL, {
      jobId: accepted.jobId,
      type: JOB_TYPE,
    });

    const jobs = await selectRows(
      dataAccess.services.postgrestClient,
      'async_jobs',
      (query) => query.eq('id', accepted.jobId),
    );
    expect(jobs).to.have.lengthOf(1);
    expect(jobs[0]).to.include({ id: accepted.jobId, status: 'IN_PROGRESS' });
    expect(jobs[0].metadata).to.deep.include({
      mode: 'promptImport',
      brandId: BRAND_1_ID,
      orgId: ORG_1_ID,
      semrushWorkspaceId: WORKSPACE_ID,
      authMode: 'subworkspace',
      workspaceId: WORKSPACE_ID,
      parentWorkspaceId: PARENT_WORKSPACE_ID,
      callerId: CALLER_ID,
      originValue: 'human',
      jobId: accepted.jobId,
      acceptedAt: accepted.acceptedAt,
      deadlineAt: accepted.deadlineAt,
      input: {
        kind: 'csv',
        s3Key: expectedS3Key,
        geoTargetId: 2840,
        languageCode: 'en',
      },
      jobType: JOB_TYPE,
      promiseToken: PROMISE_TOKEN,
      promisePair: PROMISE_PAIR,
    });
    expect(jobs[0].metadata.requestHash).to.match(/^[A-Za-z0-9_-]{43}$/);

    const keys = await selectRows(
      dataAccess.services.postgrestClient,
      'idempotency_keys',
      (query) => query
        .eq('key', storageKey(idempotencyKey))
        .eq('organization_id', ORG_1_ID)
        .eq('endpoint', IDEMPOTENCY_ENDPOINT),
    );
    expect(keys).to.have.lengthOf(1);
    expect(keys[0]).to.include({
      key: storageKey(idempotencyKey),
      organization_id: ORG_1_ID,
      endpoint: IDEMPOTENCY_ENDPOINT,
      status: 'completed',
    });
    expect(keys[0].response).to.deep.equal({
      requestHash: jobs[0].metadata.requestHash,
      jobId: accepted.jobId,
    });
    expect(Date.parse(keys[0].expires_at)).to.be.greaterThan(Date.now());

    const replay = await accept({ context, idempotencyKey, input });
    expect(replay).to.deep.equal(accepted);
    expect(sendMessage).to.have.been.calledOnce;
    expect(s3Transport.send).to.have.been.calledOnce;
    expect(s3Transport.objects.get(expectedS3Key)?.body).to.equal(CSV);

    let conflict;
    try {
      await accept({
        context,
        idempotencyKey,
        input: {
          ...input,
          csv: 'prompt,category\nWhat is Acrobat?,Product',
        },
      });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).to.include({ status: 409 });
    expect(conflict.message).to.match(/reused with a different prompt import request/);
    expect(sendMessage).to.have.been.calledOnce;
    expect(s3Transport.send).to.have.been.calledOnce;
  });

  it('atomically replaces an expired claim and converges concurrent requests', async () => {
    const firstDataAccess = createIntegrationDataAccess();
    const secondDataAccess = createIntegrationDataAccess();
    const sendMessage = sinon.stub().callsFake(async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 20);
      });
    });
    const firstContext = createContext(firstDataAccess, sendMessage, createS3Transport().s3);
    const secondContext = createContext(secondDataAccess, sendMessage, createS3Transport().s3);
    const idempotencyKey = 'prompt-import-expiry-it';

    const original = await accept({
      context: firstContext,
      idempotencyKey,
      input: manualInput('What is Adobe?'),
    });
    const originalKeys = await selectRows(
      firstDataAccess.services.postgrestClient,
      'idempotency_keys',
      (query) => query
        .eq('key', storageKey(idempotencyKey))
        .eq('organization_id', ORG_1_ID)
        .eq('endpoint', IDEMPOTENCY_ENDPOINT),
    );
    expect(originalKeys).to.have.lengthOf(1);
    expect(originalKeys[0].response.jobId).to.equal(original.jobId);

    const { error: expiryError } = await firstDataAccess.services.postgrestClient
      .from('idempotency_keys')
      .update({ expires_at: '2000-01-01T00:00:00.000Z' })
      .eq('id', originalKeys[0].id)
      .eq('endpoint', IDEMPOTENCY_ENDPOINT);
    expect(expiryError).to.equal(null);

    const expiredKeys = await selectRows(
      firstDataAccess.services.postgrestClient,
      'idempotency_keys',
      (query) => query
        .eq('id', originalKeys[0].id)
        .eq('organization_id', ORG_1_ID)
        .eq('endpoint', IDEMPOTENCY_ENDPOINT),
    );
    expect(expiredKeys).to.have.lengthOf(1);
    expect(expiredKeys[0].id).to.equal(originalKeys[0].id);
    expect(Date.parse(expiredKeys[0].expires_at)).to.be.lessThan(Date.now());

    const replacementInput = manualInput('What is Acrobat?');
    const replacements = await Promise.all([
      accept({
        context: firstContext,
        idempotencyKey,
        input: replacementInput,
      }),
      accept({
        context: secondContext,
        idempotencyKey,
        input: replacementInput,
      }),
    ]);

    expect(replacements[1]).to.deep.equal(replacements[0]);
    expect(replacements[0].jobId).not.to.equal(original.jobId);
    expect(sendMessage).to.have.callCount(2);
    expect(sendMessage.secondCall.args).to.deep.equal([
      MARKET_QUEUE_URL,
      { jobId: replacements[0].jobId, type: JOB_TYPE },
    ]);

    const promptImportJobs = await selectRows(
      firstDataAccess.services.postgrestClient,
      'async_jobs',
      (query) => query
        .eq('metadata->>mode', 'promptImport')
        .eq('metadata->>orgId', ORG_1_ID),
    );
    expect(promptImportJobs.map(({ id }) => id).sort()).to.deep.equal([
      original.jobId,
      replacements[0].jobId,
    ].sort());
    const replacementJob = promptImportJobs.find(({ id }) => id === replacements[0].jobId);
    expect(replacementJob).to.include({ status: 'IN_PROGRESS' });
    expect(replacementJob.metadata.input).to.deep.equal(replacementInput);

    const replacementKeys = await selectRows(
      firstDataAccess.services.postgrestClient,
      'idempotency_keys',
      (query) => query
        .eq('key', storageKey(idempotencyKey))
        .eq('organization_id', ORG_1_ID)
        .eq('endpoint', IDEMPOTENCY_ENDPOINT),
    );
    expect(replacementKeys).to.have.lengthOf(1);
    expect(replacementKeys[0].id).not.to.equal(originalKeys[0].id);
    expect(replacementKeys[0]).to.include({
      organization_id: ORG_1_ID,
      endpoint: IDEMPOTENCY_ENDPOINT,
      status: 'completed',
    });
    expect(replacementKeys[0].response.jobId).to.equal(replacements[0].jobId);
    expect(Date.parse(replacementKeys[0].expires_at)).to.be.greaterThan(Date.now());

    const expiredRows = await selectRows(
      firstDataAccess.services.postgrestClient,
      'idempotency_keys',
      (query) => query.eq('id', originalKeys[0].id),
    );
    expect(expiredRows).to.deep.equal([]);
  });
});
