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

import {
  finalizeProjectPublish,
  handleFinalizePrompts,
  handleFinalizePromptsSubworkspace,
  FINALIZE_OUTCOME,
  MAX_FINALIZE_SLICES,
} from '../../../../src/support/serenity/handlers/prompts-finalize.js';
import { ErrorWithStatusCode } from '../../../../src/support/utils.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { ERROR_CODES } from '../../../../src/support/serenity/errors.js';

use(chaiAsPromised);
use(sinonChai);

const WS = 'workspace-1';
const BRAND = 'brand-uuid-1';
const noopLog = {
  info: () => {}, warn: () => {}, error: () => {}, debug: () => {},
};

const row = (semrushProjectId, geoTargetId, languageCode) => ({
  getSemrushProjectId: () => semrushProjectId,
  getGeoTargetId: () => geoTargetId,
  getLanguageCode: () => languageCode,
});

describe('finalizeProjectPublish (async AIO publish)', () => {
  afterEach(() => sinon.restore());

  it('starts a publish and reports published when status is done', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'proj-1');
    expect(transport.getPublishStatus).to.have.been.calledTwice;
    expect(transport.getPublishStatus).to.have.been.calledWithExactly(WS, 'proj-1');
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PUBLISHED, publishStatus: 'done' });
  });

  it('does not mistake a previous done for completion of the accepted attempt', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub().resolves({
        status: 'done', started_at: '2020-01-01T00:00:00Z',
      }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PENDING, publishStatus: 'done' });
    expect(transport.publishProject).to.have.been.calledOnce;
  });

  it('does not confirm a retried publish from the settled conflicting attempt', async () => {
    const transport = {
      publishProject: sinon.stub()
        .onFirstCall().rejects(new SerenityTransportError(409, 'already running'))
        .onSecondCall()
        .resolves(),
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'running', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' })
        .onThirdCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PENDING, publishStatus: 'done' });
    expect(transport.publishProject).to.have.been.calledTwice;
    expect(transport.getPublishStatus).to.have.been.calledThrice;
  });

  it('confirms a retried publish only after its own attempt reaches done', async () => {
    const transport = {
      publishProject: sinon.stub()
        .onFirstCall().rejects(new SerenityTransportError(409, 'already running'))
        .onSecondCall()
        .resolves(),
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'running', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' })
        .onThirdCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' })
        .onCall(3)
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:02Z' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', {
      confirmAttempts: 2, log: noopLog,
    });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PUBLISHED, publishStatus: 'done' });
    expect(transport.publishProject).to.have.been.calledTwice;
    expect(transport.getPublishStatus).to.have.callCount(4);
  });

  it('keeps an unreadable baseline pending even if the next status says done', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub()
        .onFirstCall().rejects(new Error('status unavailable'))
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result.outcome).to.equal(FINALIZE_OUTCOME.PENDING);
    expect(transport.publishProject).to.have.been.calledOnce;
  });

  it('confirms a publish with no previous attempt (404 baseline)', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub()
        .onFirstCall().rejects(new SerenityTransportError(404, 'never published'))
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result.outcome).to.equal(FINALIZE_OUTCOME.PUBLISHED);
  });

  it('reports pending while the accepted publish is running', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub().resolves({ status: 'running', started_at: 'T0' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', {
      confirmAttempts: 1, log: noopLog,
    });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PENDING, publishStatus: 'running' });
  });

  it('reports failed when the accepted publish reaches failed', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'failed', started_at: '2020-01-01T00:00:01Z' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result).to.deep.equal({
      outcome: FINALIZE_OUTCOME.FAILED,
      publishStatus: 'failed',
      error: 'failed',
    });
  });

  it('reports timed_out as a failed attempt that a later finalize may retry', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'timed_out', started_at: '2020-01-01T00:00:01Z' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result).to.include({
      outcome: FINALIZE_OUTCOME.FAILED,
      publishStatus: 'timed_out',
      error: 'timed_out',
    });
  });

  it('does not echo an unknown upstream status outside the public status enum', async () => {
    const hugeStatus = `unknown-${'x'.repeat(500)}`;
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub().resolves({ status: hugeStatus, started_at: 'T0' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', {
      confirmAttempts: 1, log: noopLog,
    });
    expect(result.outcome).to.equal(FINALIZE_OUTCOME.PENDING);
    expect(result.publishStatus).to.equal(null);
  });

  it('returns a failed slice when its baseline read is permanently rejected', async () => {
    const transport = {
      publishProject: sinon.stub(),
      getPublishStatus: sinon.stub().rejects(new SerenityTransportError(403, 'private upstream')),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result.outcome).to.equal(FINALIZE_OUTCOME.FAILED);
    expect(result.publishStatus).to.equal(null);
    expect(result.error).to.not.include('private upstream');
    expect(transport.publishProject).to.not.have.been.called;
  });

  it('reports pending while a conflicting publish is running', async () => {
    const transport = {
      publishProject: sinon.stub().rejects(new SerenityTransportError(409, 'already running')),
      getPublishStatus: sinon.stub().resolves({ status: 'running' }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PENDING, publishStatus: null });
    expect(transport.getPublishStatus).to.have.been.calledTwice;
  });

  it('keeps a repeated conflict pending because another publish may have won the retry race', async () => {
    const transport = {
      publishProject: sinon.stub().rejects(new SerenityTransportError(409, 'publish conflict')),
      getPublishStatus: sinon.stub().resolves({
        status: 'done', started_at: '2020-01-01T00:00:00Z',
      }),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PENDING, publishStatus: null });
    expect(transport.publishProject).to.have.been.calledTwice;
    expect(transport.getPublishStatus).to.have.been.calledThrice;
  });
  it('keeps an unreadable conflicting 404 pending instead of asserting pause', async () => {
    const transport = {
      publishProject: sinon.stub().rejects(new SerenityTransportError(409, 'conflict')),
      getPublishStatus: sinon.stub().rejects(new SerenityTransportError(404, 'no attempt')),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PENDING, publishStatus: null });
    expect(transport.publishProject).to.have.been.calledOnce;
  });

  it('does not confirm the settled conflicting attempt as this retry’s publish', async () => {
    const publishProject = sinon.stub();
    publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
    publishProject.onSecondCall().resolves();
    const getPublishStatus = sinon.stub();
    getPublishStatus.onFirstCall().resolves({ status: 'running', started_at: '2020-01-01T00:00:00Z' });
    getPublishStatus.onSecondCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' });
    getPublishStatus.onThirdCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' });
    const result = await finalizeProjectPublish({ publishProject, getPublishStatus }, WS, 'proj-1', { log: noopLog });
    expect(result).to.deep.equal({ outcome: FINALIZE_OUTCOME.PENDING, publishStatus: 'done' });
    expect(publishProject).to.have.been.calledTwice;
  });

  it('classifies the async publish 429 limit response as a permanent quota failure', async () => {
    const transport = {
      publishProject: sinon.stub().rejects(new SerenityTransportError(429, 'limit exceeded')),
      getPublishStatus: sinon.stub(),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result.outcome).to.equal(FINALIZE_OUTCOME.FAILED);
    expect(result.code).to.equal(ERROR_CODES.PUBLISH_QUOTA_EXHAUSTED);
    expect(result.permanent).to.equal(true);
    expect(transport.getPublishStatus).to.have.been.calledOnce;
  });

  it('reports failed when the publish start throws a non-contractual error', async () => {
    const transport = {
      publishProject: sinon.stub().rejects(Object.assign(new Error('upstream 500'), { status: 500 })),
      getPublishStatus: sinon.stub(),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result.outcome).to.equal(FINALIZE_OUTCOME.FAILED);
    expect(transport.getPublishStatus).to.have.been.calledOnce;
  });

  it('keeps an accepted publish pending when its status read fails', async () => {
    const transport = {
      publishProject: sinon.stub().resolves(),
      getPublishStatus: sinon.stub().rejects(new Error('status unavailable')),
    };
    const result = await finalizeProjectPublish(transport, WS, 'proj-1', { log: noopLog });
    expect(result.outcome).to.equal(FINALIZE_OUTCOME.PENDING);
    expect(result.publishStatus).to.equal(null);
  });
});

