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

import {
  assertChainedJobStillApplies,
  MAX_GUARD_READ_FAILURES,
} from '../../../../src/support/serenity/handlers/chained-job-guard.js';

use(sinonChai);

const failingPostgrest = {
  from: () => {
    const query = {
      select: () => query,
      eq: () => query,
      maybeSingle: async () => ({ data: null, error: { message: 'blip', code: 'XX000' } }),
    };
    return query;
  },
};

describe('chained-job-guard: bounded unreadable-state retries', () => {
  let log;
  let metadata;
  let job;

  beforeEach(() => {
    log = {
      info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
    };
    metadata = {};
    job = {
      getMetadata: () => metadata,
      setMetadata: sinon.spy((next) => { metadata = next; }),
      save: sinon.stub().resolves(),
    };
  });

  const run = () => assertChainedJobStillApplies({
    brandId: 'b', workspaceId: 'w', postgrestClient: failingPostgrest, log, jobName: 'j', job,
  }).then(() => null, (e) => e);

  it('counts each failed read on the job and persists it before asking for a retry', async () => {
    const error = await run();

    expect(error.code).to.equal('RETRY_JOB');
    expect(metadata.guardReadFailures).to.equal(1);
    expect(job.save).to.have.been.calledOnce;
  });

  it('goes terminal (non-retryable, coded) once the cap is reached', async () => {
    const codes = [];
    for (let i = 0; i < MAX_GUARD_READ_FAILURES; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      codes.push((await run()).code);
    }

    expect(MAX_GUARD_READ_FAILURES).to.equal(5);
    expect(codes).to.deep.equal([
      'RETRY_JOB', 'RETRY_JOB', 'RETRY_JOB', 'RETRY_JOB', 'brand_state_unreadable',
    ]);
    expect(log.error).to.have.been.calledOnce;
  });

  it('still retries when the counter cannot be persisted', async () => {
    job.save.rejects(new Error('db down'));

    const error = await run();

    expect(error.code).to.equal('RETRY_JOB');
    expect(log.warn).to.have.been.calledTwice;
  });

  it('keeps retrying without a cap when no job is supplied (legacy callers)', async () => {
    const error = await assertChainedJobStillApplies({
      brandId: 'b', workspaceId: 'w', postgrestClient: failingPostgrest, log, jobName: 'j',
    }).then(() => null, (e) => e);

    expect(error.code).to.equal('RETRY_JOB');
  });
});
