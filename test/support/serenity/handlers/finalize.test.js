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

import { ErrorWithStatusCode } from '../../../../src/support/utils.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { ERROR_CODES } from '../../../../src/support/serenity/errors.js';

use(chaiAsPromised);
use(sinonChai);

const PROMPTS_PATH = '../../../../src/support/serenity/handlers/prompts.js';
const MARKETS_PATH = '../../../../src/support/serenity/handlers/markets.js';
const FINALIZE_PATH = '../../../../src/support/serenity/handlers/finalize.js';

// A BrandSemrushProject-shaped row.
const row = (semrushProjectId, geoTargetId, languageCode) => ({
  getSemrushProjectId: () => semrushProjectId,
  getGeoTargetId: () => geoTargetId,
  getLanguageCode: () => languageCode,
});

const noopLog = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
};

describe('finalizeSerenityProjects (publish-after-populate)', () => {
  let sandbox;
  let handleCreatePrompts;
  let handleUpdateModels;
  let finalizeSerenityProjects;
  let transport;
  let dataAccess;

  const WS = 'ws-1';
  const BRAND = 'brand-uuid-1';

  const load = async () => {
    ({ finalizeSerenityProjects } = await esmock(FINALIZE_PATH, {
      [PROMPTS_PATH]: { handleCreatePrompts },
      [MARKETS_PATH]: { handleUpdateModels },
    }));
  };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    handleCreatePrompts = sandbox.stub().resolves({ created: [{ semrushPromptId: 'p1' }], skipped: [], failed: [] });
    handleUpdateModels = sandbox.stub().resolves({ items: [{ id: 'm1' }] });
    transport = {
      publishProject: sandbox.stub().resolves(),
      getPublishStatus: sandbox.stub().callsFake(async () => ({
        status: 'done',
        started_at: transport.publishProject.called
          ? '2021-01-01T00:00:00Z' : '2020-01-01T00:00:00Z',
      })),
    };
    dataAccess = {
      BrandSemrushProject: {
        allByBrandId: sandbox.stub().resolves([row('proj-1', 2840, 'en')]),
      },
    };
    await load();
  });

  afterEach(() => sandbox.restore());

  it('throws 400 when brandId is missing', async () => {
    await expect(
      finalizeSerenityProjects(transport, dataAccess, '', WS, {}, noopLog),
    ).to.be.rejectedWith(ErrorWithStatusCode, 'brandId is required');
  });

  it('throws 400 when semrushWorkspaceId is missing', async () => {
    await expect(
      finalizeSerenityProjects(transport, dataAccess, BRAND, '', {}, noopLog),
    ).to.be.rejectedWith(ErrorWithStatusCode, 'semrushWorkspaceId is required');
  });

  it('populates, starts an async publish, and confirms done', async () => {
    const classify = sandbox.stub();
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(
      transport,
      dataAccess,
      BRAND,
      WS,
      body,
      noopLog,
      classify,
    );

    // prompts pushed with publish deferred + classifier threaded through
    expect(handleCreatePrompts).to.have.been.calledOnce;
    const pArgs = handleCreatePrompts.firstCall.args;
    expect(pArgs[6]).to.equal(classify);
    // env (7) + writeDeadline (8) are threaded from options (undefined here),
    // then the resolved callerId (9, no controller ctx on this trigger-driven
    // path so it degrades to 'unknown'), then the service-authored origin option (10).
    expect(pArgs[7]).to.equal(undefined);
    expect(pArgs[8]).to.equal(undefined);
    expect(pArgs[9]).to.equal('unknown');
    expect(pArgs[10]).to.deep.equal({ publish: false, originValue: 'ai' });
    // models set with publish deferred
    expect(handleUpdateModels.firstCall.args[6]).to.deep.equal({ publish: false });
    // single publish + confirm
    expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'proj-1');
    expect(out.published).to.deep.equal(['proj-1']);
    expect(out.publishPending).to.be.empty;
    expect(out.publishFailed).to.be.empty;
    expect(out.publishSkipped).to.be.empty;
  });
  it('does not report a prior done as published after an accepted POST', async () => {
    transport.getPublishStatus.resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' });
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, {
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    }, noopLog);
    expect(out.published).to.deep.equal([]);
    expect(out.publishPending).to.deep.equal([{ projectId: 'proj-1', status: 'done' }]);
  });

  it('contains a permanent baseline failure and continues publishing later projects', async () => {
    dataAccess.BrandSemrushProject.allByBrandId.resolves([
      row('proj-denied', 2840, 'en'),
      row('proj-ok', 2276, 'de'),
    ]);
    let okReads = 0;
    transport.getPublishStatus.callsFake(async (workspaceId, projectId) => {
      if (projectId === 'proj-denied') {
        throw new SerenityTransportError(403, 'forbidden');
      }
      okReads += 1;
      if (okReads === 1) {
        throw new SerenityTransportError(404, 'never published');
      }
      return { status: 'done', started_at: '2026-09-29T00:00:00Z' };
    });

    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, {
      models: [
        { geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] },
        { geoTargetId: 2276, languageCode: 'de', modelIds: ['m1'] },
      ],
    }, noopLog);

    expect(out.publishFailed).to.deep.equal([{
      projectId: 'proj-denied',
      error: 'publish status could not be read',
      code: ERROR_CODES.SERENITY_UPSTREAM_ERROR,
    }]);
    expect(out.published).to.deep.equal(['proj-ok']);
    expect(transport.publishProject).to.have.been.calledOnceWithExactly(WS, 'proj-ok');
  });

  it('leaves a POST pending when the pre-POST status cannot be read', async () => {
    transport.getPublishStatus.onFirstCall().rejects(new Error('status unavailable'));
    transport.getPublishStatus.onSecondCall().resolves({
      status: 'done', started_at: '2020-01-01T00:00:00Z',
    });
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, {
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    }, noopLog);
    expect(out.published).to.deep.equal([]);
    expect(out.publishPending).to.deep.equal([{ projectId: 'proj-1', status: 'done' }]);
  });

  it('re-baselines a settled conflict before confirming the retried publish', async () => {
    transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
    transport.getPublishStatus.onCall(0).resolves({ status: 'running', started_at: '2020-01-01T00:00:00Z' });
    transport.getPublishStatus.onCall(1).resolves({ status: 'done', started_at: '2021-01-01T00:00:00Z' });
    transport.getPublishStatus.onCall(2).resolves({ status: 'done', started_at: '2021-01-01T00:00:00Z' });
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, {
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    }, noopLog);
    expect(transport.publishProject).to.have.been.calledTwice;
    expect(out.published).to.deep.equal([]);
    expect(out.publishPending).to.deep.equal([{ projectId: 'proj-1', status: 'done' }]);
  });

  it('keeps a conflict with no visible attempt pending', async () => {
    transport.publishProject.rejects(new SerenityTransportError(409, 'publish conflict'));
    transport.getPublishStatus.rejects(new SerenityTransportError(404, 'never published'));
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, {
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    }, noopLog);
    expect(out.publishFailed).to.deep.equal([]);
    expect(out.publishPending).to.deep.equal([{
      projectId: 'proj-1', status: null, reason: 'conflict',
    }]);
    expect(transport.publishProject).to.have.been.calledOnce;
  });

  it('skips publish for ALL projects when prompts were requested but every push failed (noPrompts)', async () => {
    handleCreatePrompts.resolves({ created: [], skipped: [], failed: [{ text: 'q' }] });
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(transport.publishProject).to.not.have.been.called;
    expect(out.publishSkipped).to.deep.equal([{ projectId: 'proj-1', reason: 'noPrompts' }]);
    expect(out.published).to.be.empty;
  });

  it('still publishes when every prompt UPSERTED rather than being created', async () => {
    // handleCreatePrompts is an upsert, so a re-fire against a brand whose prompts
    // already exist reports them in `updated` with `created` empty. Gating on
    // `created` alone would read a fully populated project as "every push failed".
    handleCreatePrompts.resolves({
      created: [], updated: [{ text: 'q' }], skipped: [], failed: [],
    });
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'proj-1');
    expect(out.publishSkipped).to.be.empty;
  });

  it('skips publish for a project with no models set (noModels)', async () => {
    // prompts ok, but no models supplied at all
    const body = { prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }] };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(transport.publishProject).to.not.have.been.called;
    expect(out.publishSkipped).to.deep.equal([{ projectId: 'proj-1', reason: 'noModels' }]);
  });

  it('records a per-slice model failure without aborting the run', async () => {
    handleUpdateModels.rejects(new ErrorWithStatusCode('boom', 500));
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(out.models[0].status).to.equal(500);
    // slice had no successful models → project not publishable
    expect(out.publishSkipped).to.deep.equal([{ projectId: 'proj-1', reason: 'noModels' }]);
    expect(transport.publishProject).to.not.have.been.called;
  });

  it('classifies the async publish 429 limit response as permanent publishFailed', async () => {
    transport.publishProject.rejects(new SerenityTransportError(429, 'limit exceeded'));
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(out.published).to.be.empty;
    expect(out.publishFailed).to.have.lengthOf(1);
    expect(out.publishFailed[0]).to.include({
      projectId: 'proj-1',
      code: ERROR_CODES.PUBLISH_QUOTA_EXHAUSTED,
      permanent: true,
    });
  });
  it('does not classify an in-flight conflicting publish as a failed project', async () => {
    transport.publishProject.rejects(new SerenityTransportError(409, 'already running'));
    transport.getPublishStatus.resolves({ status: 'running' });
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(out.published).to.deep.equal([]);
    expect(out.publishFailed).to.deep.equal([]);
    expect(out.publishPending).to.deep.equal([{
      projectId: 'proj-1', status: null, reason: 'conflict',
    }]);
  });
  it('does not infer pause or running from conflict-status 404', async () => {
    transport.publishProject.rejects(new SerenityTransportError(409, 'already running'));
    transport.getPublishStatus.rejects(new SerenityTransportError(404, 'no attempt'));
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    }, noopLog);
    expect(out.published).to.be.empty;
    expect(out.publishFailed).to.be.empty;
    expect(out.publishPending).to.deep.equal([{
      projectId: 'proj-1', status: null, reason: 'conflict',
    }]);
    expect(transport.publishProject).to.have.been.calledOnce;
  });

  it('records a generic publish error as (transient) publishFailed', async () => {
    transport.publishProject.rejects(new Error('network flake'));
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(out.publishFailed).to.have.lengthOf(1);
    expect(out.publishFailed[0].error).to.equal('publish start failed');
    expect(out.publishFailed[0].permanent).to.be.undefined;
  });

  it('reports publishPending when the accepted publish remains running in budget', async () => {
    transport.getPublishStatus.resolves({ status: 'running', started_at: 'T0' });
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(out.published).to.be.empty;
    expect(out.publishPending).to.deep.equal([{ projectId: 'proj-1', status: 'running' }]);
  });

  it('reports publishFailed when the async status is failed', async () => {
    transport.getPublishStatus.callsFake(async () => ({
      status: 'failed',
      started_at: transport.publishProject.called
        ? '2021-01-01T00:00:00Z' : '2020-01-01T00:00:00Z',
    }));
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(out.publishFailed).to.have.lengthOf(1);
    expect(out.publishFailed[0]).to.include({ projectId: 'proj-1', error: 'failed' });
  });

  it('reports publishPending when the transport cannot confirm (no getPublishStatus)', async () => {
    delete transport.getPublishStatus;
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(out.publishPending).to.deep.equal([{ projectId: 'proj-1', status: null }]);
  });

  it('skips the prompt push when none supplied (models-only publishes)', async () => {
    const body = { models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }] };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    expect(handleCreatePrompts).to.not.have.been.called;
    expect(out.published).to.deep.equal(['proj-1']);
  });

  it('skips a brand project row with a blank semrushProjectId', async () => {
    dataAccess.BrandSemrushProject.allByBrandId.resolves([
      row('', 2724, 'es'), // blank id — must be skipped, never published
      row('proj-1', 2840, 'en'),
    ]);
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [
        { geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] },
        { geoTargetId: 2724, languageCode: 'es', modelIds: ['m1'] },
      ],
    };
    const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, body, noopLog);
    // Only the real project is acted on; the blank-id row is dropped entirely.
    expect(out.published).to.deep.equal(['proj-1']);
    expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'proj-1');
  });

  it('defers remaining publishes to the reconcile when the wall-time budget is exhausted', async () => {
    dataAccess.BrandSemrushProject.allByBrandId.resolves([
      row('proj-1', 2840, 'en'),
      row('proj-2', 2724, 'es'),
    ]);
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [
        { geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] },
        { geoTargetId: 2724, languageCode: 'es', modelIds: ['m1'] },
      ],
    };
    // deadline already passed → the guard fires before the first publish.
    const out = await finalizeSerenityProjects(
      transport,
      dataAccess,
      BRAND,
      WS,
      body,
      noopLog,
      undefined,
      { deadlineMs: Date.now() - 1 },
    );
    expect(transport.publishProject).to.not.have.been.called;
    expect(out.published).to.be.empty;
    expect(out.publishPending).to.have.lengthOf(2);
    expect(out.publishPending.every((p) => p.reason === 'deadline')).to.be.true;
  });

  it('defers without a POST if reading the baseline consumes the deadline', async () => {
    const now = 1_000_000;
    const clock = sinon.useFakeTimers({ now, toFake: ['Date'] });
    try {
      transport.getPublishStatus.callsFake(async () => {
        clock.setSystemTime(now + 10_000);
        return { status: 'running', started_at: '2020-01-01T00:00:00Z' };
      });
      const out = await finalizeSerenityProjects(transport, dataAccess, BRAND, WS, {
        models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
      }, noopLog, undefined, { deadlineMs: now + 11_000 });
      expect(transport.publishProject).to.not.have.been.called;
      expect(out.publishPending).to.deep.equal([{ projectId: 'proj-1', status: null, reason: 'deadline' }]);
    } finally {
      clock.restore();
    }
  });

  it('caps the per-project confirm poll at 3 reads regardless of confirmAttempts', async () => {
    transport.getPublishStatus.resolves({ status: 'running', started_at: 'T0' });
    const body = {
      prompts: [{ text: 'q', geoTargetId: 2840, languageCode: 'en' }],
      models: [{ geoTargetId: 2840, languageCode: 'en', modelIds: ['m1'] }],
    };
    const out = await finalizeSerenityProjects(
      transport,
      dataAccess,
      BRAND,
      WS,
      body,
      noopLog,
      undefined,
      { confirmAttempts: 10, confirmIntervalMs: 0 },
    );
    expect(transport.getPublishStatus.callCount).to.equal(4);
    expect(out.publishPending).to.deep.equal([{ projectId: 'proj-1', status: 'running' }]);
  });
});