describe('handleFinalizePrompts (flat mode)', () => {
  afterEach(() => sinon.restore());

  it('400s when slices is missing or empty', async () => {
    const dataAccess = { BrandSemrushProject: { allByBrandId: sinon.stub().resolves([]) } };
    await expect(handleFinalizePrompts({}, dataAccess, BRAND, WS, {}, noopLog))
      .to.be.rejectedWith(ErrorWithStatusCode, /non-empty slices array/);
    await expect(handleFinalizePrompts({}, dataAccess, BRAND, WS, { slices: [] }, noopLog))
      .to.be.rejectedWith(ErrorWithStatusCode, /non-empty slices array/);
  });

  it('resolves the project per slice through BrandSemrushProject and finalizes it', async () => {
    const dataAccess = {
      BrandSemrushProject: { allByBrandId: sinon.stub().resolves([row('proj-1', 2840, 'en')]) },
    };
    const transport = {
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' }),
      publishProject: sinon.stub().resolves(),
    };
    const result = await handleFinalizePrompts(transport, dataAccess, BRAND, WS, {
      slices: [{ geoTargetId: 2840, languageCode: 'en' }],
    }, noopLog);

    expect(result.slices).to.have.lengthOf(1);
    expect(result.slices[0]).to.include({
      geoTargetId: 2840, languageCode: 'en', outcome: FINALIZE_OUTCOME.PUBLISHED,
    });
  });

  it('never accepts a caller-supplied project or workspace id — only geoTargetId/languageCode '
    + 'are read from the slice', async () => {
    const dataAccess = {
      BrandSemrushProject: { allByBrandId: sinon.stub().resolves([row('real-proj', 2840, 'en')]) },
    };
    const transport = {
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' }),
      publishProject: sinon.stub().resolves(),
    };
    await handleFinalizePrompts(transport, dataAccess, BRAND, WS, {
      slices: [{
        geoTargetId: 2840, languageCode: 'en', projectId: 'attacker-supplied', workspaceId: 'attacker-ws',
      }],
    }, noopLog);

    expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'real-proj');
  });

  it('marketNotFound when a slice has no project, independent of other slices', async () => {
    const dataAccess = {
      BrandSemrushProject: { allByBrandId: sinon.stub().resolves([row('proj-1', 2840, 'en')]) },
    };
    const transport = {
      getPublishStatus: sinon.stub()
        .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
        .onSecondCall()
        .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' }),
      publishProject: sinon.stub().resolves(),
    };
    const result = await handleFinalizePrompts(transport, dataAccess, BRAND, WS, {
      slices: [
        { geoTargetId: 2840, languageCode: 'en' },
        { geoTargetId: 9999, languageCode: 'fr' },
      ],
    }, noopLog);

    expect(result.slices[0].outcome).to.equal(FINALIZE_OUTCOME.PUBLISHED);
    expect(result.slices[1].outcome).to.equal(FINALIZE_OUTCOME.FAILED);
    expect(result.slices[1].code).to.equal(ERROR_CODES.MARKET_NOT_FOUND);
  });

  it('400s an individual slice missing geoTargetId/languageCode as a failed entry, not a throw', async () => {
    const dataAccess = {
      BrandSemrushProject: { allByBrandId: sinon.stub().resolves([row('proj-1', 2840, 'en')]) },
    };
    const transport = {
      getPublishStatus: sinon.stub().resolves({
        status: 'done', started_at: 'T0', finished_at: 'T1',
      }),
      publishProject: sinon.stub().resolves(),
    };
    const result = await handleFinalizePrompts(transport, dataAccess, BRAND, WS, {
      slices: [{ languageCode: 'en' }],
    }, noopLog);

    expect(result.slices[0].outcome).to.equal(FINALIZE_OUTCOME.FAILED);
    expect(result.slices[0].error).to.match(/geoTargetId and languageCode are required/);
  });

  it('caps the echoed geoTargetId/languageCode on an invalid slice so an oversized/'
    + 'non-primitive value is never reflected verbatim', async () => {
    const dataAccess = { BrandSemrushProject: { allByBrandId: sinon.stub().resolves([]) } };
    const transport = {};
    const hugeString = 'x'.repeat(500);

    const result = await handleFinalizePrompts(transport, dataAccess, BRAND, WS, {
      slices: [{ geoTargetId: { nested: 'object' }, languageCode: hugeString }],
    }, noopLog);

    expect(result.slices[0].outcome).to.equal(FINALIZE_OUTCOME.FAILED);
    expect(result.slices[0].geoTargetId).to.equal(null);
    expect(result.slices[0].languageCode).to.have.lengthOf(200);
  });

  it(`400s when the slices array exceeds maxItems=${MAX_FINALIZE_SLICES}`, async () => {
    const dataAccess = { BrandSemrushProject: { allByBrandId: sinon.stub().resolves([]) } };
    const tooMany = Array.from(
      { length: MAX_FINALIZE_SLICES + 1 },
      (_, i) => ({ geoTargetId: 2840, languageCode: 'en', note: i }),
    );
    await expect(handleFinalizePrompts({}, dataAccess, BRAND, WS, { slices: tooMany }, noopLog))
      .to.be.rejectedWith(ErrorWithStatusCode, /slices array exceeds maxItems/);
  });

  it(
    'dedupes slices resolving to the SAME project — one finalize call, not one per slice',
    async () => {
      const dataAccess = {
        BrandSemrushProject: {
          allByBrandId: sinon.stub().resolves([
            row('shared-proj', 2840, 'en'),
            row('shared-proj', 2276, 'de'),
          ]),
        },
      };
      const transport = {
        getPublishStatus: sinon.stub()
          .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
          .onSecondCall()
          .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' }),
        publishProject: sinon.stub().resolves(),
      };

      const result = await handleFinalizePrompts(transport, dataAccess, BRAND, WS, {
        slices: [
          { geoTargetId: 2840, languageCode: 'en' },
          { geoTargetId: 2276, languageCode: 'de' },
        ],
      }, noopLog);

      expect(transport.publishProject).to.have.been.calledOnce;
      expect(transport.getPublishStatus).to.have.been.calledTwice;
      expect(result.slices).to.have.lengthOf(2);
      expect(result.slices[0].outcome).to.equal(FINALIZE_OUTCOME.PUBLISHED);
      expect(result.slices[1].outcome).to.equal(FINALIZE_OUTCOME.PUBLISHED);
    },
  );
});

