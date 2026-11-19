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
import { createEvaluator, evaluateSnapshot } from '../../../src/feature-flag-service/evaluation/reader.js';
import { StorageError } from '../../../src/feature-flag-service/storage/errors.js';
import {
  context, selection, snapshot, addRule, inGroup, group,
} from './helpers.js';

const response = (flags) => ({
  contractVersion: '1',
  flags: flags.map((f) => {
    const s = snapshot();
    s.name = f.name;
    s.definition.name = f.name;
    return s;
  }),
});
describe('bounded coherent snapshot reader', () => {
  let sandbox;
  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });
  afterEach(() => sandbox.restore());
  for (const [option, maximum] of [
    ['timeoutMs', 5000], ['concurrency', 2], ['requestBytes', 262144], ['comparisons', 25000],
  ]) {
    for (const value of [0, -1, 1.5, NaN, Infinity, maximum + 1]) {
      it(`rejects invalid reader ${option}=${String(value)} with precise code`, () => {
        const storage = { snapshot: async () => response([selection]) };
        expect(createEvaluator({ storage }, { [option]: maximum })).to.have.property('evaluate');
        expect(() => createEvaluator({ storage }, { [option]: value }))
          .to.throw('INVALID_REQUEST').with.property('code', 'INVALID_REQUEST');
      });
    }
  }
  it(
    'uses one new-store snapshot with the exact authorized context, no provider/usage calls',
    async () => {
      const storage = {
        snapshot: sandbox.stub().callsFake(async ({ flags }) => response(flags)),
        recordUsage: sandbox.stub(),
        legacy: sandbox.stub(),
      };
      const input = { context: { ...context, tier: 'Pilot' }, flags: [selection] };
      const r = await createEvaluator({ storage }).evaluate(input);
      expect(r.results[selection.name]).to.include({ status: 'ok', value: false });
      expect(storage.snapshot).to.have.been.calledOnce;
      expect(storage.snapshot.firstCall.args[0]).to.deep.equal({ contractVersion: '1', ...input });
      expect(storage.recordUsage).not.to.have.been.called;
      expect(storage.legacy).not.to.have.been.called;
    },
  );
  it('returns every requested full name safely, including prototype-looking names', async () => {
    const flags = ['__proto__', 'constructor', 'toString', 'llmo.one',
      'aso.one'].map((name) => ({ ...selection, name }));
    const r = evaluateSnapshot({ context, flags }, response([...flags].reverse()));
    expect(Object.keys(r.results).sort()).to.deep.equal(flags.map((f) => f.name).sort());
    for (const f of flags) {
      expect(Object.hasOwn(r.results, f.name)).to.equal(true);
    }
  });
  it(
    'rejects duplicate selections, absent/duplicate/unrequested snapshot rows and malformed envelopes',
    async () => {
      const storage = { snapshot: sandbox.stub() };
      await expect(createEvaluator({ storage }).evaluate({
        context,
        flags: [selection, selection],
      })).to.be.rejectedWith('DUPLICATE_FLAG_NAME');
      expect(storage.snapshot).not.to.have.been.called;
      for (const flags of [[], [snapshot(), snapshot()], [{ ...snapshot(), name: 'other' }]]) {
        expect(() => evaluateSnapshot(
          { context, flags: [selection] },
          { contractVersion: '1', flags },
        )).to.throw('STORAGE_UNAVAILABLE');
      }
    },
  );
  it(
    'keeps negative group observations coherent across flags, and never conflates contexts',
    async () => {
      const s = addRule(snapshot(), [inGroup]);
      s.groups = [group(false, '4')];
      const second = structuredClone(s);
      second.name = 'llmo.second';
      second.definition.name = second.name;
      const flags = [selection, { ...selection, name: second.name }];
      const r = evaluateSnapshot({ context, flags }, { contractVersion: '1', flags: [s, second] });
      for (const value of Object.values(r.results)) {
        expect(value.evaluationRevision.groups).to.deep.equal([{
          groupId: inGroup.groupId,
          membershipVersion: '4',
        }]);
      }
      second.groups[0].membershipVersion = '5';
      expect(() => evaluateSnapshot({ context, flags }, {
        contractVersion: '1',
        flags: [s, second],
      })).to.throw('STORAGE_UNAVAILABLE');
    },
  );
  it(
    'splits private byte budgets with at most two in flight and no public flag-count cap',
    async () => {
      const flags = Array.from({ length: 19 }, (_, i) => ({ ...selection, name: `llmo.${i}` }));
      let inFlight = 0;
      let high = 0;
      const storage = {
        snapshot: sandbox.stub().callsFake(async ({ flags: selected }) => {
          inFlight += 1;
          high = Math.max(high, inFlight);
          await new Promise((resolve) => {
            setTimeout(resolve, 2);
          });
          inFlight -= 1;
          return response(selected);
        }),
      };
      const result = await createEvaluator({ storage }, { requestBytes: 350 }).evaluate({
        context,
        flags,
      });
      expect(Object.keys(result.results)).to.have.length(19);
      expect(storage.snapshot.callCount).to.be.greaterThan(2);
      expect(high).to.equal(2);
      for (const [body] of storage.snapshot.args) {
        expect(Buffer.byteLength(JSON.stringify({ p_request: body }))).to.be.at.most(350);
      }
    },
  );
  it(
    'adaptively splits whole coherent units on SQL work/payload budgets, never independent dependency reads',
    async () => {
      const flags = ['llmo.a', 'llmo.b', 'llmo.c'].map((name) => ({ ...selection, name }));
      const storage = {
        snapshot: sandbox.stub().callsFake(async ({ flags: selected }) => {
          if (selected.length > 1) {
            throw new StorageError('WORK_BUDGET_EXCEEDED');
          }
          return response(selected);
        }),
      };
      expect(Object.keys((await createEvaluator({ storage }).evaluate({
        context,
        flags,
      })).results)).to.have.length(3);
      expect(storage.snapshot.callCount).to.equal(5);
    },
  );
  it('retries only bounded read contention at 25/75ms within the same outer deadline', async () => {
    const clock = sandbox.useFakeTimers();
    const storage = {
      snapshot: sandbox.stub().onFirstCall().rejects(new StorageError('STORAGE_UNAVAILABLE', true))
        .onSecondCall()
        .rejects(new StorageError('STORAGE_UNAVAILABLE', true))
        .onThirdCall()
        .resolves(response([selection])),
    };
    const operation = createEvaluator({ storage }).evaluate({ context, flags: [selection] });
    // Observe rejection immediately even if an intermediate timing assertion fails.
    operation.catch(() => { });
    await clock.tickAsync(24);
    expect(storage.snapshot.callCount).to.equal(1);
    await clock.tickAsync(1);
    expect(storage.snapshot.callCount).to.equal(2);
    await clock.tickAsync(74);
    expect(storage.snapshot.callCount).to.equal(2);
    await clock.tickAsync(1);
    expect((await operation).results[selection.name]).to.include({ status: 'ok' });
    expect(storage.snapshot.callCount).to.equal(3);
    expect(new Set(storage.snapshot.args.map((args) => args[1].deadline)).size).to.equal(1);
  });
  it('fails after exactly three retryable reads without a fourth attempt', async () => {
    const clock = sandbox.useFakeTimers();
    const storage = { snapshot: sandbox.stub().rejects(new StorageError('STORAGE_UNAVAILABLE', true)) };
    const operation = createEvaluator({ storage }).evaluate({ context, flags: [selection] });
    const rejected = expect(operation).to.be.rejectedWith('STORAGE_UNAVAILABLE');
    await clock.tickAsync(100);
    await rejected;
    expect(storage.snapshot.callCount).to.equal(3);
    await clock.tickAsync(1000);
    expect(storage.snapshot.callCount).to.equal(3);
    expect(new Set(storage.snapshot.args.map((args) => args[1].deadline)).size).to.equal(1);
  });
  it('rejects aggregate result bytes from individually valid bounded snapshot chunks', async () => {
    const flags = Array.from({ length: 270 }, (_, i) => ({ name: `llmo.large-${i}`, expectedType: 'string' }));
    const storage = {
      snapshot: sandbox.stub().callsFake(async ({ flags: selected }) => {
        const data = response(selected);
        for (const f of data.flags) {
          Object.assign(f.definition, {
            type: 'string', defaultValue: 'x'.repeat(4096), disabledValue: '',
          });
        }
        expect(Buffer.byteLength(JSON.stringify(data))).to.be.lessThan(1048576);
        return data;
      }),
    };
    await expect(createEvaluator({ storage }, { requestBytes: 350 }).evaluate({ context, flags }))
      .to.be.rejectedWith('PAYLOAD_TOO_LARGE');
    expect(storage.snapshot.callCount).to.be.greaterThan(2);
    expect(storage.snapshot.callCount).to.be.at.most(flags.length);
  });
  it('propagates an explicit caller abort to active storage independently of its timer', async () => {
    const controller = new AbortController();
    let observed;
    const storage = {
      snapshot: sandbox.stub().callsFake(async (_body, { signal }) => {
        observed = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new StorageError('DEADLINE_EXCEEDED')), { once: true });
        });
      }),
    };
    const evaluator = createEvaluator({ storage });
    const operation = evaluator.evaluate({ context, flags: [selection] }, {
      signal: controller.signal,
    });
    const rejected = expect(operation).to.be.rejectedWith('DEADLINE_EXCEEDED');
    expect(observed.aborted).to.equal(false);
    controller.abort();
    await rejected;
    expect(observed.aborted).to.equal(true);
    expect(storage.snapshot).to.have.been.calledOnce;
  });
  it('rejects over-work explicitly and never returns a partial success map', async () => {
    const s = addRule(snapshot(), [{ op: 'in', attribute: 'tier', values: ['a', 'b', 'c'] }]);
    const storage = { snapshot: sandbox.stub().resolves({ contractVersion: '1', flags: [s] }) };
    await expect(createEvaluator({ storage }, { comparisons: 2 }).evaluate({
      context: {
        ...context,
        tier: 'c',
      },
      flags: [selection],
    })).to.be.rejectedWith('WORK_BUDGET_EXCEEDED');
  });
  it('honors an expired caller deadline without storage I/O and aborts active work', async () => {
    const storage = {
      snapshot: sandbox.stub().callsFake(async (_body, { signal }) => new Promise((
        _resolve,
        reject,
      ) => {
        signal.addEventListener(
          'abort',
          () => reject(new StorageError('DEADLINE_EXCEEDED')),
          { once: true },
        );
      })),
    };
    const evaluator = createEvaluator({ storage }, { timeoutMs: 20 });
    await expect(evaluator.evaluate(
      { context, flags: [selection] },
      { deadline: Date.now() - 1 },
    )).to.be.rejectedWith('DEADLINE_EXCEEDED');
    expect(storage.snapshot).not.to.have.been.called;
    await expect(evaluator.evaluate({ context, flags: [selection] })).to.be.rejectedWith('DEADLINE_EXCEEDED');
    expect(storage.snapshot).to.have.been.calledOnce;
    expect(storage.snapshot.firstCall.args[1].signal.aborted).to.equal(true);
  });
});
