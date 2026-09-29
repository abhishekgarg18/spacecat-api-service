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

import { SerenityTransportError } from '../../../../src/support/serenity/serenity-transport-error.js';
import {
  PUBLISH_STATUS,
  PUBLISH_OUTCOME,
  readPublishStatus,
  classifyPublishStatus,
  startProjectPublish,
  pollProjectPublished, isFreshPublishAttempt, publishAttemptBaseline,
} from '../../../../src/support/serenity/handlers/publish-status.js';

use(sinonChai);

const WS = 'workspace-1';
const PID = 'proj-1';

function fakeLog() {
  return {
    info: sinon.stub(), warn: sinon.stub(), error: sinon.stub(), debug: sinon.stub(),
  };
}

describe('handlers/publish-status.js (async AIO publish)', () => {
  afterEach(() => sinon.restore());

  describe('readPublishStatus', () => {
    it('reads the dedicated status field', () => {
      expect(readPublishStatus({ status: 'done' })).to.equal('done');
    });
    it('returns null when absent or payload missing', () => {
      expect(readPublishStatus({})).to.equal(null);
      expect(readPublishStatus(null)).to.equal(null);
      expect(readPublishStatus(undefined)).to.equal(null);
    });
  });

  describe('classifyPublishStatus', () => {
    it('classifies done as published', () => {
      expect(classifyPublishStatus({ status: PUBLISH_STATUS.DONE }))
        .to.equal(PUBLISH_OUTCOME.PUBLISHED);
    });
    it('classifies failed and timed_out as failed', () => {
      expect(classifyPublishStatus({ status: PUBLISH_STATUS.FAILED }))
        .to.equal(PUBLISH_OUTCOME.FAILED);
      expect(classifyPublishStatus({ status: PUBLISH_STATUS.TIMED_OUT }))
        .to.equal(PUBLISH_OUTCOME.FAILED);
    });
    it('classifies running and unknown or absent values as pending', () => {
      expect(classifyPublishStatus({ status: PUBLISH_STATUS.RUNNING }))
        .to.equal(PUBLISH_OUTCOME.PENDING);
      expect(classifyPublishStatus({ status: 'something_new' }))
        .to.equal(PUBLISH_OUTCOME.PENDING);
      expect(classifyPublishStatus({})).to.equal(PUBLISH_OUTCOME.PENDING);
    });
  });
  describe('startProjectPublish', () => {
    const conflict = () => new SerenityTransportError(409, 'publish conflict');

    it('leaves a competing running publish pending without claiming staged writes are live', async () => {
      const transport = {
        publishProject: sinon.stub().rejects(conflict()),
        getPublishStatus: sinon.stub().resolves({ status: 'running' }),
      };
      expect(await startProjectPublish(transport, WS, PID, fakeLog())).to.equal('pending');
      expect(transport.publishProject).to.have.been.calledOnce;
    });

    it('restarts after the conflicting publish settles so staged writes are included', async () => {
      const publishProject = sinon.stub();
      publishProject.onFirstCall().rejects(conflict());
      publishProject.onSecondCall().resolves();
      const transport = { publishProject, getPublishStatus: sinon.stub().resolves({ status: 'done' }) };
      expect(await startProjectPublish(transport, WS, PID, fakeLog())).to.equal('accepted');
      expect(publishProject).to.have.been.calledTwice;
    });
    it('keeps a repeated request-path conflict pending after the previous attempt settles', async () => {
      const transport = {
        publishProject: sinon.stub().rejects(conflict()),
        getPublishStatus: sinon.stub().resolves({ status: 'done' }),
      };
      expect(await startProjectPublish(transport, WS, PID, fakeLog())).to.equal('pending');
      expect(transport.publishProject).to.have.been.calledTwice;
    });
    it('leaves a conflict pending if the status read is unreadable', async () => {
      const log = fakeLog();
      const transport = {
        publishProject: sinon.stub().rejects(conflict()),
        getPublishStatus: sinon.stub().rejects(new Error('unavailable')),
      };
      expect(await startProjectPublish(transport, WS, PID, log)).to.equal('pending');
      expect(transport.publishProject).to.have.been.calledOnce;
      expect(log.warn).to.have.been.called;
    });

    it('keeps a conflict with status 404 pending; it cannot distinguish missing project from pause', async () => {
      const transport = {
        publishProject: sinon.stub().rejects(conflict()),
        getPublishStatus: sinon.stub().rejects(new SerenityTransportError(404, 'no attempt')),
      };
      const result = await startProjectPublish(transport, WS, PID, fakeLog(), {
        failOnRepeatedConflict: true,
      });
      expect(result).to.equal('pending');
      expect(transport.publishProject).to.have.been.calledOnce;
    });

    it('keeps a second conflict pending on request paths even after a settled failure', async () => {
      const transport = {
        publishProject: sinon.stub().rejects(conflict()),
        getPublishStatus: sinon.stub().resolves({ status: 'failed' }),
      };
      expect(await startProjectPublish(transport, WS, PID, fakeLog())).to.equal('pending');
      expect(transport.publishProject).to.have.been.calledTwice;
    });
  });

  describe('upstream attempt baseline', () => {
    it('compares attempt identities without using the local wall clock', async () => {
      const transport = { getPublishStatus: sinon.stub().resolves({ started_at: '2099-01-01T00:00:00.999Z' }) };
      const baseline = await publishAttemptBaseline(transport, WS, PID);
      expect(isFreshPublishAttempt('2099-01-01T00:00:00Z', baseline)).to.equal(false);
      expect(isFreshPublishAttempt('2099-01-01T00:00:00Z', baseline, {
        baselineStatus: PUBLISH_STATUS.DONE,
        baselineFinishedAt: '2099-01-01T00:00:02Z',
        finishedAt: '2099-01-01T00:00:01Z',
      })).to.equal(false);
      expect(isFreshPublishAttempt('2099-01-01T00:00:01Z', baseline)).to.equal(true);
      expect(isFreshPublishAttempt(baseline, baseline)).to.equal(false);
      expect(isFreshPublishAttempt('2099-01-01T00:00:00Z', undefined)).to.equal(false);
      expect(isFreshPublishAttempt('2099-01-01T00:00:00Z', null)).to.equal(true);
    });
  });

  describe('pollProjectPublished', () => {
    it('returns published with timestamps on the first done read', async () => {
      const transport = {
        getPublishStatus: sinon.stub().resolves({
          status: 'done', started_at: 'T0', finished_at: 'T1',
        }),
      };
      const result = await pollProjectPublished(transport, WS, PID);
      expect(result.outcome).to.equal(PUBLISH_OUTCOME.PUBLISHED);
      expect(result.status).to.equal('done');
      expect(result.startedAt).to.equal('T0');
      expect(result.finishedAt).to.equal('T1');
      expect(result.attempts).to.equal(1);
      expect(transport.getPublishStatus).to.have.been.calledOnceWithExactly(WS, PID);
    });

    it('returns failed for a terminal failed status', async () => {
      const transport = {
        getPublishStatus: sinon.stub().resolves({ status: 'failed', started_at: 'T0' }),
      };
      const result = await pollProjectPublished(transport, WS, PID);
      expect(result.outcome).to.equal(PUBLISH_OUTCOME.FAILED);
      expect(result.status).to.equal('failed');
    });

    it('polls running until done and stops on done', async () => {
      const sleep = sinon.stub().resolves();
      const getPublishStatus = sinon.stub();
      getPublishStatus.onCall(0).resolves({ status: 'running', started_at: 'T0' });
      getPublishStatus.onCall(1).resolves({ status: 'running', started_at: 'T0' });
      getPublishStatus.onCall(2).resolves({
        status: 'done', started_at: 'T0', finished_at: 'T1',
      });

      const result = await pollProjectPublished({ getPublishStatus }, WS, PID, {
        attempts: 5, intervalMs: 10, sleep,
      });

      expect(result.outcome).to.equal(PUBLISH_OUTCOME.PUBLISHED);
      expect(getPublishStatus).to.have.been.calledThrice;
      expect(sleep).to.have.been.calledTwice;
    });

    it('returns pending after exhausting attempts while running', async () => {
      const sleep = sinon.stub().resolves();
      const transport = {
        getPublishStatus: sinon.stub().resolves({ status: 'running', started_at: 'T0' }),
      };

      const result = await pollProjectPublished(transport, WS, PID, {
        attempts: 3, intervalMs: 5, sleep,
      });

      expect(result.outcome).to.equal(PUBLISH_OUTCOME.PENDING);
      expect(result.status).to.equal('running');
      expect(transport.getPublishStatus).to.have.been.calledThrice;
      expect(result.attempts).to.equal(3);
    });

    it('treats a status-read error as non-fatal, logs, and reports pending', async () => {
      const log = fakeLog();
      const transport = { getPublishStatus: sinon.stub().rejects(new Error('read 500')) };

      const result = await pollProjectPublished(transport, WS, PID, {
        attempts: 2, sleep: sinon.stub().resolves(), log,
      });

      expect(result.outcome).to.equal(PUBLISH_OUTCOME.PENDING);
      expect(result.error).to.equal('read 500');
      expect(transport.getPublishStatus).to.have.been.calledTwice;
      expect(log.warn).to.have.been.called;
    });

    it('does not let an older running status validate an unchanged baseline done', async () => {
      const getPublishStatus = sinon.stub();
      getPublishStatus.onFirstCall().resolves({
        status: 'running', started_at: '2026-01-01T00:00:00Z',
      });
      getPublishStatus.onSecondCall().resolves({
        status: 'done',
        started_at: '2026-01-02T00:00:00Z',
        finished_at: '2026-01-02T00:01:00Z',
      });

      const result = await pollProjectPublished({ getPublishStatus }, WS, PID, {
        attempts: 2,
        baselineStartedAt: '2026-01-02T00:00:00Z',
        baselineFinishedAt: '2026-01-02T00:01:00Z',
        baselineStatus: PUBLISH_STATUS.DONE,
        requireFreshAttempt: true,
      });

      expect(result.outcome).to.equal(PUBLISH_OUTCOME.PENDING);
    });

    it('does not sleep when only a single attempt is requested', async () => {
      const sleep = sinon.stub().resolves();
      const transport = {
        getPublishStatus: sinon.stub().resolves({ status: 'running', started_at: 'T0' }),
      };

      await pollProjectPublished(transport, WS, PID, {
        attempts: 1, intervalMs: 1000, sleep,
      });

      expect(sleep).to.have.callCount(0);
    });

    it('uses the real setTimeout-backed delay when no sleep is injected', async () => {
      const getPublishStatus = sinon.stub();
      getPublishStatus.onFirstCall().resolves({ status: 'running', started_at: 'T0' });
      getPublishStatus.onSecondCall().resolves({
        status: 'done', started_at: 'T0', finished_at: 'T1',
      });

      const result = await pollProjectPublished({ getPublishStatus }, WS, PID, {
        attempts: 2, intervalMs: 1,
      });

      expect(result.outcome).to.equal('published');
      expect(result.attempts).to.equal(2);
    });
  });
});
