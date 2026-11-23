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
import {
  starterReceiptId, deriveStarterGeneration, loadStarterGenerations,
} from '../../../src/support/serenity/starter-generation-status.js';
import {
  reservationJobId, starterOperationId,
} from '../../../src/support/serenity/starter-generation-operation.js';

const BRAND = 'brand-1';
const NOW = Date.parse('2026-11-18T12:00:00Z');
const FUTURE = '2026-11-20T00:00:00Z';
const PAST = '2026-11-17T00:00:00Z';

function binding(projectId, geoTargetId = 2840, languageCode = 'en') {
  return {
    brandId: BRAND,
    siteId: 'site-1',
    imsOrgId: 'ims-org-1',
    workspaceId: 'ws-1',
    projectId,
    geoTargetId,
    languageCode,
  };
}

function job({
  id, status, metadata, result = null, error = null, expiresAt = null,
}) {
  return {
    getId: () => id,
    getStatus: () => status,
    getMetadata: () => metadata,
    getResult: () => result,
    getError: () => error,
    getExpiresAt: () => expiresAt,
  };
}

function receipt({
  projectId = 'proj-us', status = 'IN_PROGRESS', workerJobId = 'worker-1', result = null,
  extra = {}, geoTargetId = 2840, languageCode = 'en',
} = {}) {
  const id = starterReceiptId(BRAND, { semrushProjectId: projectId, geoTargetId, languageCode });
  return job({
    id,
    status,
    result,
    metadata: {
      jobType: 'serenity-starter-operation',
      ...binding(projectId, geoTargetId, languageCode),
      workerJobId,
      nonce: 'n-1',
      ...extra,
    },
  });
}

function worker(owner, {
  id = owner.getMetadata().workerJobId, status = 'IN_PROGRESS', error = null, expiresAt = FUTURE,
  jobType = 'serenity-generate-semrush-market', operationId = owner.getId(),
} = {}) {
  return job({
    id,
    status,
    error,
    expiresAt,
    metadata: {
      jobType,
      operationId,
      ...binding(
        owner.getMetadata().projectId,
        owner.getMetadata().geoTargetId,
        owner.getMetadata().languageCode,
      ),
    },
  });
}