describe('handleFinalizePromptsSubworkspace', () => {
  afterEach(() => sinon.restore());

  const proj = (id, geo, lang) => ({
    id, settings: { ai: { location: { id: geo }, language: { name: lang } } },
  });

  it('resolves the project per slice from one live listing and finalizes it', async () => {
    const transport = {
      listProjects: sinon.stub().resolves({ items: [proj('sub-proj-1', 2840, 'en')] }),
      getPublishStatus: sinon.stub().resolves({ status: 'running', started_at: 'T0' }),
      publishProject: sinon.stub().resolves(),
    };
    const result = await handleFinalizePromptsSubworkspace(transport, WS, {
      slices: [{ geoTargetId: 2840, languageCode: 'en' }],
    }, noopLog);

    expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'sub-proj-1');
    expect(result.slices[0].outcome).to.equal(FINALIZE_OUTCOME.PENDING);
  });

  it('marketNotFound when the slice has no matching project in the listing', async () => {
    const transport = {
      listProjects: sinon.stub().resolves({ items: [] }),
    };
    const result = await handleFinalizePromptsSubworkspace(transport, WS, {
      slices: [{ geoTargetId: 2840, languageCode: 'en' }],
    }, noopLog);

    expect(result.slices[0].outcome).to.equal(FINALIZE_OUTCOME.FAILED);
    expect(result.slices[0].code).to.equal(ERROR_CODES.MARKET_NOT_FOUND);
  });

  it('400s when slices is missing', async () => {
    const transport = { listProjects: sinon.stub().resolves({ items: [] }) };
    await expect(handleFinalizePromptsSubworkspace(transport, WS, {}, noopLog))
      .to.be.rejectedWith(ErrorWithStatusCode, /non-empty slices array/);
  });

  it('contains a project-listing failure — fails every requested slice instead of throwing '
    + 'an outer error', async () => {
    const transport = {
      listProjects: sinon.stub().rejects(Object.assign(new Error('upstream 502'), { status: 502 })),
    };

    const result = await handleFinalizePromptsSubworkspace(transport, WS, {
      slices: [
        { geoTargetId: 2840, languageCode: 'en' },
        { geoTargetId: 2276, languageCode: 'de' },
      ],
    }, noopLog);

    expect(result.slices).to.have.lengthOf(2);
    expect(result.slices[0]).to.include({
      geoTargetId: 2840, languageCode: 'en', outcome: FINALIZE_OUTCOME.FAILED,
    });
    expect(result.slices[1]).to.include({
      geoTargetId: 2276, languageCode: 'de', outcome: FINALIZE_OUTCOME.FAILED,
    });
  });

  it(
    'dedupes slices resolving to the SAME project — one finalize call, not one per slice',
    async () => {
      const transport = {
        listProjects: sinon.stub().resolves({
          items: [proj('shared-sub-proj', 2840, 'en')],
        }),
        publishProject: sinon.stub().resolves(),
        getPublishStatus: sinon.stub()
          .onFirstCall().resolves({ status: 'done', started_at: '2020-01-01T00:00:00Z' })
          .onSecondCall()
          .resolves({ status: 'done', started_at: '2020-01-01T00:00:01Z' }),
      };

      // Both slices resolve to the same subworkspace project because the fixture
      // lists only one project — a duplicate slice, or two slices sharing a
      // market, both hit this path.
      const result = await handleFinalizePromptsSubworkspace(transport, WS, {
        slices: [
          { geoTargetId: 2840, languageCode: 'en' },
          { geoTargetId: 2840, languageCode: 'en' },
        ],
      }, noopLog);

      expect(transport.publishProject).to.have.been.calledOnce;
      expect(transport.getPublishStatus).to.have.been.calledTwice;
      expect(result.slices).to.have.lengthOf(2);
      expect(result.slices[0].outcome).to.equal(FINALIZE_OUTCOME.PUBLISHED);
      expect(result.slices[1].outcome).to.equal(FINALIZE_OUTCOME.PUBLISHED);
    },
  );
});
