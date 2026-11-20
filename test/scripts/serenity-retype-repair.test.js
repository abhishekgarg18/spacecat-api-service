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
import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync,
  statSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import childProcess, { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  elementsMatch, openJournal, parseOptions, planProject, readInventory, retry,
  releaseAbandonedLock, runRepair, verifyInventory,
} from '../../scripts/serenity-retype-repair.mjs';
import { createSerenityTransport } from '../../src/support/serenity/rest-transport.js';
import { confirmPublished } from '../../src/support/serenity/handlers/classify-prompts-job.js';

const scope = {
  environment: 'prod',
  orgId: 'd69c1133-041b-44cf-b94b-403f2da4ef84',
  brandId: '6a7e247d-aa98-4d3b-82c0-c10da57dd14c',
  workspaceId: '2cd4063f-cb58-4d96-8844-15ed51850c3b',
  projectIds: ['c9aa2ff9-f562-496f-844c-215947c9b9e1'],
};
const typeIds = { branded: 'type-b', 'non-branded': 'type-n' };
const makeProject = () => ({
  id: scope.projectIds[0],
  settings: { ai: { location: { id: 2356 }, language: { name: 'en' } } },
});
const makeBrand = () => ({
  id: scope.brandId,
  semrushSubWorkspaceId: scope.workspaceId,
  name: 'example.com',
  brandAliases: [{ name: 'Piramal Finance', regions: ['IN'] }],
});
const makeRow = (id = 'prompt-1', name = 'Piramal Finance loan') => ({
  id,
  name,
  metadata: { created_at: '2026-09-01', updated_at: '2026-09-01' },
  tagIds: ['category-branded', 'intent-info', 'origin-human', 'source-config', 'type-n'],
});
const wireRow = (row) => ({ ...row, tags: row.tagIds.map((id) => ({ id })) });

