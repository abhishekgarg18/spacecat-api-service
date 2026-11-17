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
import { parse as parseCsv } from 'csv';
import esmock from 'esmock';
import sinon from 'sinon';

import { hasSameTagMatchKey } from '../../../src/support/serenity/tag-compatibility.js';
import { makeProvisioningTransportStubs } from './fixtures/tag-tree.js';

const ORG = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const BRAND = '11111111-2222-3333-4444-555555555555';
const WORKSPACE = '22222222-3333-4444-5555-666666666666';
const MARKET_QUEUE_URL = 'https://sqs.example/serenity-market-jobs';

function StubPutObjectCommand(input) {
  this.input = input;
}

function fakeLog() {
  return {
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub(),
  };
}

function makeIdempotencyEntry() {
  let status = 'processing';
  let response = {};
  return {
    getId: () => 'claim-1',
    getStatus: () => status,
    getResponse: () => response,
    setStatus(value) {
      status = value;
      return this;
    },
    setResponse(value) {
      response = value;
      return this;
    },
    save: sinon.stub().resolves(),
    remove: sinon.stub().resolves(),
  };
}

function makePersistenceBackedEntry(onPostReservationSave = async () => {}) {
  let localStatus = 'processing';
  let localResponse = {};
  let persistedStatus = 'processing';
  let persistedResponse = {};
  const save = sinon.stub().callsFake(async () => {
    if (save.callCount > 1) {
      await onPostReservationSave({
        status: localStatus,
        response: localResponse,
        attempt: save.callCount - 1,
      });
    }
    persistedStatus = localStatus;
    persistedResponse = { ...localResponse };
  });
  const entry = {
    getId: () => 'claim-completion',
    getStatus: () => localStatus,
    getResponse: () => localResponse,
    setStatus(value) {
      localStatus = value;
      return this;
    },
    setResponse(value) {
      localResponse = value;
      return this;
    },
    save,
    remove: sinon.stub().resolves(),
  };
  const persistedEntry = {
    getId: () => 'claim-completion',
    getStatus: () => persistedStatus,
    getResponse: () => persistedResponse,
    setStatus(value) {
      persistedStatus = value;
      return this;
    },
    setResponse(value) {
      persistedResponse = value;
      return this;
    },
    save: sinon.stub().resolves(),
  };
  return { entry, persistedEntry };
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function uniqueViolation() {
  return Object.assign(new Error('duplicate idempotency key'), { code: '23505' });
}

function makeExpiredKeyRace() {
  const firstCreatesFinished = deferred();
  const deletesFinished = deferred();
  const winnerAccepted = deferred();
  const winnerEntry = makeIdempotencyEntry();
  let activeEntry = null;
  let acceptedJob = null;
  let createAttempts = 0;
  let deleteAttempts = 0;

  const create = sinon.stub().callsFake(async ({ response }) => {
    createAttempts += 1;
    if (createAttempts <= 2) {
      if (createAttempts === 2) {
        firstCreatesFinished.resolve();
      }
      await firstCreatesFinished.promise;
      throw uniqueViolation();
    }
    if (createAttempts === 3) {
      winnerEntry.setResponse(response);
      activeEntry = winnerEntry;
      return winnerEntry;
    }
    await winnerAccepted.promise;
    throw uniqueViolation();
  });

  const deleteQuery = {
    delete() {
      return this;
    },
    eq() {
      return this;
    },
    lte: sinon.stub().callsFake(async () => {
      deleteAttempts += 1;
      if (deleteAttempts === 2) {
        deletesFinished.resolve();
      }
      await deletesFinished.promise;
      return { error: null };
    }),
  };

  const context = {
    log: fakeLog(),
    env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
    dataAccess: {
      IdempotencyKey: {
        findActiveKey: sinon.stub().callsFake(async () => activeEntry),
        create,
      },
      AsyncJob: {
        findById: sinon.stub().callsFake(async () => acceptedJob),
      },
      services: {
        postgrestClient: {
          from: sinon.stub().returns(deleteQuery),
        },
      },
    },
  };

  return {
    context,
    create,
    deleteExpired: deleteQuery.lte,
    acceptJob(args) {
      acceptedJob = {
        getId: () => args.jobId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => args.metadata,
      };
      winnerAccepted.resolve();
      return acceptedJob;
    },
  };
}

function manualImportRequest(context, prompts, idempotencyKey = 'expired-key') {
  return {
    context,
    orgId: ORG,
    brandId: BRAND,
    workspaceId: WORKSPACE,
    parentWorkspaceId: WORKSPACE,
    authMode: 'flat',
    callerId: 'user@example.com',
    originValue: 'human',
    idempotencyKey,
    promiseToken: { promise_token: 'promise-token' },
    promisePair: 'semrush',
    input: { kind: 'manual', prompts },
  };
}

function makeAcceptedJob(args) {
  return {
    getId: () => args.jobId,
    getStatus: () => 'IN_PROGRESS',
    getMetadata: () => ({ ...args.metadata, jobType: args.jobType }),
  };
}

function defaultManualImportRequest(context, idempotencyKey) {
  return manualImportRequest(context, [{
    text: 'What is Adobe?',
    geoTargetId: 2840,
    languageCode: 'en',
    tagIds: ['tag-1'],
  }], idempotencyKey);
}

describe('serenity prompt import support', () => {
  let createAndEnqueueJob;
  let acceptPromptImport;
  let parsePromptCsv;
  let deleteStoredCsv;
  let archiveFailedPromptImportCsv;

  beforeEach(async () => {
    createAndEnqueueJob = sinon.stub();
    ({
      acceptPromptImport,
      parsePromptCsv,
      deleteStoredCsv,
      archiveFailedPromptImportCsv,
    } = await esmock('../../../src/support/serenity/prompt-import.js', {
      '../../../src/support/serenity/async-job-runner.js': {
        createAndEnqueueJob,
      },
    }));
  });

  afterEach(() => sinon.restore());

  it('parses current and legacy CSV columns while ignoring export-only fields', async () => {
    const rows = await parsePromptCsv(
      [
        'Prompt,Category,Topic,Tags,origin,intent',
        '"What is Adobe?","Brand","Products","Campaign > Q1; Priority","human","Commercial"',
      ].join('\n'),
      2840,
      'en',
    );

    expect(rows).to.deep.equal([{
      rowNumber: 2,
      text: 'What is Adobe?',
      category: 'Brand',
      subcategory: 'Products',
      tags: 'Campaign > Q1; Priority',
      geoTargetId: 2840,
      languageCode: 'en',
      keepStoredTags: { category: false, subcategory: false, tag: false },
    }]);
  });

  it('leaves malformed row values for worker-owned row outcomes', async () => {
    const rows = await parsePromptCsv(
      'prompt,category,tags\n,category,Valid parent > intent',
      2840,
      'en',
    );

    expect(rows).to.deep.equal([{
      rowNumber: 2,
      text: '',
      category: 'category',
      subcategory: '',
      tags: 'Valid parent > intent',
      geoTargetId: 2840,
      languageCode: 'en',
      keepStoredTags: { category: false, subcategory: true, tag: false },
    }]);
  });

  it('accepts a prompt-only CSV and marks every absent tag column as kept', async () => {
    const rows = await parsePromptCsv('prompt\nWhat is Adobe?', 2840, 'en');

    expect(rows).to.deep.equal([{
      rowNumber: 2,
      text: 'What is Adobe?',
      category: '',
      subcategory: '',
      tags: '',
      geoTargetId: 2840,
      languageCode: 'en',
      keepStoredTags: { category: true, subcategory: true, tag: true },
    }]);
  });

  it('treats a present-but-blank column as stated, not kept', async () => {
    const [row] = await parsePromptCsv('prompt,category,subcategory\nWhat is Adobe?,,', 2840, 'en');

    expect(row.category).to.equal('');
    expect(row.keepStoredTags).to.deep.equal({ category: false, subcategory: false, tag: true });
  });

  it('rejects a CSV without the prompt header before durable work', async () => {
    for (const csv of [
      'category\nBrand',
    ]) {
      const findActiveKey = sinon.stub();
      const createIdempotencyKey = sinon.stub();
      const send = sinon.stub();
      const context = {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {
          IdempotencyKey: {
            findActiveKey,
            create: createIdempotencyKey,
          },
        },
        s3: {
          s3Client: { send },
          s3Bucket: 'bucket',
          PutObjectCommand: StubPutObjectCommand,
        },
      };

      let thrown;
      try {
        // eslint-disable-next-line no-await-in-loop
        await acceptPromptImport({
          context,
          orgId: ORG,
          brandId: BRAND,
          workspaceId: WORKSPACE,
          parentWorkspaceId: WORKSPACE,
          authMode: 'flat',
          callerId: 'user@example.com',
          originValue: 'human',
          idempotencyKey: 'missing-header',
          promiseToken: { promise_token: 'promise-token' },
          promisePair: 'semrush',
          input: {
            kind: 'csv', csv, geoTargetId: 2840, languageCode: 'en',
          },
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.include({ status: 400 });
      expect(thrown.message).to.equal('CSV is missing required header(s): prompt/Prompt');
      expect(findActiveKey).not.to.have.been.called;
      expect(createIdempotencyKey).not.to.have.been.called;
      expect(send).not.to.have.been.called;
    }
    expect(createAndEnqueueJob).not.to.have.been.called;
  });

  it('fails closed without the dedicated market queue before durable work', async () => {
    for (const input of [
      {
        kind: 'manual',
        prompts: [{
          text: 'What is Adobe?', geoTargetId: 2840, languageCode: 'en', tagIds: [],
        }],
      },
      {
        kind: 'csv',
        csv: 'prompt,category\nWhat is Adobe?,Brand',
        geoTargetId: 2840,
        languageCode: 'en',
      },
    ]) {
      const findActiveKey = sinon.stub();
      const createIdempotencyKey = sinon.stub();
      const send = sinon.stub();
      const context = {
        log: fakeLog(),
        env: {},
        dataAccess: {
          IdempotencyKey: {
            findActiveKey,
            create: createIdempotencyKey,
          },
        },
        s3: {
          s3Client: { send },
          s3Bucket: 'bucket',
          PutObjectCommand: StubPutObjectCommand,
        },
      };

      let thrown;
      try {
        // eslint-disable-next-line no-await-in-loop
        await acceptPromptImport({
          context,
          orgId: ORG,
          brandId: BRAND,
          workspaceId: WORKSPACE,
          parentWorkspaceId: WORKSPACE,
          authMode: 'flat',
          callerId: 'user@example.com',
          originValue: 'human',
          idempotencyKey: 'missing-queue',
          promiseToken: { promise_token: 'promise-token' },
          promisePair: 'semrush',
          input,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.include({
        status: 503,
        code: 'configurationError',
      });
      expect(thrown.message).to.equal('Prompt import is temporarily unavailable');
      expect(findActiveKey).not.to.have.been.called;
      expect(createIdempotencyKey).not.to.have.been.called;
      expect(send).not.to.have.been.called;
      expect(context.log.error).to.have.been.calledOnceWith(
        '[serenity-prompt-import] SERENITY_MARKET_JOBS_QUEUE_URL is not configured',
      );
    }
    expect(createAndEnqueueJob).not.to.have.been.called;
  });

  it('rejects CSV files above the enabled 3000-row cap', async () => {
    const csv = [
      'prompt,category',
      ...Array.from({ length: 3001 }, (_, index) => `prompt ${index},category`),
    ].join('\n');

    await expect(parsePromptCsv(csv, 2840, 'en'))
      .to.be.rejectedWith(/maximum of 3000 prompt rows/);
  });

  it('accepts exactly 3000 CSV prompt rows without losing the last record', async () => {
    const csv = [
      'prompt,category',
      ...Array.from({ length: 3000 }, (_, index) => `prompt ${index},category`),
    ].join('\n');

    const rows = await parsePromptCsv(csv, 2840, 'en');

    expect(rows).to.have.lengthOf(3000);
    expect(rows.at(-1)).to.include({ text: 'prompt 2999', rowNumber: 3001 });
  });

  it('stops parsing at row 3001 before malformed trailing input is read', async () => {
    const csv = [
      'prompt,category',
      ...Array.from({ length: 3001 }, (_, index) => `prompt ${index},category`),
      '"unterminated,category',
    ].join('\n');

    await expect(parsePromptCsv(csv, 2840, 'en'))
      .to.be.rejectedWith(/maximum of 3000 prompt rows/);
  });

  it('stops constructing records at the first row over the cap', async () => {
    let constructedRecords = 0;
    const { parsePromptCsv: parseWithInstrumentation } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        csv: {
          parse: (options) => {
            const onRecord = options.on_record;
            return parseCsv({
              ...options,
              on_record: (record, info) => {
                constructedRecords += 1;
                return onRecord ? onRecord(record, info) : record;
              },
            });
          },
        },
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
      },
    );
    const csv = [
      'prompt,category',
      ...Array.from({ length: 100_000 }, () => 'x,c'),
    ].join('\n');

    await expect(parseWithInstrumentation(csv, 2840, 'en'))
      .to.be.rejectedWith(/maximum of 3000 prompt rows/);
    expect(constructedRecords).to.equal(3001);
  });

  it('allows exactly 50 category, subcategory, and custom tag segments', async () => {
    const tags = [
      '',
      ...Array.from({ length: 48 }, (_, index) => `tag ${index}`),
      ' > ',
      '',
    ].join(';');
    const rows = await parsePromptCsv(
      `prompt,category,subcategory,tags\nquestion,category,subcategory,"${tags}"`,
      2840,
      'en',
    );

    expect(rows).to.have.lengthOf(1);
    expect(rows[0].tags).to.equal(tags);
  });

  it('allows 50 custom tag segments when the CSV has no category', async () => {
    const tags = Array.from({ length: 50 }, (_, index) => `tag ${index}`).join(';');
    const rows = await parsePromptCsv(`prompt,tags\nquestion,"${tags}"`, 2840, 'en');

    expect(rows).to.have.lengthOf(1);
    await expect(parsePromptCsv(`prompt,tags\nquestion,"${tags};one more"`, 2840, 'en'))
      .to.be.rejectedWith(/maximum of 50 prompt tags/);
  });

  it('rejects more than 50 taxonomy segments before storing or enqueueing CSV', async () => {
    const send = sinon.stub();
    const tags = Array.from({ length: 49 }, (_, index) => `tag ${index}`).join(';');
    const csv = `prompt,category,subcategory,tags\nquestion,category,subcategory,"${tags}"`;
    const context = {
      log: fakeLog(),
      dataAccess: {},
      s3: {
        s3Client: { send },
        s3Bucket: 'bucket',
        PutObjectCommand: StubPutObjectCommand,
      },
    };

    await expect(parsePromptCsv(csv, 2840, 'en'))
      .to.be.rejectedWith(/maximum of 50 prompt tags/);
    let thrown;
    try {
      await acceptPromptImport({
        context,
        orgId: ORG,
        brandId: BRAND,
        workspaceId: WORKSPACE,
        parentWorkspaceId: WORKSPACE,
        authMode: 'flat',
        callerId: 'user@example.com',
        originValue: 'human',
        promiseToken: { promise_token: 'promise-token' },
        promisePair: 'semrush',
        input: {
          kind: 'csv',
          csv,
          geoTargetId: 2840,
          languageCode: 'en',
        },
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.include({ status: 400 });
    expect(thrown.message).to.match(/maximum of 50 prompt tags/);
    expect(send).not.to.have.been.called;
    expect(createAndEnqueueJob).not.to.have.been.called;
  });

  describe('acceptance log scope', () => {
    function acceptanceContext() {
      return {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {},
        s3: {
          s3Client: { send: sinon.stub().resolves({}) },
          s3Bucket: 'bucket',
          PutObjectCommand: StubPutObjectCommand,
        },
      };
    }

    function acceptedFields(context) {
      const [, fields] = context.log.info.getCalls()
        .find((call) => call.args[0] === 'serenity prompt import accepted').args;
      return fields;
    }

    beforeEach(() => {
      createAndEnqueueJob.callsFake(async (ctx, args) => makeAcceptedJob(args));
    });

    it('logs every market and the row count of a manual batch', async () => {
      const context = acceptanceContext();

      await acceptPromptImport(manualImportRequest(context, [
        {
          text: 'private manual prompt', geoTargetId: 2250, languageCode: 'fr', tagIds: [],
        },
        {
          text: 'second private prompt', geoTargetId: 2036, languageCode: 'en', tagIds: [],
        },
      ], null));

      expect(acceptedFields(context)).to.include({
        inputKind: 'manual',
        rowsSubmitted: 2,
        markets: '2036/en,2250/fr',
        marketCount: 2,
        marketsTruncated: false,
      });
    });

    it('logs the market and parsed row count of a CSV import', async () => {
      const context = acceptanceContext();

      await acceptPromptImport({
        ...manualImportRequest(context, [], null),
        input: {
          kind: 'csv',
          csv: 'prompt\nfirst csv prompt\nsecond csv prompt',
          geoTargetId: 2344,
          languageCode: 'zh-hant',
        },
      });

      expect(acceptedFields(context)).to.include({
        inputKind: 'csv', rowsSubmitted: 2, markets: '2344/zh-hant', marketCount: 1,
      });
    });

    it('reports a numeric-string geoTargetId the same way the worker will', async () => {
      const context = acceptanceContext();

      await acceptPromptImport(manualImportRequest(context, [{
        text: 'string id prompt', geoTargetId: '2840', languageCode: 'en', tagIds: [],
      }], null));

      expect(acceptedFields(context)).to.include({ markets: '2840/en', marketCount: 1 });
    });

    it('never logs prompt text', async () => {
      const manual = acceptanceContext();
      const csv = acceptanceContext();

      await acceptPromptImport(manualImportRequest(manual, [{
        text: 'private manual prompt', geoTargetId: 2250, languageCode: 'fr', tagIds: [],
      }], null));
      await acceptPromptImport({
        ...manualImportRequest(csv, [], null),
        input: {
          kind: 'csv', csv: 'prompt\nprivate csv prompt', geoTargetId: 2344, languageCode: 'en',
        },
      });

      expect(JSON.stringify([acceptedFields(manual), acceptedFields(csv)]))
        .to.not.match(/private/);
    });
  });

  it('replays the original accepted job for the same idempotency key', async () => {
    const entry = makeIdempotencyEntry();
    let activeEntry = null;
    let acceptedJob = null;
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().callsFake(async () => activeEntry),
          create: sinon.stub().callsFake(async () => {
            activeEntry = entry;
            return entry;
          }),
        },
        AsyncJob: {
          findById: sinon.stub().callsFake(async () => acceptedJob),
        },
      },
    };
    createAndEnqueueJob.callsFake(async (ctx, args) => {
      acceptedJob = {
        getId: () => args.jobId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => args.metadata,
      };
      return acceptedJob;
    });
    const request = {
      context,
      orgId: ORG,
      brandId: BRAND,
      workspaceId: WORKSPACE,
      parentWorkspaceId: WORKSPACE,
      authMode: 'flat',
      callerId: 'user@example.com',
      originValue: 'human',
      idempotencyKey: 'manual-1',
      promiseToken: { promise_token: 'promise-token' },
      promisePair: 'semrush',
      input: {
        kind: 'manual',
        prompts: [{
          text: 'What is Adobe?',
          geoTargetId: 2840,
          languageCode: 'en',
          tagIds: ['tag-1'],
        }],
      },
    };

    const first = await acceptPromptImport(request);
    const replay = await acceptPromptImport(request);

    expect(replay).to.deep.equal(first);
    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(entry.getStatus()).to.equal('completed');
    expect(createAndEnqueueJob.firstCall.args[1].queueUrl).to.equal(MARKET_QUEUE_URL);
  });

  it('waits for a processing claim even when its job is already visible', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const enqueueStarted = deferred();
      const enqueueFinished = deferred();
      const entry = makeIdempotencyEntry();
      let activeEntry = null;
      let visibleJob = null;
      const findById = sinon.stub().callsFake(async () => visibleJob);
      const context = {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {
          IdempotencyKey: {
            findActiveKey: sinon.stub().callsFake(async () => activeEntry),
            create: sinon.stub().callsFake(async ({ response }) => {
              entry.setResponse(response);
              activeEntry = entry;
              return entry;
            }),
          },
          AsyncJob: { findById },
        },
      };
      createAndEnqueueJob.callsFake(async (ctx, args) => {
        visibleJob = makeAcceptedJob(args);
        enqueueStarted.resolve();
        await enqueueFinished.promise;
        return visibleJob;
      });
      const request = defaultManualImportRequest(context, 'processing-visible-job');

      const originalPending = acceptPromptImport(request);
      await enqueueStarted.promise;
      let replaySettled = false;
      const replayPending = acceptPromptImport(request).finally(() => {
        replaySettled = true;
      });
      await Promise.resolve();

      expect(replaySettled).to.equal(false);
      expect(findById).not.to.have.been.called;
      enqueueFinished.resolve();
      const original = await originalPending;
      await clock.tickAsync(100);
      const replay = await replayPending;

      expect(replay).to.deep.equal(original);
      expect(findById).to.have.been.calledOnceWith(visibleJob.getId());
      expect(createAndEnqueueJob).to.have.been.calledOnce;
      expect(entry.getStatus()).to.equal('completed');
    } finally {
      clock.restore();
    }
  });

  it('returns 409 for a visible provisional job without post-enqueue proof', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const entry = makeIdempotencyEntry();
      const provisionalJobId = '11111111-1111-4111-8111-111111111111';
      let activeEntry = null;
      let requestFingerprint;
      const findById = sinon.stub().resolves({
        getId: () => provisionalJobId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => ({
          jobType: 'serenity-classify-prompts',
          mode: 'promptImport',
          jobId: provisionalJobId,
          orgId: ORG,
          requestHash: requestFingerprint,
        }),
      });
      const findActiveKey = sinon.stub().callsFake(async () => activeEntry);
      const create = sinon.stub().callsFake(async ({ response }) => {
        requestFingerprint = response.requestHash;
        entry.setResponse({ ...response, jobId: provisionalJobId });
        activeEntry = entry;
        throw uniqueViolation();
      });
      const context = {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {
          IdempotencyKey: { findActiveKey, create },
          AsyncJob: { findById },
        },
      };
      const request = defaultManualImportRequest(context, 'processing-provisional-job');

      const pending = acceptPromptImport(request).catch((error) => error);
      await clock.runAllAsync();
      const conflict = await pending;

      expect(conflict).to.include({ status: 409 });
      expect(conflict.message).to.match(/still being accepted/);
      expect(findById).to.have.been.calledOnceWith(provisionalJobId);
      expect(createAndEnqueueJob).not.to.have.been.called;
    } finally {
      clock.restore();
    }
  });

  [
    {
      name: 'failed enqueue',
      status: 'FAILED',
      failureCode: 'ENQUEUE_FAILED',
      replayed: false,
    },
    {
      name: 'completed worker',
      status: 'COMPLETED',
      replayed: true,
    },
    {
      name: 'invalid worker lease',
      status: 'IN_PROGRESS',
      leaseExpiry: 'not-a-date',
      replayed: false,
    },
  ].forEach(({
    name, status, failureCode, leaseExpiry, replayed,
  }) => {
    it(`${name} ${replayed ? 'repairs' : 'does not repair'} a processing claim`, async () => {
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const entry = makeIdempotencyEntry();
        const jobId = '22222222-2222-4222-8222-222222222222';
        let activeEntry = null;
        let requestFingerprint;
        const job = {
          getId: () => jobId,
          getStatus: () => status,
          getError: () => (failureCode ? { code: failureCode } : null),
          getMetadata: () => ({
            jobType: 'serenity-classify-prompts',
            mode: 'promptImport',
            jobId,
            orgId: ORG,
            requestHash: requestFingerprint,
            ...(leaseExpiry ? { lease: { token: 'worker-lease', expiresAt: leaseExpiry } } : {}),
          }),
        };
        const findById = sinon.stub().resolves(job);
        const context = {
          log: fakeLog(),
          env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
          dataAccess: {
            IdempotencyKey: {
              findActiveKey: sinon.stub().callsFake(async () => activeEntry),
              create: sinon.stub().callsFake(async ({ response }) => {
                requestFingerprint = response.requestHash;
                entry.setResponse({ ...response, jobId });
                activeEntry = entry;
                throw uniqueViolation();
              }),
            },
            AsyncJob: { findById },
          },
        };
        const pending = acceptPromptImport(
          defaultManualImportRequest(context, `worker-proof-${name}`),
        ).catch((error) => error);
        await clock.runAllAsync();
        const outcome = await pending;

        if (replayed) {
          expect(outcome).to.include({ jobId, jobType: 'promptImport', status });
          expect(entry.getStatus()).to.equal('completed');
          expect(entry.save).to.have.been.calledOnce;
        } else {
          expect(outcome).to.include({ status: 409 });
          expect(entry.getStatus()).to.equal('processing');
          expect(entry.save).not.to.have.been.called;
        }
        expect(findById).to.have.been.calledOnceWith(jobId);
        expect(createAndEnqueueJob).not.to.have.been.called;
      } finally {
        clock.restore();
      }
    });
  });

  it('does not use an enqueue proof belonging to another organization', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const entry = makeIdempotencyEntry();
      const jobId = '22222222-2222-4222-8222-222222222222';
      let activeEntry = null;
      let requestFingerprint;
      const findById = sinon.stub().resolves({
        getId: () => jobId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => ({
          jobType: 'serenity-classify-prompts',
          mode: 'promptImport',
          jobId,
          orgId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          requestHash: requestFingerprint,
          lease: {
            token: 'worker-lease',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
      });
      const context = {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {
          IdempotencyKey: {
            findActiveKey: sinon.stub().callsFake(async () => activeEntry),
            create: sinon.stub().callsFake(async ({ response }) => {
              requestFingerprint = response.requestHash;
              entry.setResponse({ ...response, jobId, enqueueConfirmed: true });
              activeEntry = entry;
              throw uniqueViolation();
            }),
          },
          AsyncJob: { findById },
        },
      };

      const pending = acceptPromptImport(
        defaultManualImportRequest(context, 'cross-org-confirmation'),
      ).catch((error) => error);
      await clock.runAllAsync();
      const conflict = await pending;

      expect(conflict).to.include({ status: 409 });
      expect(entry.save).not.to.have.been.called;
      expect(createAndEnqueueJob).not.to.have.been.called;
    } finally {
      clock.restore();
    }
  });

  it('does not replay a visible job whose enqueue fails and lets the waiter reserve', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const firstEnqueueStarted = deferred();
      const failFirstEnqueue = deferred();
      const firstClaimReleased = deferred();
      const waiterSawClaim = deferred();
      const enqueueError = new Error('queue unavailable');
      let activeEntry = null;
      let visibleJob = null;
      let failedJobId;
      let successfulEnqueues = 0;
      const create = sinon.stub().callsFake(async ({ response }) => {
        if (activeEntry) {
          throw uniqueViolation();
        }
        const entry = makeIdempotencyEntry();
        entry.setResponse(response);
        entry.remove.callsFake(async () => {
          if (activeEntry === entry) {
            activeEntry = null;
          }
          firstClaimReleased.resolve();
        });
        activeEntry = entry;
        return entry;
      });
      const findById = sinon.stub().callsFake(async () => visibleJob);
      const findActiveKey = sinon.stub().callsFake(async () => {
        if (activeEntry && createAndEnqueueJob.callCount === 1) {
          waiterSawClaim.resolve();
        }
        return activeEntry;
      });
      const context = {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {
          IdempotencyKey: { findActiveKey, create },
          AsyncJob: { findById },
        },
      };
      createAndEnqueueJob.callsFake(async (ctx, args) => {
        const job = makeAcceptedJob(args);
        if (createAndEnqueueJob.callCount === 1) {
          visibleJob = job;
          firstEnqueueStarted.resolve();
          failedJobId = job.getId();
          await failFirstEnqueue.promise;
          visibleJob = null;
          throw enqueueError;
        }
        successfulEnqueues += 1;
        return job;
      });
      const request = defaultManualImportRequest(context, 'failed-enqueue-race');

      const firstPending = acceptPromptImport(request);
      await firstEnqueueStarted.promise;
      const secondPending = acceptPromptImport(request);
      const outcomesPending = Promise.allSettled([firstPending, secondPending]);
      await waiterSawClaim.promise;
      await Promise.resolve();

      expect(findById).not.to.have.been.called;
      failFirstEnqueue.resolve();
      await firstClaimReleased.promise;
      await clock.tickAsync(100);
      const outcomes = await outcomesPending;

      expect(outcomes[0].status).to.equal('rejected');
      expect(outcomes[0].reason).to.equal(enqueueError);
      expect(outcomes[1].status).to.equal('fulfilled');
      expect(outcomes[1].value).to.include({
        jobType: 'promptImport',
        status: 'IN_PROGRESS',
      });
      expect(outcomes[1].value.jobId).to.be.a('string');
      expect(outcomes[1].value.jobId).not.to.equal(failedJobId);
      expect(successfulEnqueues).to.equal(1);
      expect(createAndEnqueueJob).to.have.been.calledTwice;
      expect(findById).not.to.have.been.called;
      expect(activeEntry.getStatus()).to.equal('completed');
    } finally {
      clock.restore();
    }
  });

  it('removes a raced failed claim and reserves a fresh job without leaking 23505', async () => {
    const failedEntry = makeIdempotencyEntry();
    failedEntry.setStatus('failed');
    const replacementEntry = makeIdempotencyEntry();
    let activeEntry = null;
    failedEntry.remove.callsFake(async () => {
      activeEntry = null;
    });
    const create = sinon.stub().callsFake(async ({ response }) => {
      if (create.callCount === 1) {
        failedEntry.setResponse(response);
        activeEntry = failedEntry;
        throw uniqueViolation();
      }
      replacementEntry.setResponse(response);
      activeEntry = replacementEntry;
      return replacementEntry;
    });
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().callsFake(async () => activeEntry),
          create,
        },
      },
    };
    createAndEnqueueJob.callsFake(async (ctx, args) => makeAcceptedJob(args));

    const response = await acceptPromptImport(
      defaultManualImportRequest(context, 'failed-race'),
    );

    expect(response).to.include({ jobType: 'promptImport', status: 'IN_PROGRESS' });
    expect(response.jobId).to.be.a('string');
    expect(failedEntry.remove).to.have.been.calledOnce;
    expect(create).to.have.been.calledTwice;
    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(replacementEntry.getStatus()).to.equal('completed');
  });

  it('marks a claim failed when removal fails and lets a later retry reserve it', async () => {
    const enqueueError = new Error('queue unavailable');
    const removeError = new Error('delete unavailable');
    const firstEntry = makeIdempotencyEntry();
    const replacementEntry = makeIdempotencyEntry();
    let activeEntry = null;
    firstEntry.remove.onFirstCall().rejects(removeError);
    firstEntry.remove.onSecondCall().callsFake(async () => {
      activeEntry = null;
    });
    const create = sinon.stub().callsFake(async ({ response }) => {
      const entry = create.callCount === 1 ? firstEntry : replacementEntry;
      entry.setResponse(response);
      activeEntry = entry;
      return entry;
    });
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().callsFake(async () => activeEntry),
          create,
        },
      },
    };
    createAndEnqueueJob.onFirstCall().rejects(enqueueError);
    createAndEnqueueJob.onSecondCall().callsFake(async (ctx, args) => makeAcceptedJob(args));
    const request = defaultManualImportRequest(context, 'remove-fallback');

    const firstError = await acceptPromptImport(request).catch((error) => error);
    const retried = await acceptPromptImport(request);

    expect(firstError).to.equal(enqueueError);
    expect(firstEntry.getStatus()).to.equal('failed');
    expect(firstEntry.getResponse()).not.to.have.property('jobId');
    expect(firstEntry.remove).to.have.been.calledTwice;
    expect(firstEntry.save).to.have.been.calledTwice;
    expect(context.log.warn).to.have.been.calledWith(sinon.match(
      'Failed to remove idempotency record',
    ));
    expect(retried).to.include({ jobType: 'promptImport', status: 'IN_PROGRESS' });
    expect(retried.jobId).to.be.a('string');
    expect(create).to.have.been.calledTwice;
    expect(createAndEnqueueJob).to.have.been.calledTwice;
    expect(replacementEntry.getStatus()).to.equal('completed');
  });

  it('retries a transient claim completion failure and replays the accepted job', async () => {
    const completionError = new Error('database unavailable');
    const { entry, persistedEntry } = makePersistenceBackedEntry(async ({ status, attempt }) => {
      if (status === 'completed' && attempt === 2) {
        throw completionError;
      }
    });
    let activeEntry = null;
    let queuedJob = null;
    const findById = sinon.stub().callsFake(async () => queuedJob);
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().callsFake(async () => activeEntry),
          create: sinon.stub().callsFake(async ({ response }) => {
            entry.setResponse(response);
            activeEntry = persistedEntry;
            return entry;
          }),
        },
        AsyncJob: { findById },
      },
    };
    createAndEnqueueJob.callsFake(async (ctx, args) => {
      queuedJob = makeAcceptedJob(args);
      return queuedJob;
    });
    const request = defaultManualImportRequest(context, 'completion-save-retry');

    const accepted = await acceptPromptImport(request);
    const replay = await acceptPromptImport(request);

    expect(replay).to.deep.equal(accepted);
    expect(accepted.jobId).to.equal(queuedJob.getId());
    expect(entry.save).to.have.callCount(4);
    expect(findById).to.have.been.calledOnceWith(queuedJob.getId());
    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(context.log.error).not.to.have.been.called;
  });

  it('lets a matching race replay after a transient claim completion failure', async () => {
    const firstCompletionFailed = deferred();
    const { entry, persistedEntry } = makePersistenceBackedEntry(async ({ status, attempt }) => {
      if (status === 'completed' && attempt === 2) {
        firstCompletionFailed.resolve();
        throw new Error('database unavailable');
      }
    });
    let activeEntry = null;
    let queuedJob = null;
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().callsFake(async () => activeEntry),
          create: sinon.stub().callsFake(async ({ response }) => {
            entry.setResponse(response);
            activeEntry = persistedEntry;
            return entry;
          }),
        },
        AsyncJob: {
          findById: sinon.stub().callsFake(async () => queuedJob),
        },
      },
    };
    createAndEnqueueJob.callsFake(async (ctx, args) => {
      queuedJob = makeAcceptedJob(args);
      return queuedJob;
    });
    const request = defaultManualImportRequest(context, 'completion-save-race');

    const originalPending = acceptPromptImport(request);
    await firstCompletionFailed.promise;
    const replayPending = acceptPromptImport(request);
    const [accepted, replay] = await Promise.all([originalPending, replayPending]);

    expect(replay).to.deep.equal(accepted);
    expect(entry.save.callCount).to.be.oneOf([3, 4]);
    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(persistedEntry.save).to.have.been.calledOnce;
  });

  it('repairs and replays a confirmed enqueue after completion persistence recovers', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { entry, persistedEntry } = makePersistenceBackedEntry(async ({ status }) => {
        if (status === 'completed') {
          throw new Error('database unavailable');
        }
      });
      let activeEntry = null;
      let queuedJob = null;
      const findById = sinon.stub().callsFake(async () => queuedJob);
      const context = {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {
          IdempotencyKey: {
            findActiveKey: sinon.stub().callsFake(async () => activeEntry),
            create: sinon.stub().callsFake(async ({ response }) => {
              entry.setResponse(response);
              activeEntry = persistedEntry;
              return entry;
            }),
          },
          AsyncJob: { findById },
        },
      };
      createAndEnqueueJob.callsFake(async (ctx, args) => {
        queuedJob = makeAcceptedJob(args);
        return queuedJob;
      });
      const request = defaultManualImportRequest(context, 'completion-save-exhausted');

      const acceptancePending = acceptPromptImport(request).catch((error) => error);
      await clock.runAllAsync();
      const acceptanceError = await acceptancePending;
      expect(persistedEntry.getStatus()).to.equal('processing');
      expect(persistedEntry.getResponse()).to.include({
        jobId: queuedJob.getId(),
        enqueueConfirmed: true,
      });
      const replay = await acceptPromptImport(request);

      expect(acceptanceError).to.include({ status: 503 });
      expect(acceptanceError.message).to.match(/acceptance could not be confirmed/);
      expect(acceptanceError.message).not.to.include('database unavailable');
      expect(replay).to.include({
        jobId: queuedJob.getId(),
        jobType: 'promptImport',
        status: 'IN_PROGRESS',
      });
      expect(entry.save).to.have.callCount(5);
      expect(entry.remove).not.to.have.been.called;
      expect(persistedEntry.save).to.have.been.calledOnce;
      expect(persistedEntry.getStatus()).to.equal('completed');
      expect(persistedEntry.getResponse()).to.deep.equal({
        requestHash: queuedJob.getMetadata().requestHash,
        jobId: queuedJob.getId(),
      });
      expect(findById).to.have.been.calledOnceWith(queuedJob.getId());
      expect(createAndEnqueueJob).to.have.been.calledOnce;
      expect(context.log.error).to.have.been.calledOnceWith(sinon.match(
        'failed to durably complete its idempotency claim after 3 attempts',
      ));
    } finally {
      clock.restore();
    }
  });

  it('recovers an unconfirmed enqueue after worker consumption proves delivery', async () => {
    const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const { entry, persistedEntry } = makePersistenceBackedEntry(async ({ status, response }) => {
        if (status === 'processing' && response.enqueueConfirmed === true) {
          throw new Error('database unavailable');
        }
      });
      let activeEntry = null;
      let queuedJob = null;
      const findById = sinon.stub().callsFake(async () => queuedJob);
      const context = {
        log: fakeLog(),
        env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
        dataAccess: {
          IdempotencyKey: {
            findActiveKey: sinon.stub().callsFake(async () => activeEntry),
            create: sinon.stub().callsFake(async ({ response }) => {
              entry.setResponse(response);
              activeEntry = persistedEntry;
              return entry;
            }),
          },
          AsyncJob: { findById },
        },
      };
      createAndEnqueueJob.callsFake(async (ctx, args) => {
        queuedJob = makeAcceptedJob(args);
        return queuedJob;
      });
      const request = defaultManualImportRequest(context, 'enqueue-proof-save-exhausted');

      const acceptancePending = acceptPromptImport(request).catch((error) => error);
      await clock.runAllAsync();
      const acceptanceError = await acceptancePending;
      const metadata = queuedJob.getMetadata();
      queuedJob = {
        ...queuedJob,
        getMetadata: () => ({
          ...metadata,
          lease: {
            token: 'worker-lease',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
      };
      const replayPending = acceptPromptImport(request);
      await clock.runAllAsync();
      const replay = await replayPending;

      expect(acceptanceError).to.include({ status: 503 });
      expect(persistedEntry.getResponse()).not.to.have.property('enqueueConfirmed');
      expect(replay).to.include({
        jobId: queuedJob.getId(),
        jobType: 'promptImport',
        status: 'IN_PROGRESS',
      });
      expect(entry.save).to.have.callCount(4);
      expect(entry.remove).not.to.have.been.called;
      expect(persistedEntry.save).to.have.been.calledOnce;
      expect(findById).to.have.been.calledOnceWith(queuedJob.getId());
      expect(createAndEnqueueJob).to.have.been.calledOnce;
    } finally {
      clock.restore();
    }
  });

  it('replays the winner when concurrent matching requests replace an expired key', async () => {
    const race = makeExpiredKeyRace();
    createAndEnqueueJob.callsFake(async (ctx, args) => race.acceptJob(args));
    const request = manualImportRequest(race.context, [{
      text: 'What is Adobe?',
      geoTargetId: 2840,
      languageCode: 'en',
      tagIds: ['tag-1'],
    }]);

    const [first, second] = await Promise.all([
      acceptPromptImport(request),
      acceptPromptImport(request),
    ]);

    expect(second).to.deep.equal(first);
    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(race.create).to.have.callCount(4);
    expect(race.deleteExpired).to.have.been.calledTwice;
  });

  it('returns a conflict when concurrent different requests replace an expired key', async () => {
    const race = makeExpiredKeyRace();
    createAndEnqueueJob.callsFake(async (ctx, args) => race.acceptJob(args));
    const firstRequest = manualImportRequest(race.context, [{
      text: 'What is Adobe?',
      geoTargetId: 2840,
      languageCode: 'en',
      tagIds: ['tag-1'],
    }]);
    const secondRequest = manualImportRequest(race.context, [{
      text: 'What is Acrobat?',
      geoTargetId: 2840,
      languageCode: 'en',
      tagIds: ['tag-2'],
    }]);

    const results = await Promise.allSettled([
      acceptPromptImport(firstRequest),
      acceptPromptImport(secondRequest),
    ]);
    const accepted = results.filter(({ status }) => status === 'fulfilled');
    const rejected = results.filter(({ status }) => status === 'rejected');

    expect(accepted).to.have.lengthOf(1);
    expect(rejected).to.have.lengthOf(1);
    expect(rejected[0].reason).to.include({ status: 409 });
    expect(rejected[0].reason.message)
      .to.match(/reused with a different prompt import request/);
    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(race.create).to.have.callCount(4);
    expect(race.deleteExpired).to.have.been.calledTwice;
  });

  it('returns a controlled conflict when the retry winner is not yet visible', async () => {
    const deleteQuery = {
      delete() {
        return this;
      },
      eq() {
        return this;
      },
      lte: sinon.stub().resolves({ error: null }),
    };
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().resolves(null),
          create: sinon.stub().rejects(uniqueViolation()),
        },
        services: {
          postgrestClient: {
            from: sinon.stub().returns(deleteQuery),
          },
        },
      },
    };
    const request = manualImportRequest(context, [{
      text: 'What is Adobe?',
      geoTargetId: 2840,
      languageCode: 'en',
      tagIds: [],
    }]);

    let conflict;
    try {
      await acceptPromptImport(request);
    } catch (error) {
      conflict = error;
    }

    expect(conflict).to.include({ status: 409 });
    expect(conflict.message).to.match(/still being accepted/);
    expect(createAndEnqueueJob).not.to.have.been.called;
  });

  it('preserves a non-unique error from the retry after deleting an expired key', async () => {
    const retryError = new Error('database unavailable');
    const create = sinon.stub();
    create.onFirstCall().rejects(uniqueViolation());
    create.onSecondCall().rejects(retryError);
    const deleteQuery = {
      delete() {
        return this;
      },
      eq() {
        return this;
      },
      lte: sinon.stub().resolves({ error: null }),
    };
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().resolves(null),
          create,
        },
        services: {
          postgrestClient: {
            from: sinon.stub().returns(deleteQuery),
          },
        },
      },
    };
    const request = manualImportRequest(context, [{
      text: 'What is Adobe?',
      geoTargetId: 2840,
      languageCode: 'en',
      tagIds: [],
    }]);

    let thrown;
    try {
      await acceptPromptImport(request);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.equal(retryError);
    expect(createAndEnqueueJob).not.to.have.been.called;
  });

  it('rejects reuse of a CSV idempotency key when the file bytes differ', async () => {
    function PutObjectCommand(input) {
      this.input = input;
    }
    function DeleteObjectCommand(input) {
      this.input = input;
    }
    const entry = makeIdempotencyEntry();
    const send = sinon.stub().resolves();
    let activeEntry = null;
    let acceptedJob = null;
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().callsFake(async () => activeEntry),
          create: sinon.stub().callsFake(async () => {
            activeEntry = entry;
            return entry;
          }),
        },
        AsyncJob: {
          findById: sinon.stub().callsFake(async () => acceptedJob),
        },
      },
      s3: {
        s3Client: { send },
        s3Bucket: 'bucket',
        PutObjectCommand,
        DeleteObjectCommand,
      },
    };
    createAndEnqueueJob.callsFake(async (ctx, args) => {
      acceptedJob = {
        getId: () => args.jobId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => args.metadata,
      };
      return acceptedJob;
    });
    const request = {
      context,
      orgId: ORG,
      brandId: BRAND,
      workspaceId: WORKSPACE,
      parentWorkspaceId: WORKSPACE,
      authMode: 'flat',
      callerId: 'user@example.com',
      originValue: 'human',
      idempotencyKey: 'csv-1',
      promiseToken: { promise_token: 'promise-token' },
      promisePair: 'semrush',
      input: {
        kind: 'csv',
        csv: 'prompt,category\nWhat is Adobe?,Brand',
        geoTargetId: 2840,
        languageCode: 'en',
      },
    };

    await acceptPromptImport(request);
    await expect(acceptPromptImport({
      ...request,
      input: {
        ...request.input,
        csv: 'prompt,category\nWhat is Acrobat?,Product',
      },
    })).to.be.rejectedWith(/reused with a different prompt import request/);

    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(send).to.have.been.calledOnce;
    expect(createAndEnqueueJob.firstCall.args[1].queueUrl).to.equal(MARKET_QUEUE_URL);
  });

  it('stores the semrushProjectId of a CSV import and keys idempotency on it (WP 1 §3.5)', async () => {
    function PutObjectCommand(input) {
      this.input = input;
    }
    function DeleteObjectCommand(input) {
      this.input = input;
    }
    const entry = makeIdempotencyEntry();
    const send = sinon.stub().resolves();
    let activeEntry = null;
    let acceptedJob = null;
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {
        IdempotencyKey: {
          findActiveKey: sinon.stub().callsFake(async () => activeEntry),
          create: sinon.stub().callsFake(async () => {
            activeEntry = entry;
            return entry;
          }),
        },
        AsyncJob: {
          findById: sinon.stub().callsFake(async () => acceptedJob),
        },
      },
      s3: {
        s3Client: { send },
        s3Bucket: 'bucket',
        PutObjectCommand,
        DeleteObjectCommand,
      },
    };
    createAndEnqueueJob.callsFake(async (ctx, args) => {
      acceptedJob = {
        getId: () => args.jobId,
        getStatus: () => 'IN_PROGRESS',
        getMetadata: () => args.metadata,
      };
      return acceptedJob;
    });
    const request = {
      context,
      orgId: ORG,
      brandId: BRAND,
      workspaceId: WORKSPACE,
      parentWorkspaceId: WORKSPACE,
      authMode: 'flat',
      callerId: 'user@example.com',
      originValue: 'human',
      idempotencyKey: 'csv-1',
      promiseToken: { promise_token: 'promise-token' },
      promisePair: 'semrush',
      input: {
        kind: 'csv',
        csv: 'prompt,category\nWhat is Adobe?,Brand',
        geoTargetId: 2840,
        languageCode: 'en',
        semrushProjectId: 'project-a',
      },
    };

    await acceptPromptImport(request);
    await expect(acceptPromptImport({
      ...request,
      input: {
        ...request.input,
        semrushProjectId: 'project-b',
      },
    })).to.be.rejectedWith(/reused with a different prompt import request/);

    expect(createAndEnqueueJob).to.have.been.calledOnce;
    expect(createAndEnqueueJob.firstCall.args[1].metadata.input).to.include({
      kind: 'csv', geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'project-a',
    });
  });

  it('resolves CSV categories, subcategories, and tag paths to persisted ids', async () => {
    const ensureDimensionRoots = sinon.stub().resolves(new Map([
      ['category', 'category-root'],
      ['tag', 'tag-root'],
    ]));
    const ids = new Map([
      ['category-root:Brand', 'category-brand'],
      ['category-brand:Products', 'subcategory-products'],
      ['tag-root:Campaign', 'tag-campaign'],
      ['tag-campaign:Q1', 'tag-campaign-q1'],
      ['tag-root:Priority', 'tag-priority'],
    ]);
    const ensureChildren = sinon.stub().callsFake(
      async (transport, workspaceId, projectId, parentId, names) => ({
        byName: new Map(names.map((name) => [name, ids.get(`${parentId}:${name}`)])),
      }),
    );
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );
    const deadline = Date.now() + 60_000;

    const tagIds = await resolveCsvPromptTags(
      {},
      WORKSPACE,
      'project-1',
      {
        category: 'Brand',
        subcategory: 'Products',
        tags: 'Campaign > Q1; Priority',
      },
      fakeLog(),
      deadline,
    );

    expect(tagIds).to.deep.equal([
      'category-brand',
      'subcategory-products',
      'tag-campaign-q1',
      'tag-priority',
    ]);
    expect(ensureChildren).to.have.callCount(5);
    for (const call of ensureChildren.getCalls()) {
      expect(call.args.at(-1)).to.deep.equal({
        retryServiceUnavailableOnce: true,
        deadline,
        matchEquivalentName: hasSameTagMatchKey,
      });
    }
  });

  describe('CSV tag dedupe (LLMO-8979)', () => {
    const ROOTS = new Map([['category', 'category-root'], ['tag', 'tag-root']]);
    const sibling = (id, name) => ({
      id, name, parent_id: 'category-root', children_count: 0,
    });
    const loadWith = (ensureChildren) => esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots: sinon.stub().resolves(ROOTS),
          ...(ensureChildren ? { ensureChildren } : {}),
        },
      },
    );
    const row = (fields) => ({
      rowNumber: 2, category: '', subcategory: '', tags: '', ...fields,
    });

    it('creates one tag for concurrent rows whose names differ only by case', async () => {
      const ensureChildren = sinon.stub().callsFake(
        async (transport, workspaceId, projectId, parentId, names) => {
          await new Promise((resolve) => {
            setImmediate(resolve);
          });
          return { byName: new Map(names.map((name) => [name, `${parentId}:${name}`])) };
        },
      );
      const { resolveCsvPromptTags } = await loadWith(ensureChildren);
      const rootsByProject = new Map();
      const levelCache = new Map();
      const deadline = Date.now() + 60_000;

      const results = await Promise.all([
        resolveCsvPromptTags({}, WORKSPACE, 'project-1', row({ category: 'Academic Research', tags: 'Region > EMEA' }), fakeLog(), deadline, rootsByProject, levelCache),
        resolveCsvPromptTags({}, WORKSPACE, 'project-1', row({ category: 'academic research', tags: 'region > emea' }), fakeLog(), deadline, rootsByProject, levelCache),
      ]);

      expect(results[0]).to.deep.equal(results[1]);
      expect(results[0]).to.deep.equal([
        'category-root:Academic Research',
        'tag-root:Region:EMEA',
      ]);
      expect(ensureChildren).to.have.callCount(3);
    });

    it('keeps names that only normalize alike as separate tags', async () => {
      const { listProjectTags, createProjectTags } = makeProvisioningTransportStubs();
      listProjectTags.levels['category-root'] = [sibling('colon', 'Running:Shoes')];
      const { resolveCsvPromptTags } = await loadWith();

      const tagIds = await resolveCsvPromptTags(
        { listProjectTags, createProjectTags },
        WORKSPACE,
        'project-colon',
        row({ category: 'Running Shoes' }),
        fakeLog(),
        Date.now() + 60_000,
      );

      expect(tagIds).to.deep.equal(['created:category-root:Running Shoes']);
      expect(createProjectTags).to.have.been.calledOnce;
    });

    it('refuses a row that names one of two existing case twins', async () => {
      const { listProjectTags, createProjectTags } = makeProvisioningTransportStubs();
      listProjectTags.levels['category-root'] = [
        sibling('upper', 'Academic Research'),
        sibling('lower', 'Academic research'),
      ];
      const { resolveCsvPromptTags } = await loadWith();

      let thrown;
      try {
        await resolveCsvPromptTags(
          { listProjectTags, createProjectTags },
          WORKSPACE,
          'project-twins',
          row({ category: 'Academic research' }),
          fakeLog(),
          Date.now() + 60_000,
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.include({ status: 409 });
      expect(thrown.message).to.match(/multiple sibling tags match "Academic research"/);
      expect(createProjectTags).to.not.have.been.called;
    });

    it('drops a failed level from the shared cache so a later row retries it', async () => {
      const unavailable = Object.assign(new Error('unavailable'), { status: 503 });
      const ensureChildren = sinon.stub();
      ensureChildren.onFirstCall().rejects(unavailable);
      ensureChildren.onSecondCall().resolves({ byName: new Map([['Brand', 'category-brand']]) });
      const { resolveCsvPromptTags } = await loadWith(ensureChildren);
      const levelCache = new Map();
      const resolve = () => resolveCsvPromptTags(
        {},
        WORKSPACE,
        'project-1',
        row({ category: 'Brand' }),
        fakeLog(),
        Date.now() + 60_000,
        new Map(),
        levelCache,
      );

      let thrown;
      try {
        await resolve();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).to.equal(unavailable);
      expect(levelCache.size).to.equal(0);
      expect(await resolve()).to.deep.equal(['category-brand']);
      expect(ensureChildren).to.have.been.calledTwice;
    });

    it('names the level when a created tag cannot be read back', async () => {
      const { resolveCsvPromptTags } = await loadWith(
        sinon.stub().resolves({ byName: new Map() }),
      );

      let thrown;
      try {
        await resolveCsvPromptTags(
          {},
          WORKSPACE,
          'project-1',
          row({ category: 'Brand' }),
          fakeLog(),
          Date.now() + 60_000,
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown.message).to.equal('Category "Brand" was not readable after creation');
    });
  });

  it('resolves a row with no category and no tags to no ids without touching taxonomy', async () => {
    const ensureDimensionRoots = sinon.stub();
    const ensureChildren = sinon.stub();
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );

    const tagIds = await resolveCsvPromptTags(
      {},
      WORKSPACE,
      'project-1',
      {
        rowNumber: 2, category: '', subcategory: '', tags: '',
      },
      fakeLog(),
      Date.now() + 60_000,
    );

    expect(tagIds).to.deep.equal([]);
    expect(ensureDimensionRoots).not.to.have.been.called;
    expect(ensureChildren).not.to.have.been.called;
  });

  it('resolves custom tags for a row with no category', async () => {
    const ensureDimensionRoots = sinon.stub().resolves(new Map([['tag', 'tag-root']]));
    const ensureChildren = sinon.stub().callsFake(
      async (transport, workspaceId, projectId, parentId, names) => ({
        byName: new Map(names.map((name) => [name, `${parentId}:${name}`])),
      }),
    );
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );

    const tagIds = await resolveCsvPromptTags(
      {},
      WORKSPACE,
      'project-1',
      {
        rowNumber: 2, category: '', subcategory: '', tags: 'Priority',
      },
      fakeLog(),
      Date.now() + 60_000,
    );

    expect(tagIds).to.deep.equal(['tag-root:Priority']);
  });

  it('fails only the dimension whose root is unavailable', async () => {
    const ensureChildren = sinon.stub().callsFake(
      async (transport, workspaceId, projectId, parentId, names) => ({
        byName: new Map(names.map((name) => [name, `${parentId}:${name}`])),
      }),
    );
    const load = (roots) => esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots: sinon.stub().resolves(new Map(roots)),
          ensureChildren,
        },
      },
    );
    const resolve = (mod, row) => mod.resolveCsvPromptTags(
      {},
      WORKSPACE,
      'project-1',
      {
        rowNumber: 2, category: '', subcategory: '', tags: '', ...row,
      },
      fakeLog(),
      Date.now() + 60_000,
    );

    const noCategoryRoot = await load([['tag', 'tag-root']]);
    await expect(resolve(noCategoryRoot, { category: 'Brand' }))
      .to.be.rejectedWith('Required prompt tag roots are unavailable');
    expect(await resolve(noCategoryRoot, { tags: 'Priority' })).to.deep.equal(['tag-root:Priority']);

    const noTagRoot = await load([['category', 'category-root']]);
    await expect(resolve(noTagRoot, { tags: 'Priority' }))
      .to.be.rejectedWith('Required prompt tag roots are unavailable');
    expect(await resolve(noTagRoot, { category: 'Brand' })).to.deep.equal(['category-root:Brand']);
  });

  it('rejects a subcategory without a category before creating taxonomy tags', async () => {
    const ensureDimensionRoots = sinon.stub();
    const ensureChildren = sinon.stub();
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );

    for (const tags of ['Priority', '']) {
      let thrown;
      try {
        // eslint-disable-next-line no-await-in-loop
        await resolveCsvPromptTags(
          {},
          WORKSPACE,
          'project-1',
          {
            rowNumber: 2, category: '', subcategory: 'Products', tags,
          },
          fakeLog(),
          Date.now() + 60_000,
        );
      } catch (error) {
        thrown = error;
      }

      expect(thrown).to.include({ status: 400 });
      expect(thrown.message).to.match(/subcategory requires a category/);
    }
    expect(ensureDimensionRoots).not.to.have.been.called;
    expect(ensureChildren).not.to.have.been.called;
  });

  it('rejects an overlong tag path before creating taxonomy tags', async () => {
    const ensureDimensionRoots = sinon.stub();
    const ensureChildren = sinon.stub();
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );
    const tags = Array.from({ length: 50 }, (_, index) => `segment ${index}`).join(' > ');

    let thrown;
    try {
      await resolveCsvPromptTags(
        {},
        WORKSPACE,
        'project-1',
        {
          rowNumber: 2, category: 'Brand', subcategory: '', tags,
        },
        fakeLog(),
        Date.now() + 60_000,
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.include({ status: 400 });
    expect(thrown.message).to.match(/maximum of 50 prompt tags/);
    expect(ensureDimensionRoots).not.to.have.been.called;
    expect(ensureChildren).not.to.have.been.called;
  });

  it('validates every tag segment before creating roots or earlier path tags', async () => {
    const ensureDimensionRoots = sinon.stub();
    const ensureChildren = sinon.stub();
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );

    let thrown;
    try {
      await resolveCsvPromptTags(
        {},
        WORKSPACE,
        'project-1',
        {
          rowNumber: 2,
          category: 'Brand',
          subcategory: 'Products',
          tags: 'Valid parent > intent',
        },
        fakeLog(),
        Date.now() + 60_000,
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.include({ status: 400 });
    expect(thrown.message).to.match(/tag uses a reserved tag name/);
    expect(ensureDimensionRoots).not.to.have.been.called;
    expect(ensureChildren).not.to.have.been.called;
  });

  it('reuses one root lookup across successive distinct tag creates for a project', async () => {
    const ensureDimensionRoots = sinon.stub().resolves(new Map([
      ['category', 'category-root'],
      ['tag', 'tag-root'],
    ]));
    const ensureChildren = sinon.stub().callsFake(
      async (transport, workspaceId, projectId, parentId, names) => ({
        byName: new Map(names.map((name) => [name, `${parentId}:${name}`])),
      }),
    );
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );
    const rootsByProject = new Map();
    const deadline = Date.now() + 60_000;

    const first = await resolveCsvPromptTags(
      {},
      WORKSPACE,
      'project-1',
      { category: 'Brand', subcategory: '', tags: 'First' },
      fakeLog(),
      deadline,
      rootsByProject,
    );
    const second = await resolveCsvPromptTags(
      {},
      WORKSPACE,
      'project-1',
      { category: 'Brand', subcategory: '', tags: 'Second' },
      fakeLog(),
      deadline,
      rootsByProject,
    );

    expect(first).to.deep.equal(['category-root:Brand', 'tag-root:First']);
    expect(second).to.deep.equal(['category-root:Brand', 'tag-root:Second']);
    expect(ensureDimensionRoots).to.have.been.calledOnce;
    expect(ensureChildren).to.have.callCount(4);
  });

  it('evicts a rejected root lookup so the next row can retry', async () => {
    const rootFailure = new Error('root lookup failed');
    const ensureDimensionRoots = sinon.stub();
    ensureDimensionRoots.onFirstCall().rejects(rootFailure);
    ensureDimensionRoots.onSecondCall().resolves(new Map([
      ['category', 'category-root'],
      ['tag', 'tag-root'],
    ]));
    const ensureChildren = sinon.stub().callsFake(
      async (transport, workspaceId, projectId, parentId, names) => ({
        byName: new Map(names.map((name) => [name, `${parentId}:${name}`])),
      }),
    );
    const { resolveCsvPromptTags } = await esmock(
      '../../../src/support/serenity/prompt-import.js',
      {
        '../../../src/support/serenity/async-job-runner.js': {
          createAndEnqueueJob,
        },
        '../../../src/support/serenity/tag-tree.js': {
          ensureDimensionRoots,
          ensureChildren,
        },
      },
    );
    const rootsByProject = new Map();
    const args = [
      {},
      WORKSPACE,
      'project-1',
      { category: 'Brand', subcategory: '', tags: '' },
      fakeLog(),
      Date.now() + 60_000,
      rootsByProject,
    ];

    await expect(resolveCsvPromptTags(...args)).to.be.rejectedWith(/root lookup failed/);
    expect(rootsByProject).to.be.empty;
    expect(await resolveCsvPromptTags(...args)).to.deep.equal(['category-root:Brand']);
    expect(ensureDimensionRoots).to.have.been.calledTwice;
  });

  it('warns when a stored CSV cannot be cleaned up because S3 is unavailable', async () => {
    const log = fakeLog();
    await deleteStoredCsv({ log }, 'serenity/prompt-imports/org/import.csv');

    expect(log.warn).to.have.been.calledOnceWith(
      '[serenity-prompt-import] Cannot delete stored CSV: S3 cleanup is not configured',
      { key: 'serenity/prompt-imports/org/import.csv' },
    );
  });

  it('copies a failed CSV to a deterministic key and reuses the existing archive on retry', async () => {
    function HeadObjectCommand(input) {
      this.input = input;
    }
    function CopyObjectCommand(input) {
      this.input = input;
    }
    const notFound = Object.assign(new Error('not found'), {
      name: 'NotFound', $metadata: { httpStatusCode: 404 },
    });
    const send = sinon.stub();
    send.onFirstCall().rejects(notFound);
    send.onSecondCall().resolves({});
    send.onThirdCall().resolves({});
    const context = {
      s3: {
        s3Client: { send },
        s3Bucket: 'private-bucket',
        HeadObjectCommand,
        CopyObjectCommand,
      },
    };
    const params = {
      sourceKey: 'serenity/prompt-imports/org/job.csv',
      orgId: ORG,
      brandId: BRAND,
      jobId: 'job-123',
    };

    const first = await archiveFailedPromptImportCsv(context, params);
    const second = await archiveFailedPromptImportCsv(context, params);

    expect(first).to.deep.equal({
      bucket: 'private-bucket',
      key: `serenity/failed-prompt-imports/${ORG}/${BRAND}/job-123.csv`,
    });
    expect(second).to.deep.equal(first);
    expect(send).to.have.been.calledThrice;
    expect(send.secondCall.args[0]).to.be.instanceOf(CopyObjectCommand);
    expect(send.secondCall.args[0].input).to.include({
      Bucket: 'private-bucket',
      Key: first.key,
      CopySource: 'private-bucket/serenity/prompt-imports/org/job.csv',
    });
    expect(send.firstCall.args[1]?.abortSignal).to.be.an.instanceOf(AbortSignal);
    expect(send.secondCall.args[1]?.abortSignal).to.be.an.instanceOf(AbortSignal);
    expect(send.thirdCall.args[0]).to.be.instanceOf(HeadObjectCommand);
  });

  it('copies when HeadObject fails with NoSuchKey or a 404 with an unrecognised error name', async () => {
    function HeadObjectCommand(input) {
      this.input = input;
    }
    function CopyObjectCommand(input) {
      this.input = input;
    }
    const send = sinon.stub();
    send.onCall(0).rejects(Object.assign(new Error('no such key'), { Code: 'NoSuchKey' }));
    send.onCall(1).resolves({});
    send.onCall(2).rejects(Object.assign(new Error('missing'), {
      name: 'UnknownNotFound',
      $metadata: { httpStatusCode: 404 },
    }));
    send.onCall(3).resolves({});
    const context = {
      s3: {
        s3Client: { send },
        s3Bucket: 'private-bucket',
        HeadObjectCommand,
        CopyObjectCommand,
      },
    };
    const params = {
      sourceKey: 'serenity/prompt-imports/org/job.csv',
      orgId: ORG,
      brandId: BRAND,
      jobId: 'job-123',
    };

    await archiveFailedPromptImportCsv(context, params);
    await archiveFailedPromptImportCsv(context, { ...params, jobId: 'job-456' });

    expect(send).to.have.callCount(4);
    expect(send.getCall(1).args[0]).to.be.instanceOf(CopyObjectCommand);
    expect(send.getCall(3).args[0]).to.be.instanceOf(CopyObjectCommand);
  });

  it('throws coded errors for missing identifiers, missing S3 config, or CopyObject rejection', async () => {
    function HeadObjectCommand(input) {
      this.input = input;
    }
    function CopyObjectCommand(input) {
      this.input = input;
    }
    await expect(archiveFailedPromptImportCsv({}, {
      sourceKey: '', orgId: ORG, brandId: BRAND, jobId: 'job-123',
    })).to.be.rejectedWith('Prompt-import archive requires tenant, brand, job, and source identifiers')
      .that.eventually.includes({ code: 'MISSING_ARCHIVE_IDENTIFIERS' });

    await expect(archiveFailedPromptImportCsv({ s3: {} }, {
      sourceKey: 'source.csv', orgId: ORG, brandId: BRAND, jobId: 'job-123',
    })).to.be.rejectedWith('S3 prompt-import archive is not configured')
      .that.eventually.includes({ code: 'S3_ARCHIVE_NOT_CONFIGURED' });

    const send = sinon.stub();
    send.onFirstCall().rejects(Object.assign(new Error('not found'), {
      name: 'NotFound', $metadata: { httpStatusCode: 404 },
    }));
    send.onSecondCall().rejects(Object.assign(new Error('copy failed'), {
      Code: 'InternalError',
    }));
    await expect(archiveFailedPromptImportCsv({
      s3: {
        s3Client: { send },
        s3Bucket: 'private-bucket',
        HeadObjectCommand,
        CopyObjectCommand,
      },
    }, {
      sourceKey: 'source.csv', orgId: ORG, brandId: BRAND, jobId: 'job-123',
    })).to.be.rejectedWith('copy failed');
  });

  it('does not copy when checking the archive fails for a reason other than missing key', async () => {
    function HeadObjectCommand(input) {
      this.input = input;
    }
    function CopyObjectCommand(input) {
      this.input = input;
    }
    const send = sinon.stub().rejects(Object.assign(new Error('denied'), {
      name: 'AccessDenied', $metadata: { httpStatusCode: 403 },
    }));
    const context = {
      s3: {
        s3Client: { send },
        s3Bucket: 'private-bucket',
        HeadObjectCommand,
        CopyObjectCommand,
      },
    };

    await expect(archiveFailedPromptImportCsv(context, {
      sourceKey: 'source.csv', orgId: ORG, brandId: BRAND, jobId: 'job-123',
    })).to.be.rejectedWith('denied');
    expect(send).to.have.been.calledOnce;
    expect(send.firstCall.args[0]).to.be.instanceOf(HeadObjectCommand);
  });

  it('deletes a stored CSV when job creation or enqueue fails', async () => {
    function PutObjectCommand(input) {
      this.input = input;
    }
    function DeleteObjectCommand(input) {
      this.input = input;
    }
    const send = sinon.stub().resolves();
    createAndEnqueueJob.rejects(new Error('queue unavailable'));
    const context = {
      log: fakeLog(),
      env: { SERENITY_MARKET_JOBS_QUEUE_URL: MARKET_QUEUE_URL },
      dataAccess: {},
      s3: {
        s3Client: { send },
        s3Bucket: 'bucket',
        PutObjectCommand,
        DeleteObjectCommand,
      },
    };

    await expect(acceptPromptImport({
      context,
      orgId: ORG,
      brandId: BRAND,
      workspaceId: WORKSPACE,
      parentWorkspaceId: WORKSPACE,
      authMode: 'flat',
      callerId: 'user@example.com',
      originValue: 'human',
      promiseToken: { promise_token: 'promise-token' },
      promisePair: 'semrush',
      input: {
        kind: 'csv',
        csv: 'prompt,category\nWhat is Adobe?,Brand',
        geoTargetId: 2840,
        languageCode: 'en',
      },
    })).to.be.rejectedWith(/queue unavailable/);

    expect(send).to.have.been.calledTwice;
    expect(send.firstCall.args[0]).to.be.instanceOf(PutObjectCommand);
    expect(send.secondCall.args[0]).to.be.instanceOf(DeleteObjectCommand);
  });
});
