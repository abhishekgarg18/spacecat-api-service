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
import sinon from 'sinon';
import { createFinalizeOperation } from '../../../../src/support/serenity/handlers/prompts-finalize-operation.js';
import { SerenityTransportError } from '../../../../src/support/serenity/rest-transport.js';
import { handleFinalizePrompts } from '../../../../src/support/serenity/handlers/prompts-finalize.js';
import { ERROR_CODES } from '../../../../src/support/serenity/errors.js';

describe('keyed prompt finalize operations', () => {
  let sandbox;
  let rows;
  let expirations;
  let model;
  let context;
  let params;
  let transport;
  let log;
  const oldStart = '2026-10-20T10:00:00Z';
  const newStart = '2026-10-20T10:00:01Z';

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    rows = new Map();
    expirations = new Map();
    const entry = (key, response) => {
      let current = structuredClone(response);
      return {
        getKey: () => key,
        getExpiresAt: () => expirations.get(key),
        getResponse: () => structuredClone(current),
        setResponse: (next) => { current = structuredClone(next); },
        save: sandbox.stub().callsFake(async () => { rows.set(key, structuredClone(current)); }),
        remove: sandbox.stub().callsFake(async () => { rows.delete(key); }),
      };
    };
    model = {
      findActiveKey: sandbox.stub().callsFake(async (key) => (
        rows.has(key) ? entry(key, rows.get(key)) : null
      )),
      create: sandbox.stub().callsFake(async ({ key, response, expiresAt }) => {
        if (rows.has(key)) {
          throw Object.assign(new Error('unique'), { code: '23505' });
        }
        rows.set(key, structuredClone(response));
        expirations.set(key, expiresAt);
        return entry(key, response);
      }),
    };
    context = { dataAccess: { IdempotencyKey: model } };
    params = {
      orgId: 'org',
      brandId: 'brand',
      workspaceId: 'workspace',
      callerId: 'user',
      idempotencyKey: 'edit-operation-1',
      slices: [{ geoTargetId: 2840, languageCode: 'en' }],
    };
    transport = {
      publishProject: sandbox.stub().resolves(),
      getPublishStatus: sandbox.stub().resolves({ status: 'done', started_at: oldStart }),
    };
    log = { warn: sandbox.stub(), error: sandbox.stub() };
  });

  afterEach(() => sandbox.restore());

  const run = async (ctx, request, api, logger) => {
    const finalize = await createFinalizeOperation(ctx, request);
    return finalize(api, 'workspace', 'project', { log: logger });
  };

  it('starts once, observes running, confirms done on a later request and replays the result', async () => {
    transport.getPublishStatus.onCall(1).resolves({ status: 'running', started_at: newStart });
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    transport.getPublishStatus.resolves({ status: 'done', started_at: newStart });
    expect(await run(context, params, transport, log)).to.deep.equal({ outcome: 'published', publishStatus: 'done' });
    const reads = transport.getPublishStatus.callCount;
    expect((await run(context, params, transport, log)).outcome).to.equal('published');
    expect(transport.publishProject.callCount).to.equal(1);
    expect(transport.publishProject.firstCall.args).to.deep.equal(['workspace', 'project']);
    expect(transport.getPublishStatus.callCount).to.equal(reads);
    expect([...rows.values()].some((row) => row.phase === 'accepted')).to.equal(true);
    expect(new Set(expirations.values()).size).to.equal(1);
  });

  it('does not confuse the previous done result with completion, even across retries', async () => {
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('does not start while an earlier publish is running, then starts after it settles', async () => {
    transport.getPublishStatus.resolves({ status: 'running', started_at: oldStart });
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect(transport.publishProject.callCount).to.equal(0);
    transport.getPublishStatus.resolves({ status: 'done', started_at: oldStart });
    transport.getPublishStatus.onCall(2).resolves({ status: 'running', started_at: newStart });
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('concurrent requests only grant one caller permission to publish', async () => {
    await Promise.all([
      run(context, params, transport, log), run(context, params, transport, log),
    ]);
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('never restarts an ambiguously accepted publish', async () => {
    transport.publishProject.rejects(new Error('connection lost'));
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect(transport.publishProject.callCount).to.equal(1);
    expect(log.warn.callCount).to.equal(2);
    expect(log.warn.lastCall.args[1].operationKey).to.match(/^[a-f0-9]{64}$/);
  });

  it('allows retry after a definitive conflicting start, not after an accepted start', async () => {
    transport.publishProject.onCall(0).rejects(new SerenityTransportError(409, 'running'));
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    transport.publishProject.onCall(1).resolves();
    await run(context, params, transport, log);
    await run(context, params, transport, log);
    expect(transport.publishProject.callCount).to.equal(2);
  });

  it('fails closed before publishing if operation storage is unavailable', async () => {
    model.create.rejects(new Error('database down'));
    await expect(run(context, params, transport, log)).to.be.rejectedWith('database down');
    expect(transport.publishProject.callCount).to.equal(0);
  });

  it('cannot replay an operation with different slices', async () => {
    await run(context, params, transport, log);
    await expect(run(context, { ...params, slices: [{ geoTargetId: 2826, languageCode: 'en' }] }, transport, log))
      .to.be.rejectedWith('different finalize request');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('separates caller, brand and organization operation namespaces', async () => {
    await run(context, params, transport, log);
    await run(context, { ...params, callerId: 'another-user' }, transport, log);
    await run(context, { ...params, brandId: 'another-brand' }, transport, log);
    await run(context, { ...params, orgId: 'another-org' }, transport, log);
    expect(transport.publishProject.callCount).to.equal(4);
  });

  it('does not confirm a different attempt after observing this operation running', async () => {
    transport.getPublishStatus.onCall(1).resolves({ status: 'running', started_at: newStart });
    await run(context, params, transport, log);
    transport.getPublishStatus.resolves({ status: 'done', started_at: '2026-10-20T10:00:02Z' });
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('persists running-transition freshness across equal-resolution upstream timestamps', async () => {
    transport.getPublishStatus.onCall(1).resolves({ status: 'running', started_at: oldStart });
    await run(context, params, transport, log);
    expect((await run(context, params, transport, log)).outcome).to.equal('published');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('a new edit key can start another publication after an earlier operation completed', async () => {
    transport.getPublishStatus.onCall(1).resolves({ status: 'done', started_at: newStart });
    expect((await run(context, params, transport, log)).outcome).to.equal('published');
    await run(context, { ...params, idempotencyKey: 'edit-operation-2' }, transport, log);
    expect(transport.publishProject.callCount).to.equal(2);
  });

  it('never restarts after the accepted-state checkpoint fails', async () => {
    const { create } = model;
    model.create = sandbox.stub().callsFake(async (input) => {
      const record = await create(input);
      if (input.response.phase === 'starting') {
        record.save.rejects(new Error('checkpoint failed'));
      }
      return record;
    });
    await expect(run(context, params, transport, log)).to.be.rejectedWith('checkpoint failed');
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('fails closed on a confirmation checkpoint failure and retries only the status read', async () => {
    transport.getPublishStatus.onCall(1).resolves({ status: 'running', started_at: newStart });
    await run(context, params, transport, log);
    const { create } = model;
    model.create = sandbox.stub().callsFake(async (input) => {
      if (input.response.result) {
        throw new Error('confirmation checkpoint failed');
      }
      return create(input);
    });
    transport.getPublishStatus.resolves({ status: 'done', started_at: newStart });
    await expect(run(context, params, transport, log)).to.be.rejectedWith('confirmation checkpoint failed');
    model.create = create;
    expect((await run(context, params, transport, log)).outcome).to.equal('published');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('preserves accepted operations across transient status-read errors', async () => {
    transport.getPublishStatus.onCall(1).rejects(new Error('status temporarily unavailable'));
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    transport.getPublishStatus.resolves({ status: 'done', started_at: newStart });
    expect((await run(context, params, transport, log)).outcome).to.equal('published');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('returns a terminal failure without restarting the failed attempt', async () => {
    transport.getPublishStatus.onCall(1).resolves({ status: 'failed', started_at: newStart });
    const result = await run(context, params, transport, log);
    expect(result).to.include({ outcome: 'failed', permanent: true, publishStatus: 'failed' });
    expect(await run(context, params, transport, log)).to.deep.equal(result);
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('handles a never-published project without trusting a missing timestamp', async () => {
    transport.getPublishStatus.onCall(0).rejects(new SerenityTransportError(404, 'none'));
    transport.getPublishStatus.onCall(1).resolves({ status: 'done' });
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    transport.getPublishStatus.resolves({ status: 'done', started_at: newStart });
    expect((await run(context, params, transport, log)).outcome).to.equal('published');
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('does not start without a readable pre-publish baseline', async () => {
    transport.getPublishStatus.rejects(new Error('baseline unavailable'));
    expect((await run(context, params, transport, log)).outcome).to.equal('pending');
    expect(transport.publishProject.callCount).to.equal(0);
  });

  it('rejects a blank key before touching operation storage', async () => {
    await expect(createFinalizeOperation(context, { ...params, idempotencyKey: '' })).to.be.rejectedWith('Idempotency-Key');
    expect(model.create.callCount).to.equal(0);
  });

  it('rejects an oversized key before touching operation storage', async () => {
    await expect(createFinalizeOperation(context, { ...params, idempotencyKey: 'x'.repeat(257) })).to.be.rejectedWith('Idempotency-Key');
    expect(model.create.callCount).to.equal(0);
  });

  it('rejects empty slices before touching operation storage', async () => {
    await expect(createFinalizeOperation(context, { ...params, slices: [] })).to.be.rejectedWith('non-empty slices');
    expect(model.create.callCount).to.equal(0);
  });

  it('rejects too many slices before touching operation storage', async () => {
    await expect(createFinalizeOperation(context, { ...params, slices: Array(51).fill({}) })).to.be.rejectedWith('maxItems=50');
    expect(model.create.callCount).to.equal(0);
  });

  it('fails explicitly when operation storage is unavailable', async () => {
    await expect(createFinalizeOperation({}, params)).to.be.rejectedWith('storage unavailable');
    expect(model.create.callCount).to.equal(0);
  });

  it('refuses a resolved workspace different from the authorized scope', async () => {
    const finalize = await createFinalizeOperation(context, params);
    await expect(finalize(transport, 'another-workspace', 'project', { log })).to.be.rejectedWith('workspace changed');
    expect(transport.publishProject.callCount).to.equal(0);
  });

  it('does not delete an expired unique slot when no active winner can be loaded', async () => {
    model.create.rejects(Object.assign(new Error('expired unique slot'), { code: '23505' }));
    await expect(run(context, params, transport, log)).to.be.rejected.and.eventually.include({
      status: 503, code: 'finalizeOperationUnavailable',
    });
    expect(transport.publishProject.callCount).to.equal(0);
  });

  const assertDefinitiveRejection = async (status) => {
    transport.publishProject.rejects(new SerenityTransportError(status, 'rejected'));
    const result = await run(context, params, transport, log);
    expect(result).to.include({ outcome: 'failed', permanent: true });
    expect(await run(context, params, transport, log)).to.deep.equal(result);
    expect(transport.publishProject.callCount).to.equal(1);
  };
  it('stores a definitive 400 rejection as terminal and replays it', () => assertDefinitiveRejection(400));
  it('stores a definitive 403 rejection as terminal and replays it', () => assertDefinitiveRejection(403));
  it('stores a definitive 404 rejection as terminal and replays it', () => assertDefinitiveRejection(404));

  it('preserves the legacy quota result and error log on rejection and replay', async () => {
    transport.publishProject.rejects(new SerenityTransportError(429, 'limit exceeded'));
    const result = await run(context, params, transport, log);
    expect(result).to.deep.equal({
      outcome: 'failed',
      error: 'publish rejected: project or prompt limit exceeded',
      code: ERROR_CODES.PUBLISH_QUOTA_EXHAUSTED,
      permanent: true,
    });
    expect(log.error.callCount).to.equal(1);
    expect(log.error.firstCall.args[1]).to.deep.equal({ projectId: 'project', code: ERROR_CODES.PUBLISH_QUOTA_EXHAUSTED });
    expect(await run(context, params, transport, log)).to.deep.equal(result);
    expect(transport.publishProject.callCount).to.equal(1);
    expect(log.error.callCount).to.equal(1);
  });

  it('canonicalizes normalized pairs, property order, and duplicate slices', async () => {
    await run(context, params, transport, log);
    await run(context, {
      ...params,
      slices: [
        { languageCode: 'en', geoTargetId: '2840' }, { geoTargetId: 2840, languageCode: 'en' },
      ],
    }, transport, log);
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('does not consume a key for invalid slices', async () => {
    await expect(createFinalizeOperation(context, { ...params, slices: [{ geoTargetId: -1 }] })).to.be.rejectedWith('required');
    expect(model.create.callCount).to.equal(0);
    await run(context, params, transport, log);
    expect(transport.publishProject.callCount).to.equal(1);
  });

  it('rejects unresolved caller identities rather than sharing an unknown namespace', async () => {
    await expect(createFinalizeOperation(context, { ...params, callerId: 'unknown' })).to.be.rejectedWith('caller identity');
    expect(model.create.callCount).to.equal(0);
  });

  it('contains a permanent baseline rejection while confirming a sibling project', async () => {
    const slices = [{ geoTargetId: 2840, languageCode: 'en' }, { geoTargetId: 2826, languageCode: 'en' }];
    const finalizeProject = await createFinalizeOperation(context, { ...params, slices });
    transport.getPublishStatus.callsFake(async (_, projectId) => {
      if (projectId === 'blocked') {
        throw new SerenityTransportError(403, 'forbidden');
      }
      return { status: 'done', started_at: transport.publishProject.callCount ? newStart : oldStart };
    });
    const result = await handleFinalizePrompts(transport, {
      BrandSemrushProject: {
        allByBrandId: sandbox.stub().resolves([
          { getGeoTargetId: () => 2840, getLanguageCode: () => 'en', getSemrushProjectId: () => 'blocked' },
          { getGeoTargetId: () => 2826, getLanguageCode: () => 'en', getSemrushProjectId: () => 'healthy' },
        ]),
      },
    }, 'brand', 'workspace', { slices }, log, { finalizeProject });
    expect(result.slices[0]).to.include({ outcome: 'failed' });
    expect(result.slices[1]).to.include({ outcome: 'published', publishStatus: 'done' });
    expect(transport.publishProject.callCount).to.equal(1);
    expect(transport.publishProject.firstCall.args[1]).to.equal('healthy');
  });

  it('waits for sibling acceptance checkpoints when another project loses its 409 cleanup', async () => {
    const slices = [{ geoTargetId: 2840, languageCode: 'en' }, { geoTargetId: 2826, languageCode: 'en' }];
    const { create } = model;
    model.create = sandbox.stub().callsFake(async (input) => {
      const record = await create(input);
      record.remove.rejects(new Error('cleanup failed'));
      return record;
    });
    const finalizeProject = await createFinalizeOperation(context, { ...params, slices });
    transport.publishProject.callsFake(async (_, projectId) => {
      if (projectId === 'blocked') {
        throw new SerenityTransportError(409, 'running');
      }
    });
    const result = await handleFinalizePrompts(transport, {
      BrandSemrushProject: {
        allByBrandId: sandbox.stub().resolves(slices.map((slice, index) => ({
          getGeoTargetId: () => slice.geoTargetId,
          getLanguageCode: () => 'en',
          getSemrushProjectId: () => (index === 0 ? 'blocked' : 'healthy'),
        }))),
      },
    }, 'brand', 'workspace', { slices }, log, { finalizeProject });
    expect(result.slices).to.have.length(2);
    expect(result.slices.map((slice) => slice.outcome)).to.deep.equal(['pending', 'pending']);
    expect([...rows.values()].filter((row) => row.phase === 'accepted')).to.have.length(1);
    expect(transport.publishProject.callCount).to.equal(2);
  });

  it('retains a sibling success when an accepted project loses its checkpoint', async () => {
    const slices = [{ geoTargetId: 2840, languageCode: 'en' }, { geoTargetId: 2826, languageCode: 'en' }];
    const { create } = model;
    model.create = sandbox.stub().callsFake(async (input) => {
      const record = await create(input);
      if (input.response.baselineStartedAt === oldStart) {
        record.save.rejects(new Error('acceptance checkpoint failed'));
      }
      return record;
    });
    const started = new Set();
    transport.publishProject.callsFake(async (_, projectId) => {
      started.add(projectId);
    });
    transport.getPublishStatus.callsFake(async (_, projectId) => {
      const baseline = projectId === 'blocked' ? oldStart : '2026-10-20T10:00:00.500Z';
      return { status: 'done', started_at: started.has(projectId) ? newStart : baseline };
    });
    const finalizeProject = await createFinalizeOperation(context, { ...params, slices });
    const dataAccess = {
      BrandSemrushProject: {
        allByBrandId: sandbox.stub().resolves(slices.map((slice, index) => ({
          getGeoTargetId: () => slice.geoTargetId,
          getLanguageCode: () => 'en',
          getSemrushProjectId: () => (index === 0 ? 'blocked' : 'healthy'),
        }))),
      },
    };
    const result = await handleFinalizePrompts(transport, dataAccess, 'brand', 'workspace', { slices }, log, { finalizeProject });
    expect(result.slices.map((slice) => slice.outcome)).to.deep.equal(['pending', 'published']);
    const replay = await handleFinalizePrompts(transport, dataAccess, 'brand', 'workspace', { slices }, log, { finalizeProject });
    expect(replay.slices.map((slice) => slice.outcome)).to.deep.equal(['pending', 'published']);
    expect(transport.publishProject.callCount).to.equal(2);
  });

  it('does not let a slower running replay overwrite a concurrent terminal confirmation', async () => {
    transport.getPublishStatus.onCall(1).resolves({ status: 'running', started_at: newStart });
    await run(context, params, transport, log);
    let releaseSlow;
    let signalRead;
    const slowReadStarted = new Promise((resolve) => {
      signalRead = resolve;
    });
    transport.getPublishStatus.onCall(2).callsFake(() => new Promise((resolve) => {
      releaseSlow = () => resolve({ status: 'running', started_at: newStart });
      signalRead();
    }));
    const slow = run(context, params, transport, log);
    try {
      await slowReadStarted;
      transport.getPublishStatus.onCall(3).resolves({ status: 'done', started_at: newStart });
      expect((await run(context, params, transport, log)).outcome).to.equal('published');
    } finally {
      releaseSlow();
      await slow;
    }
    const reads = transport.getPublishStatus.callCount;
    expect((await run(context, params, transport, log)).outcome).to.equal('published');
    expect(transport.getPublishStatus.callCount).to.equal(reads);
    expect(transport.publishProject.callCount).to.equal(1);
    expect([...rows.values()].filter((row) => row.result?.outcome === 'published')).to.have.length(1);
  });
});