describe('Scoped type-only repair', () => {
  let sandbox;
  let runtime;
  let journal;
  let live;
  let draft;
  let state;
  let publishIndex;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    live = [makeRow(), makeRow('prompt-2', 'Piramal Finance eligibility')];
    draft = structuredClone(live);
    state = null;
    publishIndex = 0;
    journal = {
      load: () => structuredClone(state),
      save: (next) => { state = structuredClone(next); },
    };
    runtime = {
      delay: sandbox.stub().resolves(),
      readBrand: sandbox.stub().callsFake(async () => makeBrand()),
      readElements: sandbox.stub().callsFake(async (projectId, tag) => {
        const id = tag === 'type__branded' ? 'type-b' : 'type-n';
        const rows = tag ? live.filter((row) => row.tagIds.includes(id)) : live;
        return { count: rows.length, prompts: rows.map((row) => ({ prompt: row.name })) };
      }),
      publish: sandbox.stub().callsFake(async (transport, workspaceId, projectId) => {
        await transport.publishProject(workspaceId, projectId);
        return { published: true };
      }),
      transport: {
        listProjects: sandbox.stub().callsFake(async () => ({ items: [makeProject()] })),
        listPromptsByTags: sandbox.stub().callsFake(async (ws, pid, { page, limit }) => ({
          page,
          total: live.length,
          items: live.slice((page - 1) * limit, page * limit).map(wireRow),
        })),
        listProjectTags: sandbox.stub().callsFake(async (ws, pid, options) => ({
          page: 1,
          total: options.parentId ? 2 : 1,
          items: options.parentId
            ? [{ id: 'type-b', name: 'branded' }, { id: 'type-n', name: 'non-branded' }]
            : [{ id: 'type-root', name: 'type' }],
        })),
        getPublishStatus: sandbox.stub().callsFake(async () => ({
          status: 'done', started_at: `2026-10-08T08:${String(publishIndex).padStart(2, '0')}:00Z`,
        })),
        publishProject: sandbox.stub().callsFake(async () => {
          live = structuredClone(draft);
          publishIndex += 1;
        }),
        updatePromptTagsByIds: sandbox.stub().callsFake(async (ws, pid, items) => {
          for (const item of items) {
            const row = draft.find((candidate) => candidate.id === item.id);
            if (row) {
              row.tagIds = [...item.references];
            }
          }
        }),
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('defaults to dry-run, evaluating every row without writing or publishing', async () => {
    const result = await runRepair(runtime, scope);
    expect(result.summaries[0]).to.include({ total: 2, changes: 2, brandedAfter: 2 });
    expect(runtime.transport.updatePromptTagsByIds.called).to.equal(false);
    expect(runtime.transport.publishProject.called).to.equal(false);
    expect(state).to.equal(null);
  });

  it('publishes canary before bulk and preserves text, metadata and all non-type tags', async () => {
    const before = structuredClone(live);
    const result = await runRepair(runtime, scope, {
      apply: true, maintenanceConfirmed: true, journal,
    });
    expect(result.mode).to.equal('verified');
    expect(result.remainingChanges).to.equal(0);
    expect(runtime.transport.publishProject.callCount).to.equal(2);
    expect(runtime.transport.updatePromptTagsByIds.firstCall.args[2]).to.deep.equal([{
      id: 'prompt-1',
      replace: true,
      references: ['category-branded', 'intent-info', 'origin-human', 'source-config', 'type-b'],
    }]);
    for (let i = 0; i < before.length; i += 1) {
      expect(live[i]).to.deep.equal({
        ...before[i],
        tagIds: [
          'category-branded', 'intent-info', 'origin-human', 'source-config', 'type-b',
        ],
      });
    }
    expect(Object.values(state.progress).every((phase) => phase.stage === 'complete')).to.equal(true);
  });

  it('requires maintenance acknowledgement and matching ownership before writes', async () => {
    await expect(runRepair(runtime, scope, { apply: true, journal })).to.be.rejectedWith('Apply requires');
    runtime.readBrand.resolves({ ...makeBrand(), semrushSubWorkspaceId: 'other' });
    await expect(runRepair(runtime, scope)).to.be.rejectedWith('ownership mismatch');
    expect(runtime.transport.updatePromptTagsByIds.called).to.equal(false);
  });

  it('evaluates empty projects without writing or publishing', async () => {
    live = [];
    draft = [];
    const result = await runRepair(runtime, scope, {
      apply: true, maintenanceConfirmed: true, journal,
    });
    expect(result.summaries[0]).to.include({ total: 0, changes: 0 });
    expect(runtime.transport.publishProject.called).to.equal(false);
  });

  it('requires existing unambiguous type taxonomy instead of creating tags', async () => {
    runtime.transport.listProjectTags.resolves({ items: [], total: 0, page: 1 });
    await expect(runRepair(runtime, scope)).to.be.rejectedWith('type root');
    expect(runtime.transport.updatePromptTagsByIds.called).to.equal(false);
  });

  it('uses aliases across markets, repairs multiple type selections and ignores category/Branded', () => {
    const row = makeRow();
    row.tagIds.push('type-b');
    const planned = planProject([row], makeBrand(), makeProject(), typeIds);
    expect(planned.updates[0].references).to.include('category-branded');
    expect(planned.updates[0].references).to.include('type-b').and.not.include('type-n');
    const otherMarket = { ...makeBrand(), brandAliases: [{ name: 'Piramal Finance', regions: ['US'] }] };
    const crossMarket = planProject([makeRow()], otherMarket, makeProject(), typeIds);
    expect(crossMarket.updates).to.have.length(1);
    expect(crossMarket.updates[0].references).to.include('category-branded');
    expect(crossMarket.updates[0].references).to.include('type-b').and.not.include('type-n');
  });

  it('plans a null-ID country project whose name is not the Google country name (LLMO-10149)', () => {
    const project = makeProject();
    project.settings.ai.location = { id: null, name: 'Republic of India' };
    project.settings.ai.country = { code: 'in' };
    const planned = planProject([makeRow()], makeBrand(), project, typeIds);
    expect(planned.geoTargetId).to.equal(2356);
  });

  it('applies to a null-ID country project: the drift check reads it as its country (LLMO-10149)', async () => {
    const nullIdProject = () => {
      const project = makeProject();
      project.settings.ai.location = { id: null, name: 'Republic of India' };
      project.settings.ai.country = { code: 'in' };
      return project;
    };
    runtime.transport.listProjects.callsFake(async () => ({ items: [nullIdProject()] }));
    const result = await runRepair(runtime, scope, {
      apply: true, maintenanceConfirmed: true, journal,
    });
    expect(result.mode).to.equal('verified');
    expect(result.remainingChanges).to.equal(0);
    expect(runtime.transport.publishProject.callCount).to.equal(2);
  });

  it('rejects missing/duplicate prompt IDs, changing totals and unresolved tag references', async () => {
    runtime.transport.listPromptsByTags.resolves({
      page: 1, total: 3, items: [wireRow(makeRow()), wireRow(makeRow())],
    });
    await expect(readInventory(runtime.transport, scope.workspaceId, scope.projectIds[0]))
      .to.be.rejectedWith('Duplicate prompt');
    runtime.transport.listPromptsByTags.resolves({ page: 1, total: 1, items: [] });
    await expect(readInventory(runtime.transport, scope.workspaceId, scope.projectIds[0]))
      .to.be.rejectedWith('Truncated');
    runtime.transport.listPromptsByTags.resolves({
      page: 1, total: 1, items: [{ ...wireRow(makeRow()), tags: ['unresolved-name'] }],
    });
    await expect(readInventory(runtime.transport, scope.workspaceId, scope.projectIds[0]))
      .to.be.rejectedWith('Unresolved tag');
  });

  it('reads all pages and rejects inventory drift', async () => {
    live = Array.from({ length: 205 }, (_, i) => makeRow(`row-${i}`));
    expect(await readInventory(runtime.transport, scope.workspaceId, scope.projectIds[0]))
      .to.have.length(205);
    runtime.transport.listPromptsByTags.onCall(3).resolves({ page: 2, total: 206, items: [] });
    await expect(readInventory(runtime.transport, scope.workspaceId, scope.projectIds[0]))
      .to.be.rejectedWith('total changed');
  });

  it('refuses alias drift before staging writes', async () => {
    runtime.readBrand.onCall(1).resolves({ ...makeBrand(), brandAliases: [] });
    await expect(runRepair(runtime, scope, { apply: true, maintenanceConfirmed: true, journal }))
      .to.be.rejectedWith('aliases changed');
    expect(runtime.transport.updatePromptTagsByIds.called).to.equal(false);
  });

  it('stops before the next singleton if aliases drift between bulk writes', async () => {
    live.push(makeRow('prompt-3', 'Piramal Finance fees'));
    draft = structuredClone(live);
    runtime.transport.updatePromptTagsByIds.callsFake(async (ws, pid, items) => {
      draft.find((row) => row.id === items[0].id).tagIds = items[0].references;
      if (runtime.transport.updatePromptTagsByIds.callCount === 2) {
        runtime.readBrand.resolves({ ...makeBrand(), brandAliases: [] });
      }
    });
    await expect(runRepair(runtime, scope, { apply: true, maintenanceConfirmed: true, journal }))
      .to.be.rejectedWith('aliases changed');
    expect(runtime.transport.updatePromptTagsByIds.callCount).to.equal(2);
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
    expect(live[2].tagIds).to.include('type-n');
  });

  it('detects silent skipped IDs after a 204-shaped acknowledgement', async () => {
    runtime.transport.updatePromptTagsByIds.resolves();
    await expect(runRepair(runtime, scope, { apply: true, maintenanceConfirmed: true, journal }))
      .to.be.rejectedWith('preservation failed');
    expect(runtime.transport.publishProject.callCount).to.equal(1);
    expect(state.progress[`${scope.projectIds[0]}:canary`].stage).to.equal('publishing');
    await expect(runRepair(runtime, scope, { apply: true, maintenanceConfirmed: true, journal }))
      .to.be.rejectedWith('preservation failed');
    expect(runtime.transport.publishProject.callCount).to.equal(1);
    expect(runtime.transport.updatePromptTagsByIds.callCount).to.equal(1);
  });

  it('resumes partially staged phases without losing original metadata', async () => {
    live.push(makeRow('prompt-3', 'Piramal Finance fees'));
    draft = structuredClone(live);
    const before = structuredClone(live);
    runtime.transport.updatePromptTagsByIds.onCall(2).rejects(new Error('interrupted staging'));
    await expect(runRepair(runtime, scope, { apply: true, maintenanceConfirmed: true, journal }))
      .to.be.rejectedWith('interrupted staging');
    expect(draft.filter((row) => row.tagIds.includes('type-b'))).to.have.length(2);
    expect(live.filter((row) => row.tagIds.includes('type-b'))).to.have.length(1);
    runtime.transport.updatePromptTagsByIds.resetBehavior();
    runtime.transport.updatePromptTagsByIds.callsFake(async (ws, pid, items) => {
      for (const item of items) {
        draft.find((row) => row.id === item.id).tagIds = item.references;
      }
    });
    const result = await runRepair(runtime, scope, {
      apply: true, maintenanceConfirmed: true, journal,
    });
    expect(result.remainingChanges).to.equal(0);
    expect(runtime.transport.updatePromptTagsByIds.callCount).to.equal(5);
    expect(live).to.deep.equal(before.map((row) => ({
      ...row,
      tagIds: [...row.tagIds.filter((id) => id !== 'type-n'), 'type-b'].sort(),
    })));
  });

  it('can resume after the real helper cannot read its pre-POST baseline', async () => {
    live = [makeRow()];
    draft = structuredClone(live);
    runtime.publish = confirmPublished;
    let failBaseline = true;
    runtime.transport.getPublishStatus.callsFake(async () => {
      const progress = state?.progress[`${scope.projectIds[0]}:canary`];
      if (failBaseline && progress?.stage === 'publishing' && progress.postAttempted === false) {
        failBaseline = false;
        throw Object.assign(new Error('unavailable'), { status: 403 });
      }
      return {
        status: 'done', started_at: `2026-10-08T08:${String(publishIndex).padStart(2, '0')}:00Z`,
      };
    });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
    expect(runtime.transport.publishProject.called).to.equal(false);
    expect(state.progress[`${scope.projectIds[0]}:canary`]).to.include({
      stage: 'written', postAttempted: false, accepted: false,
    });
    await runRepair(runtime, scope, options);
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
    expect(runtime.transport.updatePromptTagsByIds.calledOnce).to.equal(true);
  });

  it('resumes a durable pre-POST interruption but refuses an older unknown-attempt marker', async () => {
    live = [makeRow()];
    draft = structuredClone(live);
    runtime.publish.resolves({ published: false });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
    const progress = state.progress[`${scope.projectIds[0]}:canary`];
    progress.stage = 'publishing';
    delete progress.postAttempted;
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('no durable acceptance');
    expect(runtime.transport.publishProject.called).to.equal(false);
    progress.postAttempted = false;
    runtime.publish = confirmPublished;
    await runRepair(runtime, scope, options);
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
    expect(runtime.transport.updatePromptTagsByIds.calledOnce).to.equal(true);
  });

  it('exposes a pre-POST checkpoint I/O failure without sending a publish request', async () => {
    live = [makeRow()];
    draft = structuredClone(live);
    runtime.publish = confirmPublished;
    journal.save = (next) => {
      const progress = next.progress[`${scope.projectIds[0]}:canary`];
      if (progress?.postAttempted) {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      state = structuredClone(next);
    };
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('ENOSPC');
    expect(runtime.transport.publishProject.called).to.equal(false);
    expect(state.progress[`${scope.projectIds[0]}:canary`].postAttempted).to.equal(false);
    journal.save = (next) => {
      state = structuredClone(next);
    };
    await runRepair(runtime, scope, options);
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
  });

  it('reports both a publication rejection and a failed rejection checkpoint', async () => {
    runtime.publish = confirmPublished;
    runtime.transport.publishProject.onFirstCall()
      .rejects(Object.assign(new Error('rejected'), { status: 429 }));
    journal.save = (next) => {
      if (next.progress[`${scope.projectIds[0]}:canary`]?.postRejected) {
        throw Object.assign(new Error('checkpoint denied'), { code: 'EACCES' });
      }
      state = structuredClone(next);
    };
    await expect(runRepair(runtime, scope, { apply: true, maintenanceConfirmed: true, journal }))
      .to.be.rejectedWith('EACCES; rejection HTTP 429');
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
    expect(state.progress[`${scope.projectIds[0]}:canary`].postRejected).to.equal(false);
  });

  [403, 429].forEach((status) => {
    it(`can resume after a definitive HTTP ${status} publication rejection`, async () => {
      live = [makeRow()];
      draft = structuredClone(live);
      runtime.publish = confirmPublished;
      runtime.transport.publishProject.onFirstCall().rejects(Object.assign(new Error('rejected'), {
        status,
      }));
      const options = { apply: true, maintenanceConfirmed: true, journal };
      await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
      expect(state.progress[`${scope.projectIds[0]}:canary`]).to.include({
        stage: 'written', postAttempted: true, postRejected: true, accepted: false,
      });
      await runRepair(runtime, scope, options);
      expect(runtime.transport.publishProject.callCount).to.equal(2);
      expect(runtime.transport.updatePromptTagsByIds.calledOnce).to.equal(true);
    });
  });

  [429, 409].forEach((status) => {
    it(`handles a real-helper 409 followed by HTTP ${status} without an unsafe third POST`, async () => {
      live = [makeRow()];
      draft = structuredClone(live);
      runtime.publish = confirmPublished;
      runtime.transport.publishProject.onFirstCall()
        .rejects(Object.assign(new Error('conflict'), { status: 409 }));
      runtime.transport.publishProject.onSecondCall()
        .rejects(Object.assign(new Error('rejected'), { status }));
      runtime.transport.getPublishStatus.callsFake(async () => {
        const attempt = runtime.transport.publishProject.callCount;
        let minute = '00';
        if (attempt > 0) {
          minute = '01';
        }
        if (attempt >= 3) {
          minute = '02';
        }
        return { status: 'done', started_at: `2026-10-08T08:${minute}:00Z` };
      });
      const options = { apply: true, maintenanceConfirmed: true, journal };
      await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
      expect(runtime.transport.publishProject.callCount).to.equal(2);
      if (status === 409) {
        await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('no durable acceptance');
        expect(runtime.transport.publishProject.callCount).to.equal(2);
      } else {
        state.progress[`${scope.projectIds[0]}:canary`].stage = 'publishing';
        await runRepair(runtime, scope, options);
        expect(runtime.transport.publishProject.callCount).to.equal(3);
      }
    });
  });

  it('retains the conflicting attempt baseline before an accepted interrupted retry', async () => {
    live = [makeRow()];
    draft = structuredClone(live);
    runtime.publish = confirmPublished;
    runtime.transport.publishProject.onFirstCall()
      .rejects(Object.assign(new Error('conflict'), { status: 409 }));
    runtime.transport.getPublishStatus.callsFake(async () => {
      const attempt = runtime.transport.publishProject.callCount;
      if (attempt === 2) {
        throw Object.assign(new Error('poll interrupted'), { status: 403 });
      }
      return {
        status: 'done',
        started_at: attempt === 0 ? '2026-10-08T08:00:00Z' : '2026-10-08T08:01:00Z',
      };
    });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
    expect(state.progress[`${scope.projectIds[0]}:canary`].baseline.started_at)
      .to.equal('2026-10-08T08:01:00Z');
    runtime.transport.getPublishStatus.resolves({
      status: 'done', started_at: '2026-10-08T08:01:00Z',
    });
    await expect(runRepair(runtime, scope, { ...options, publishTimeoutMs: 0 }))
      .to.be.rejectedWith('did not settle');
    runtime.transport.getPublishStatus.resolves({
      status: 'done', started_at: '2026-10-08T08:02:00Z',
    });
    await runRepair(runtime, scope, options);
    expect(runtime.transport.publishProject.callCount).to.equal(2);
  });

  it('does not automatically republish after an ambiguous publication response', async () => {
    runtime.transport.publishProject.onFirstCall().rejects(new Error('response lost'));
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('response lost');
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('no durable acceptance');
    expect(runtime.transport.publishProject.callCount).to.equal(1);
  });

  [408, 503].forEach((status) => {
    it(`does not retry HTTP ${status} without durable acceptance from the real helper`, async () => {
      live = [makeRow()];
      draft = structuredClone(live);
      runtime.publish = confirmPublished;
      runtime.transport.publishProject.callsFake(async () => {
        live = structuredClone(draft);
        publishIndex += 1;
        throw Object.assign(new Error('response lost'), { status });
      });
      const options = { apply: true, maintenanceConfirmed: true, journal };
      await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
      await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('no durable acceptance');
      expect(runtime.transport.publishProject.calledOnce).to.equal(true);
    });
  });

  it('keeps an ambiguous 503 fail-closed after interruption during real-helper polling', async () => {
    live = [makeRow()];
    draft = structuredClone(live);
    runtime.publish = confirmPublished;
    runtime.transport.publishProject.callsFake(async () => {
      publishIndex += 1;
      throw Object.assign(new Error('response lost'), { status: 503 });
    });
    runtime.transport.getPublishStatus.callsFake(async () => {
      if (publishIndex > 0) {
        throw Object.assign(new Error('poll interrupted'), { status: 403 });
      }
      return { status: 'done', started_at: '2026-10-08T08:00:00Z' };
    });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('no durable acceptance');
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
  });

  it('polls an accepted interrupted publication without another POST', async () => {
    runtime.publish.callsFake(async (transport, workspaceId, projectId) => {
      await transport.publishProject(workspaceId, projectId);
      throw new Error('interrupted confirmation');
    });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('interrupted confirmation');
    expect(state.progress[`${scope.projectIds[0]}:canary`].accepted).to.equal(true);
    runtime.publish.callsFake(async (transport, workspaceId, projectId) => {
      await transport.publishProject(workspaceId, projectId);
      return { published: true };
    });
    await runRepair(runtime, scope, options);
    expect(runtime.transport.publishProject.callCount).to.equal(2);
  });

  ['failed', 'timed_out', null, 'done'].forEach((status) => {
    it(`fails explicitly when accepted interrupted publication resumes with ${status}`, async () => {
      runtime.publish.callsFake(async (transport, workspaceId, projectId) => {
        await transport.publishProject(workspaceId, projectId);
        throw new Error('interrupted confirmation');
      });
      const options = {
        apply: true, maintenanceConfirmed: true, journal, publishTimeoutMs: 0,
      };
      await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('interrupted confirmation');
      const { baseline } = state.progress[`${scope.projectIds[0]}:canary`];
      runtime.transport.getPublishStatus.resolves(status ? { ...baseline, status } : null);
      const failure = {
        failed: 'Publication failed', timed_out: 'Publication failed', done: 'did not settle',
      }[status] ?? 'Unusable publication status';
      await expect(runRepair(runtime, scope, options)).to.be.rejectedWith(failure);
      expect(runtime.transport.publishProject.calledOnce).to.equal(true);
    });
  });

  it('does not use another running attempt as equal-timestamp baseline evidence', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.parse('2026-10-08T08:00:00Z') });
    runtime.publish.callsFake(async (transport, workspaceId, projectId) => {
      await transport.publishProject(workspaceId, projectId);
      throw new Error('interrupted confirmation');
    });
    const options = {
      apply: true, maintenanceConfirmed: true, journal, publishTimeoutMs: 20,
    };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('interrupted confirmation');
    const { baseline } = state.progress[`${scope.projectIds[0]}:canary`];
    let reads = 0;
    runtime.transport.getPublishStatus.callsFake(async () => {
      reads += 1;
      return reads === 1
        ? { status: 'running', started_at: '2026-10-08T08:10:00Z' } : baseline;
    });
    runtime.delay.callsFake(async () => {
      await clock.tickAsync(10);
    });
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('did not settle');
    expect(state.progress[`${scope.projectIds[0]}:canary`].observedRunning).to.equal(undefined);
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
  });

  it('integrates the real shared publication confirmation helper', async () => {
    live = [makeRow()];
    draft = structuredClone(live);
    runtime.publish = confirmPublished;
    const result = await runRepair(runtime, scope, {
      apply: true, maintenanceConfirmed: true, journal,
    });
    expect(result.remainingChanges).to.equal(0);
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
  });

  it('journals same-timestamp running evidence from the real helper for interrupted resume', async () => {
    const clock = sandbox.useFakeTimers({ now: Date.parse('2026-10-08T08:00:00Z') });
    live = [makeRow()];
    draft = structuredClone(live);
    runtime.publish = confirmPublished;
    let statusReads = 0;
    let interrupted = true;
    runtime.transport.getPublishStatus.callsFake(async () => {
      const response = { status: 'done', started_at: '2026-10-08T08:00:00Z' };
      if (publishIndex > 0 && interrupted) {
        statusReads += 1;
        if (statusReads === 1) {
          return { ...response, status: 'running' };
        }
        const error = new Error('interrupted observation');
        error.status = 403;
        throw error;
      }
      return response;
    });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    const rejection = expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
    await clock.tickAsync(6000);
    await rejection;
    expect(state.progress[`${scope.projectIds[0]}:canary`].observedRunning).to.equal(true);
    interrupted = false;
    await runRepair(runtime, scope, options);
    expect(runtime.transport.publishProject.calledOnce).to.equal(true);
  });

  it('rejects corrupt checkpoints and scope changes without staging writes', async () => {
    runtime.publish.resolves({ published: false });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('not confirmed');
    state.plans[0].rows[0].name = 'changed snapshot';
    const calls = runtime.transport.updatePromptTagsByIds.callCount;
    await expect(runRepair(runtime, scope, options)).to.be.rejectedWith('snapshot integrity');
    expect(runtime.transport.updatePromptTagsByIds.callCount).to.equal(calls);
  });

  it('fails rather than completing on publication failure or truncated Elements membership', async () => {
    runtime.publish.resolves({ published: false });
    await expect(runRepair(runtime, scope, { apply: true, maintenanceConfirmed: true, journal }))
      .to.be.rejectedWith('not confirmed');
    expect(state.progress[`${scope.projectIds[0]}:canary`].stage).to.equal('written');
    expect(elementsMatch(
      { count: 1, prompts: [{ prompt: 'same' }] },
      [makeRow('1', 'same'), makeRow('2', 'same')],
    )).to.equal(false);
    runtime.readElements.resolves({ count: 0, prompts: [] });
    journal.load = () => null;
    await expect(runRepair(runtime, scope, {
      apply: true, maintenanceConfirmed: true, journal, elementsTimeoutMs: 0,
    })).to.be.rejectedWith('Elements did not reconcile');
  });

  it('waits for Elements lag and verifies completed checkpoints without additional writes', async () => {
    runtime.readElements.onFirstCall().resolves({ count: 0, prompts: [] });
    const options = { apply: true, maintenanceConfirmed: true, journal };
    await runRepair(runtime, scope, options);
    expect(runtime.delay.calledWith(2000)).to.equal(true);
    const calls = runtime.transport.updatePromptTagsByIds.callCount;
    await runRepair(runtime, scope, options);
    expect(runtime.transport.updatePromptTagsByIds.callCount).to.equal(calls);
  });

  it('rejects changed text or metadata in published inventory', () => {
    expect(() => verifyInventory([{ ...makeRow(), name: 'changed' }], [makeRow()], 'project'))
      .to.throw('preservation failed');
    expect(() => verifyInventory([{ ...makeRow(), metadata: {} }], [makeRow()], 'project'))
      .to.throw('preservation failed');
  });

  it('refreshes expired auth and respects exposed Retry-After without hiding permanent failures', async () => {
    const operation = sandbox.stub().onFirstCall().rejects({ status: 401 }).onSecondCall()
      .resolves(1);
    const refresh = sandbox.stub().resolves();
    const delay = sandbox.stub().resolves();
    expect(await retry(operation, { refresh, delay })).to.equal(1);
    expect(refresh.calledOnce).to.equal(true);
    operation.reset();
    operation.onFirstCall().rejects({ status: 429, retryAfter: '2' }).onSecondCall().resolves(2);
    expect(await retry(operation, { delay })).to.equal(2);
    expect(delay.calledWith(2000)).to.equal(true);
    operation.reset();
    operation.rejects({ status: 429 });
    await expect(retry(operation, { delay })).to.be.rejected;
    expect(operation.callCount).to.equal(1);
    operation.reset();
    operation.rejects({ status: 403 });
    await expect(retry(operation, { delay })).to.be.rejected;
    expect(operation.callCount).to.equal(1);
  });

  it('validates exact CLI scope and requires explicit apply acknowledgement', () => {
    const args = ['--env', 'prod', '--org-id', scope.orgId, '--brand-id', scope.brandId,
      '--workspace-id', scope.workspaceId, '--project-ids', scope.projectIds.join(',')];
    expect(parseOptions(args).values.apply).to.equal(false);
    expect(() => parseOptions([...args, '--apply'])).to.throw('Apply requires');
    expect(() => parseOptions([...args, '--project-ids', 'not-a-uuid'])).to.throw('valid UUIDs');
    expect(() => parseOptions([...args, '--recover-lock'])).to.throw('Lock recovery requires');
    expect(() => parseOptions([...args, '--recover-lock', '--maintenance-confirmed',
      '--state-dir', '/private/state', '--apply'])).to.throw('Lock recovery requires');
  });

  it('sends only full tag references through the real typed transport', async () => {
    const fetchStub = sandbox.stub(globalThis, 'fetch').resolves(new Response(null, { status: 204 }));
    const transport = createSerenityTransport({
      env: { SEMRUSH_PROJECTS_BASE_URL: 'https://www.semrush.com' }, imsToken: 'test-token',
    });
    const update = planProject([makeRow()], makeBrand(), makeProject(), typeIds).updates[0];
    await transport.updatePromptTagsByIds(scope.workspaceId, scope.projectIds[0], [update]);
    const request = fetchStub.firstCall.args[0];
    expect(request.method).to.equal('PUT');
    expect(await request.json()).to.deep.equal({ items: [update] });
    expect(update).not.to.have.property('metadata');
    expect(update).not.to.have.property('name');
  });
});

