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
import esmock from 'esmock';
import sinon from 'sinon';

describe('Live import e2e resource cleanup', () => {
  const firstId = '11111111-1111-4111-b111-111111111111';
  const secondId = '22222222-2222-4222-a222-222222222222';
  let helpers;
  let makeRequest;
  let pollUntilJobIsComplete;
  let newJob;

  beforeEach(async () => {
    newJob = {
      id: firstId,
      baseURL: 'https://implementationdetails.dev',
      status: 'RUNNING',
    };
    makeRequest = sinon.stub().resolves({
      ok: true,
      status: 202,
      headers: new Headers(),
      json: async () => newJob,
    });
    pollUntilJobIsComplete = sinon.stub().resolves({ ...newJob, status: 'COMPLETE' });
    helpers = await esmock('../e2e/utils/request-helpers.js', {
      '../e2e/utils/utils.js': {
        makeRequest,
        getNewImportJobRequestData: sinon.stub().returns('fixture-request'),
        pollUntilJobIsComplete,
        expectJobsToMatch: sinon.stub(),
      },
    });
  });

  it('requires a cleanup list before creating a live resource', async () => {
    try {
      await helpers.createAndValidateNewImportJob();
      expect.fail('Expected missing cleanup tracking to fail');
    } catch (error) {
      expect(error.message).to.include('cleanup');
    }
    expect(makeRequest.called).to.equal(false);
  });

  it('tracks a created job before polling can fail', async () => {
    const jobs = [];
    const failure = new Error('poll failed');
    pollUntilJobIsComplete.rejects(failure);
    try {
      await helpers.createAndValidateNewImportJob({ jobIdsToCleanUp: jobs });
      expect.fail('Expected polling failure');
    } catch (error) {
      expect(error).to.equal(failure);
    }
    expect(jobs).to.deep.equal([firstId]);
  });

  it('tracks a created job before response validation can fail', async () => {
    const jobs = [];
    newJob.baseURL = 'https://unexpected.example';
    try {
      await helpers.createAndValidateNewImportJob({ jobIdsToCleanUp: jobs });
      expect.fail('Expected response validation failure');
    } catch (error) {
      expect(error.message).to.include('implementationdetails.dev');
    }
    expect(jobs).to.deep.equal([firstId]);
    expect(pollUntilJobIsComplete.called).to.equal(false);
  });

  it('deletes every tracked job without skipping the next ID', async () => {
    const jobs = [firstId, secondId];
    makeRequest.resolves({ ok: true, status: 204, headers: new Headers() });
    await helpers.deleteJobs(jobs);
    expect(makeRequest.callCount).to.equal(2);
    expect(makeRequest.firstCall.args[0].url).to.match(new RegExp(`/${firstId}$`));
    expect(makeRequest.secondCall.args[0].url).to.match(new RegExp(`/${secondId}$`));
    expect(jobs).to.deep.equal([]);
  });

  it('retains an ID when cleanup fails instead of claiming it was removed', async () => {
    const jobs = [firstId];
    makeRequest.resolves({ ok: false, status: 500, headers: new Headers() });
    try {
      await helpers.deleteJobs(jobs);
      expect.fail('Expected cleanup failure');
    } catch (error) {
      expect(error.message).to.include(firstId);
    }
    expect(jobs).to.deep.equal([firstId]);
  });
});
