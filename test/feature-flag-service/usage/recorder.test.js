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
import { createUsageRecorder } from '../../../src/feature-flag-service/usage/recorder.js';
import { createUsageMetrics } from '../../../src/feature-flag-service/usage/metrics.js';

const A = 'abcdef01-1234-4234-abcd-1234567890ab';
const B = '22222222-2222-4222-8222-222222222222';
describe('separate generation-bound usage orchestration', () => {
  let sandbox;
  let storage;
  let metrics;
  let recorder;
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    storage = { recordUsage: sandbox.stub().resolves({ recorded: true }) };
    metrics = createUsageMetrics();
    recorder = createUsageRecorder({ storage, metrics });
  });
  afterEach(() => sandbox.restore());
  it('deduplicates generation IDs only per request and forwards the original deadline', async () => {
    const options = { deadline: Date.now() + 2000 };
    await recorder.record([A.toUpperCase(), B, A], options);
    expect(storage.recordUsage.firstCall.args[0]).to.deep.equal({ contractVersion: '1', flagIds: [B, A] });
    expect(storage.recordUsage.firstCall.args[1].deadline).to.equal(options.deadline);
    expect(storage.recordUsage.firstCall.args[1].signal).to.be.instanceOf(AbortSignal);
    await recorder.record([A], options);
    expect(storage.recordUsage).calledTwice;
    expect(metrics.snapshot()).to.include({ attempts: 2, successes: 2 });
  });
  it('does no work for empty decisions', async () => {
    await recorder.record([], {});
    expect(storage.recordUsage).not.called;
    expect(metrics.snapshot().attempts).to.equal(0);
  });
  ['false', 'throw', 'expired', 'aborted', 'timeout', 'bad-id'].forEach((outcome) => {
    it(`is nonfatal and records degraded evidence for ${outcome}`, async () => {
      const options = { deadline: Date.now() + 1000 };
      if (outcome === 'false') {
        storage.recordUsage.resolves({ recorded: false });
      }
      if (outcome === 'throw') {
        storage.recordUsage.rejects(new Error('private downstream'));
      }
      if (outcome === 'expired') {
        options.deadline = Date.now() - 1;
      }
      if (outcome === 'aborted') {
        options.signal = AbortSignal.abort();
      }
      if (outcome === 'timeout') {
        options.deadline = Date.now() + 10;
        storage.recordUsage.callsFake(async (_body, { signal }) => new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ recorded: false }), { once: true });
        }));
      }
      await recorder.record([outcome === 'bad-id' ? 'not-an-id' : A], options);
      expect(metrics.snapshot()).to.include({ confidence: 'DEGRADED', successes: 0 });
      expect(storage.recordUsage.callCount).to.equal(['expired', 'aborted', 'bad-id'].includes(outcome) ? 0 : 1);
    });
  });
  it('bounds actual encoded request bytes and serializes large generation batches', async () => {
    const ids = Array.from({ length: 7200 }, (_, i) => `${i.toString(16).padStart(8, '0')}-1111-4111-8111-111111111111`);
    let inFlight = 0;
    let maximum = 0;
    storage.recordUsage.callsFake(async () => {
      inFlight += 1;
      maximum = Math.max(maximum, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return { recorded: true };
    });
    await recorder.record(ids, { deadline: Date.now() + 3000 });
    expect(storage.recordUsage.callCount).to.be.greaterThan(1);
    const observed = storage.recordUsage.getCalls().flatMap((call) => call.args[0].flagIds);
    expect(observed).to.deep.equal(ids);
    expect(maximum).to.equal(1);
    // Assertions MUST be outside the best-effort callback: recorder deliberately
    // swallows storage/observer exceptions, including assertion errors.
    for (const call of storage.recordUsage.getCalls()) {
      expect(Buffer.byteLength(JSON.stringify({ p_request: call.args[0] })))
        .to.be.at.most(262144);
    }
    expect(metrics.snapshot()).to.include({ attempts: 1, successes: 1, confidence: 'UNKNOWN' });
  });
  it('does not make the decision depend on a broken observer', async () => {
    recorder = createUsageRecorder({
      storage,
      metrics: {
        observe: () => {
          throw new Error('sink');
        },
      },
    });
    await recorder.record([A], {});
    expect(storage.recordUsage).calledOnce;
  });
});