describe('Private repair journal', () => {
  let directory;
  let journal;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'retype-repair-test-'));
  });
  afterEach(() => {
    sinon.restore();
    syncBuiltinESMExports();
    journal?.close();
    journal = undefined;
    for (const name of ['repair.json', 'repair.lock']) {
      rmSync(join(directory, name), { force: true });
    }
    for (const name of readdirSync(directory).filter((entry) => (
      /^repair-\d+(?:-[a-f0-9-]+)?\.tmp$/.test(entry)
    ))) {
      rmSync(join(directory, name));
    }
    for (const name of ['link', 'parent-link']) {
      try {
        unlinkSync(join(directory, name));
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      }
    }
    rmSync(join(directory, 'first'), { recursive: true, force: true });
    rmSync(join(directory, 'second'), { recursive: true, force: true });
    rmSync(join(directory, '.git'), { recursive: true, force: true });
    rmdirSync(directory);
  });

  it('writes private snapshots, locks concurrent runs, and refuses corrupted state', () => {
    journal = openJournal(directory);
    expect(journal.load()).to.equal(null);
    journal.save({ version: 1 });
    expect(statSync(join(directory, 'repair.json')).mode % 0o100).to.equal(0);
    expect(JSON.parse(readFileSync(join(directory, 'repair.json'), 'utf8'))).to.deep.equal({ version: 1 });
    expect(() => openJournal(directory)).to.throw();
    writeFileSync(join(directory, 'repair.json'), '{', { mode: 0o600 });
    expect(() => journal.load()).to.throw('Invalid checkpoint JSON');
  });

  it('rejects a public, symlinked or in-repository state directory', () => {
    chmodSync(directory, 0o755);
    expect(() => openJournal(directory)).to.throw('private and owned');
    chmodSync(directory, 0o700);
    symlinkSync(directory, join(directory, 'link'));
    expect(() => openJournal(join(directory, 'link'))).to.throw('private and owned');
    execFileSync('git', ['init', '--quiet', directory]);
    expect(() => openJournal(directory)).to.throw('outside a Git repository');
  });

  it('does not let Git environment variables hide a containing repository', () => {
    execFileSync('git', ['init', '--quiet', directory]);
    const child = join(directory, 'first');
    mkdirSync(child, { mode: 0o700 });
    sinon.stub(process, 'env').value({ ...process.env, GIT_CEILING_DIRECTORIES: directory });
    expect(() => openJournal(child)).to.throw('outside a Git repository');
  });

  it('does not let a stale Git directory override hide a real repository', () => {
    execFileSync('git', ['init', '--quiet', directory]);
    sinon.stub(process, 'env').value({
      ...process.env, GIT_DIR: join(directory, 'missing'), GIT_WORK_TREE: directory,
    });
    expect(() => openJournal(directory)).to.throw('outside a Git repository');
  });

  it('forces cross-filesystem Git discovery despite inherited settings', () => {
    sinon.stub(process, 'env').value({
      ...process.env, GIT_DISCOVERY_ACROSS_FILESYSTEM: '0',
    });
    const probe = sinon.spy(childProcess, 'spawnSync');
    syncBuiltinESMExports();
    journal = openJournal(directory);
    expect(probe.firstCall.args[2].env.GIT_DISCOVERY_ACROSS_FILESYSTEM).to.equal('1');
  });

  it('fails closed when Git cannot inspect a containing repository', () => {
    execFileSync('git', ['init', '--quiet', directory]);
    writeFileSync(join(directory, '.git', 'config'), 'invalid config syntax');
    expect(() => openJournal(directory))
      .to.throw('Git state-directory check could not establish non-repository status: exit 128');
  });

  it('uses a distinct temporary file while retaining interrupted checkpoint evidence', () => {
    const stale = join(directory, `repair-${process.pid}.tmp`);
    writeFileSync(stale, 'interrupted snapshot', { mode: 0o600 });
    journal = openJournal(directory);
    journal.save({ version: 1 });
    expect(journal.load()).to.deep.equal({ version: 1 });
    expect(readFileSync(stale, 'utf8')).to.equal('interrupted snapshot');
    expect(readdirSync(directory).filter((name) => name.endsWith('.tmp')))
      .to.deep.equal([`repair-${process.pid}.tmp`]);
  });

  it('reports both write and cleanup errors without upstream exception text', () => {
    journal = openJournal(directory);
    sinon.stub(fs, 'writeFileSync').throws(Object.assign(new Error('sensitive body'), {
      code: 'ENOSPC',
    }));
    sinon.stub(fs, 'unlinkSync').throws(Object.assign(new Error('sensitive body'), {
      code: 'EACCES',
    }));
    syncBuiltinESMExports();
    expect(() => journal.save({ version: 1 }))
      .to.throw('Checkpoint write failed: ENOSPC; temporary cleanup failed: EACCES');
  });

  it('retains the write error when closing the descriptor also fails', () => {
    journal = openJournal(directory);
    const close = fs.closeSync;
    sinon.stub(fs, 'writeFileSync').throws(Object.assign(new Error('sensitive body'), {
      code: 'ENOSPC',
    }));
    sinon.stub(fs, 'closeSync').callsFake((descriptor) => {
      close(descriptor);
      throw Object.assign(new Error('sensitive body'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    expect(() => journal.save({ version: 1 }))
      .to.throw('Checkpoint operation failed: ENOSPC; descriptor close failed: EIO');
    expect(readdirSync(directory)).to.deep.equal(['repair.lock']);
  });

  it('removes the temporary checkpoint when a successful write cannot close its descriptor', () => {
    journal = openJournal(directory);
    const close = fs.closeSync;
    sinon.stub(fs, 'closeSync').callsFake((descriptor) => {
      close(descriptor);
      throw Object.assign(new Error('close failed'), { code: 'EIO' });
    });
    syncBuiltinESMExports();
    expect(() => journal.save({ version: 1 })).to.throw().with.property('code', 'EIO');
    expect(readdirSync(directory)).to.deep.equal(['repair.lock']);
  });

  it('retains directory fsync and close errors after installing the checkpoint', () => {
    journal = openJournal(directory);
    const fsync = fs.fsyncSync;
    const close = fs.closeSync;
    let syncCalls = 0;
    let closeCalls = 0;
    sinon.stub(fs, 'fsyncSync').callsFake((descriptor) => {
      syncCalls += 1;
      if (syncCalls === 2) {
        throw Object.assign(new Error('sync failed'), { code: 'EIO' });
      }
      fsync(descriptor);
    });
    sinon.stub(fs, 'closeSync').callsFake((descriptor) => {
      close(descriptor);
      closeCalls += 1;
      if (closeCalls === 2) {
        throw Object.assign(new Error('close failed'), { code: 'EBADF' });
      }
    });
    syncBuiltinESMExports();
    expect(() => journal.save({ version: 1 }))
      .to.throw('Checkpoint operation failed: EIO; descriptor close failed: EBADF');
    expect(journal.load()).to.deep.equal({ version: 1 });
    expect(readdirSync(directory).filter((name) => name.endsWith('.tmp'))).to.deep.equal([]);
  });

  it('rejects a state directory under an unsafe writable ancestor', () => {
    const child = join(directory, 'state');
    mkdirSync(child, { mode: 0o700 });
    chmodSync(directory, 0o777);
    try {
      expect(() => openJournal(child)).to.throw('Unsafe state directory ancestor');
    } finally {
      chmodSync(directory, 0o700);
      rmdirSync(child);
    }
  });

  it('pins journal and lock operations to the canonical path despite a parent symlink change', () => {
    const first = join(directory, 'first');
    const second = join(directory, 'second');
    const link = join(directory, 'parent-link');
    mkdirSync(first, { mode: 0o700 });
    mkdirSync(second, { mode: 0o700 });
    symlinkSync(first, link);
    journal = openJournal(join(link, 'state'));
    unlinkSync(link);
    symlinkSync(second, link);
    journal.save({ version: 1 });
    expect(journal.load()).to.deep.equal({ version: 1 });
    expect(existsSync(join(first, 'state', 'repair.json'))).to.equal(true);
    expect(existsSync(join(second, 'state'))).to.equal(false);
  });

  it('rejects unsafe lock permissions, invalid owners and unverifiable owner liveness', () => {
    const lock = join(directory, 'repair.lock');
    writeFileSync(lock, String(process.pid), { mode: 0o644 });
    expect(() => releaseAbandonedLock(directory)).to.throw('Unsafe repair lock');
    chmodSync(lock, 0o600);
    writeFileSync(lock, '-1');
    expect(() => releaseAbandonedLock(directory)).to.throw('Invalid repair lock owner');
    writeFileSync(lock, String(process.pid));
    sinon.stub(process, 'kill').throws(Object.assign(new Error('denied'), { code: 'EPERM' }));
    expect(() => releaseAbandonedLock(directory)).to.throw('owner liveness');
    expect(readFileSync(lock, 'utf8')).to.equal(String(process.pid));
  });

  it('requires operator recovery of a dead owner while preserving the checkpoint', () => {
    const owner = Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)']));
    writeFileSync(join(directory, 'repair.lock'), String(owner), { mode: 0o600 });
    writeFileSync(join(directory, 'repair.json'), '{"version":1}', { mode: 0o600 });
    expect(() => openJournal(directory)).to.throw('Repair lock exists');
    releaseAbandonedLock(directory);
    journal = openJournal(directory);
    expect(journal.load()).to.deep.equal({ version: 1 });
    expect(() => releaseAbandonedLock(directory)).to.throw('still running');
  });
});