describe('starter-generation-status', () => {
  describe('starterReceiptId', () => {
    it('matches the producer receipt id for the market project and slice', () => {
      expect(starterReceiptId(BRAND, {
        semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en',
      })).to.equal(reservationJobId('serenity-starter-operation:brand-1:proj-us', 2840, 'en'));
    });

    it('uses the shared starter operation id', () => {
      expect(starterReceiptId(BRAND, {
        semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en',
      })).to.equal(starterOperationId(BRAND, 'proj-us', 2840, 'en'));
    });

    it('is null when the slice cannot have a receipt', () => {
      const ok = { semrushProjectId: 'p', geoTargetId: 2840, languageCode: 'en' };
      expect(starterReceiptId(BRAND, { ...ok, semrushProjectId: null })).to.equal(null);
      expect(starterReceiptId(BRAND, { ...ok, semrushProjectId: '' })).to.equal(null);
      expect(starterReceiptId(BRAND, { ...ok, geoTargetId: null })).to.equal(null);
      expect(starterReceiptId(BRAND, { ...ok, languageCode: null })).to.equal(null);
      expect(starterReceiptId('', ok)).to.equal(null);
      expect(starterReceiptId(BRAND, undefined)).to.equal(null);
    });
  });

  describe('deriveStarterGeneration', () => {
    it('no receipt -> none', () => {
      expect(deriveStarterGeneration(null, null, NOW)).to.deep.equal({ status: 'none' });
      expect(deriveStarterGeneration(null, null, NOW, 0)).to.deep.equal({ status: 'none' });
    });

    it('no receipt on a market with prompts -> has_prompts', () => {
      expect(deriveStarterGeneration(null, null, NOW, 12)).to.deep.equal({ status: 'has_prompts' });
    });

    it('completed receipt on a market with prompts -> completed', () => {
      const r = receipt({ status: 'COMPLETED', result: { promptCount: 40 } });
      expect(deriveStarterGeneration(r, null, NOW, 40))
        .to.deep.equal({ status: 'completed', promptCount: 40 });
    });

    it('in-progress receipt with a worker stopped on existing prompts -> has_prompts', () => {
      const r = receipt();
      const w = worker(r, { status: 'FAILED', error: { code: 'STARTER_HISTORY_UNCERTAIN' } });
      expect(deriveStarterGeneration(r, w, NOW)).to.deep.equal({ status: 'has_prompts' });
    });

    it('an unfinished receipt with no write attempt on a market with prompts -> has_prompts', () => {
      const r = receipt();
      expect(deriveStarterGeneration(r, null, NOW, 40)).to.deep.equal({ status: 'has_prompts' });
      expect(deriveStarterGeneration(r, worker(r, { status: 'FAILED' }), NOW, 40))
        .to.deep.equal({ status: 'has_prompts' });
      expect(deriveStarterGeneration(r, worker(r, { expiresAt: PAST }), NOW, 40))
        .to.deep.equal({ status: 'has_prompts' });
    });

    it('an unfinished receipt stopped by any code with no write attempt and prompts -> has_prompts', () => {
      const r = receipt();
      const w = worker(r, { status: 'FAILED', error: { code: 'QUOTA_EXCEEDED' } });
      expect(deriveStarterGeneration(r, w, NOW, 40)).to.deep.equal({ status: 'has_prompts' });
    });

    it('an unfinished receipt with a saved batch but no write attempt and prompts -> has_prompts', () => {
      const r = receipt({ extra: { generatedBatch: { prompts: [{ prompt: 'saved' }] } } });
      expect(deriveStarterGeneration(r, null, NOW, 40)).to.deep.equal({ status: 'has_prompts' });
    });

    it('an unfinished receipt with a write attempt stays failed despite prompts', () => {
      const r = receipt({ extra: { writeAttempted: true } });
      expect(deriveStarterGeneration(r, null, NOW, 40)).to.deep.equal({ status: 'failed' });
    });

    it('an unfinished receipt with no prompts stays failed', () => {
      expect(deriveStarterGeneration(receipt(), null, NOW, 0)).to.deep.equal({ status: 'failed' });
    });

    it('a live worker still reports in_progress on a market with prompts', () => {
      const r = receipt();
      expect(deriveStarterGeneration(r, worker(r), NOW, 40)).to.deep.equal({ status: 'in_progress' });
    });

    it('a stop code on a worker that does not own the receipt -> failed', () => {
      const r = receipt();
      const w = worker(r, {
        status: 'FAILED', error: { code: 'STARTER_HISTORY_UNCERTAIN' }, operationId: 'other',
      });
      expect(deriveStarterGeneration(r, w, NOW)).to.deep.equal({ status: 'failed' });
    });

    it('completed receipt -> completed with the saved promptCount, even when the worker expired', () => {
      const r = receipt({ status: 'COMPLETED', result: { promptCount: 37 } });
      expect(deriveStarterGeneration(r, null, NOW))
        .to.deep.equal({ status: 'completed', promptCount: 37 });
      expect(deriveStarterGeneration(r, worker(r, { status: 'COMPLETED', expiresAt: PAST }), NOW))
        .to.deep.equal({ status: 'completed', promptCount: 37 });
    });

    it('completed receipt falls back to the checkpointed writtenPromptCount', () => {
      const r = receipt({ status: 'COMPLETED', result: {}, extra: { writtenPromptCount: 12 } });
      expect(deriveStarterGeneration(r, null, NOW))
        .to.deep.equal({ status: 'completed', promptCount: 12 });
    });

    it('completed receipt omits a promptCount that is not an integer', () => {
      expect(deriveStarterGeneration(receipt({ status: 'COMPLETED', result: { promptCount: '3' } }), null, NOW))
        .to.deep.equal({ status: 'completed' });
      expect(deriveStarterGeneration(receipt({ status: 'COMPLETED' }), null, NOW))
        .to.deep.equal({ status: 'completed' });
    });

    it('in-progress receipt with its running worker -> in_progress', () => {
      const r = receipt();
      expect(deriveStarterGeneration(r, worker(r), NOW)).to.deep.equal({ status: 'in_progress' });
      expect(deriveStarterGeneration(r, worker(r, { expiresAt: null }), NOW))
        .to.deep.equal({ status: 'in_progress' });
    });

    it('in-progress receipt with a missing worker -> failed', () => {
      expect(deriveStarterGeneration(receipt(), null, NOW)).to.deep.equal({ status: 'failed' });
    });

    it('in-progress receipt with an expired running worker -> failed', () => {
      const r = receipt();
      expect(deriveStarterGeneration(r, worker(r, { expiresAt: PAST }), NOW))
        .to.deep.equal({ status: 'failed' });
    });

    for (const code of [
      'NEEDS_REAUTH', 'STARTER_WRITE_UNCERTAIN',
      'STARTER_PROJECT_CHANGED', 'STARTER_RECOVERY_SUPERSEDED', undefined,
    ]) {
      it(`in-progress receipt with a worker FAILED for ${code ?? 'no code'} -> failed`, () => {
        const r = receipt();
        const w = worker(r, { status: 'FAILED', error: code ? { code } : null });
        expect(deriveStarterGeneration(r, w, NOW)).to.deep.equal({ status: 'failed' });
      });
    }

    it('ignores a running job that does not own the receipt -> failed', () => {
      const r = receipt();
      expect(deriveStarterGeneration(r, worker(r, { operationId: 'other' }), NOW))
        .to.deep.equal({ status: 'failed' });
      expect(deriveStarterGeneration(r, worker(r, { jobType: 'serenity-classify' }), NOW))
        .to.deep.equal({ status: 'failed' });
    });

    it('an unexpected receipt status -> failed', () => {
      const r = receipt({ status: 'FAILED' });
      expect(deriveStarterGeneration(r, worker(r), NOW)).to.deep.equal({ status: 'failed' });
    });

    it('treats an unparsable worker expiry as not expired', () => {
      const r = receipt();
      expect(deriveStarterGeneration(r, worker(r, { expiresAt: 'not-a-date' }), NOW))
        .to.deep.equal({ status: 'in_progress' });
    });

    it('defaults now to the current time', () => {
      const r = receipt();
      expect(deriveStarterGeneration(r, worker(r, { expiresAt: '2999-01-01T00:00:00Z' })))
        .to.deep.equal({ status: 'in_progress' });
    });
  });

  describe('loadStarterGenerations', () => {
    let sandbox;
    let log;
    beforeEach(() => {
      sandbox = sinon.createSandbox();
      // Fix Date.now() at NOW so worker expiries are stable.
      sandbox.useFakeTimers({ now: NOW, toFake: ['Date'] });
      log = { warn: sandbox.stub() };
    });
    afterEach(() => sandbox.restore());

    function dataAccessWith(rows) {
      const byId = new Map(rows.map((row) => [row.getId(), row]));
      return {
        AsyncJob: {
          batchGetByKeys: sandbox.stub().callsFake(async (keys) => ({
            data: keys.map(({ asyncJobId }) => byId.get(asyncJobId)).filter(Boolean),
            unprocessed: [],
          })),
        },
      };
    }

    it('derives every market with one receipt read and one worker read', async () => {
      const done = receipt({ projectId: 'p-done', status: 'COMPLETED', result: { promptCount: 40 } });
      const running = receipt({ projectId: 'p-run', workerJobId: 'w-run', geoTargetId: 2826 });
      const reauth = receipt({ projectId: 'p-reauth', workerJobId: 'w-reauth', geoTargetId: 2124 });
      const orphan = receipt({ projectId: 'p-orphan', workerJobId: 'w-gone', geoTargetId: 2276 });
      const dataAccess = dataAccessWith([
        done, running, reauth, orphan,
        worker(running),
        worker(reauth, { status: 'FAILED', error: { code: 'NEEDS_REAUTH' } }),
      ]);
      const slices = [
        { semrushProjectId: 'p-done', geoTargetId: 2840, languageCode: 'en' },
        { semrushProjectId: 'p-run', geoTargetId: 2826, languageCode: 'en' },
        { semrushProjectId: 'p-reauth', geoTargetId: 2124, languageCode: 'en' },
        { semrushProjectId: 'p-orphan', geoTargetId: 2276, languageCode: 'en' },
        { semrushProjectId: 'p-never', geoTargetId: 2250, languageCode: 'fr' },
        { semrushProjectId: null, geoTargetId: 2380, languageCode: 'it' },
        {
          semrushProjectId: 'p-manual', geoTargetId: 2724, languageCode: 'es', promptsCount: 8,
        },
      ];

      const result = await loadStarterGenerations(dataAccess, BRAND, slices, log);

      expect(result).to.deep.equal([
        { status: 'completed', promptCount: 40 },
        { status: 'in_progress' },
        { status: 'failed' },
        { status: 'failed' },
        { status: 'none' },
        { status: 'none' },
        { status: 'has_prompts' },
      ]);
      const { batchGetByKeys } = dataAccess.AsyncJob;
      expect(batchGetByKeys.callCount).to.equal(2);
      expect(batchGetByKeys.firstCall.args[0]).to.have.length(6);
      // Workers are read only for IN_PROGRESS receipts.
      expect(batchGetByKeys.secondCall.args[0].map((k) => k.asyncJobId))
        .to.have.members(['w-run', 'w-reauth', 'w-gone']);
    });

    it('skips the worker read when no receipt is in progress', async () => {
      const done = receipt({ status: 'COMPLETED', result: { promptCount: 5 } });
      const dataAccess = dataAccessWith([done]);
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
        { semrushProjectId: 'p-never', geoTargetId: 2250, languageCode: 'fr' },
      ], log);
      expect(result).to.deep.equal([{ status: 'completed', promptCount: 5 }, { status: 'none' }]);
      expect(dataAccess.AsyncJob.batchGetByKeys.callCount).to.equal(1);
    });

    it('makes no read when no market has a project', async () => {
      const dataAccess = dataAccessWith([]);
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: null, geoTargetId: 2840, languageCode: 'en' },
      ], log);
      expect(result).to.deep.equal([{ status: 'none' }]);
      expect(dataAccess.AsyncJob.batchGetByKeys.called).to.equal(false);
    });

    it('ignores a row at the receipt id that is not a starter receipt', async () => {
      const id = starterReceiptId(BRAND, {
        semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en',
      });
      const dataAccess = dataAccessWith([job({
        id, status: 'COMPLETED', metadata: { jobType: 'something-else' },
      })]);
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
      ], log);
      expect(result).to.deep.equal([{ status: 'none' }]);
    });

    it('ignores a receipt of another brand', async () => {
      const id = starterReceiptId(BRAND, {
        semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en',
      });
      const dataAccess = dataAccessWith([job({
        id,
        status: 'COMPLETED',
        metadata: { jobType: 'serenity-starter-operation', brandId: 'brand-2' },
        result: { promptCount: 40 },
      })]);
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
      ], log);
      expect(result).to.deep.equal([{ status: 'none' }]);
    });

    it('skips worker ids that are not usable strings', async () => {
      const r = receipt({ workerJobId: null });
      const dataAccess = dataAccessWith([r]);
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
      ], log);
      expect(result).to.deep.equal([{ status: 'failed' }]);
      expect(dataAccess.AsyncJob.batchGetByKeys.callCount).to.equal(1);
    });

    it('tolerates a batch result without data', async () => {
      const dataAccess = {
        AsyncJob: { batchGetByKeys: sandbox.stub().resolves({}) },
      };
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
      ], log);
      expect(result).to.deep.equal([{ status: 'none' }]);
    });

    it('tolerates a worker batch result without data', async () => {
      const r = receipt();
      const dataAccess = {
        AsyncJob: {
          batchGetByKeys: sandbox.stub()
            .onFirstCall().resolves({ data: [r] })
            .onSecondCall()
            .resolves({}),
        },
      };
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
      ], log);
      expect(result).to.deep.equal([{ status: 'failed' }]);
    });

    it('returns null (field omitted) when a read fails', async () => {
      const dataAccess = {
        AsyncJob: { batchGetByKeys: sandbox.stub().rejects(new Error('db down')) },
      };
      const result = await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
      ], log);
      expect(result).to.equal(null);
      expect(log.warn.calledOnce).to.equal(true);
    });

    it('returns null without a logger when a read fails', async () => {
      const dataAccess = {
        AsyncJob: { batchGetByKeys: sandbox.stub().rejects(new Error('db down')) },
      };
      expect(await loadStarterGenerations(dataAccess, BRAND, [
        { semrushProjectId: 'proj-us', geoTargetId: 2840, languageCode: 'en' },
      ])).to.equal(null);
    });

    it('returns null when AsyncJob batch reads are unavailable', async () => {
      expect(await loadStarterGenerations(undefined, BRAND, [], log)).to.equal(null);
      expect(await loadStarterGenerations({ AsyncJob: {} }, BRAND, [], log)).to.equal(null);
    });
  });
});
