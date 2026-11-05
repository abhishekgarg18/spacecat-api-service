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
import esmock from 'esmock';

import { classifyIntents } from '../../../src/support/intent-classifier.js';
import * as taxonomy from '../../../src/support/serenity/intent-taxonomy.js';

const NOW = Date.UTC(2026, 10, 4);

describe('async-intent-classification.js — classifyPromptIntentsUnbounded (serenity-docs#33)', () => {
  let classifyPromptIntentsUnbounded;
  let sandbox;
  let clock;
  let log;
  let classify;
  let createIntentClassifierStub;
  let classifyIntentsSpy;

  before(async () => {
    ({ classifyPromptIntentsUnbounded } = await esmock('../../../src/support/serenity/async-intent-classification.js', {
      '../../../src/support/intent-classifier.js': {
        createIntentClassifier: (...args) => createIntentClassifierStub(...args),
        classifyIntents: (...args) => classifyIntentsSpy(...args),
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clock = sandbox.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    classify = sandbox.stub().resolves('Task');
    createIntentClassifierStub = sandbox.stub().returns(classify);
    classifyIntentsSpy = sandbox.spy(classifyIntents);
  });

  afterEach(async () => {
    try {
      while (clock.countTimers() > 0) {
        // eslint-disable-next-line no-await-in-loop
        await clock.nextAsync();
      }
    } finally {
      sandbox.restore();
    }
  });

  function start(texts, options = {}) {
    return classifyPromptIntentsUnbounded(texts, {
      log, deadline: Date.now() + 60000, ...options,
    });
  }

  it('returns an empty map for no texts, without constructing a classifier', async () => {
    const result = await start([]);

    expect(result.size).to.equal(0);
    expect(createIntentClassifierStub).to.not.have.been.called;
    expect(classifyIntentsSpy).to.not.have.been.called;
  });

  it('leaves every text explicitly null when Azure is not configured', async () => {
    createIntentClassifierStub.returns(null);

    const result = await start(['a', 'b']);

    expect([...result]).to.deep.equal([['a', null], ['b', null]]);
    expect(classifyIntentsSpy).to.not.have.been.called;
    expect(clock.countTimers()).to.equal(0);
  });

  it('resolves on the first round without retrying when everything classifies', async () => {
    classify.withArgs('a').resolves('Task');
    classify.withArgs('b').resolves('Commercial');

    const result = await start(['a', 'b']);

    expect([...result]).to.deep.equal([['a', 'Task'], ['b', 'Commercial']]);
    expect(classifyIntentsSpy).to.have.been.calledOnce;
    expect(classify).to.have.been.calledTwice;
  });

  it('retries only completed unresolved texts using a positive finite admission window', async () => {
    classify.onCall(0).resolves('Task');
    classify.onCall(1).resolves(null);
    classify.onCall(2).resolves('Commercial');

    const work = start(['a', 'b'], { maxAttempts: 3 });
    await clock.runAllAsync();
    const result = await work;

    expect([...result]).to.deep.equal([['a', 'Task'], ['b', 'Commercial']]);
    expect(classifyIntentsSpy).to.have.been.calledTwice;
    expect(classifyIntentsSpy.secondCall.args[1]).to.deep.equal(['b']);
    expect(classifyIntentsSpy.firstCall.args[2]).to.deep.equal({
      maxConcurrency: 8, timeoutMs: 50000,
    });
    expect(classifyIntentsSpy.secondCall.args[2]).to.deep.equal({
      maxConcurrency: 8, timeoutMs: 49500,
    });
  });

  it('leaves a completed unsuccessful text explicitly null once maxAttempts is exhausted', async () => {
    classify.resolves(null);

    const work = start(['a'], { maxAttempts: 2 });
    await clock.runAllAsync();
    const result = await work;

    expect([...result]).to.deep.equal([['a', null]]);
    expect(classify).to.have.been.calledTwice;
    expect(Date.now() - NOW).to.equal(500);
  });

  it('keeps at most five attempts and the existing exponential backoff', async () => {
    classify.resolves(null);

    const work = start(['a'], { maxAttempts: 10 });
    await clock.runAllAsync();
    const result = await work;

    expect(result.get('a')).to.equal(null);
    expect(classify.callCount).to.equal(5);
    expect(Date.now() - NOW).to.equal(7500);
  });

  [0, -1, NaN, Infinity, -Infinity, null, 1.5, '2'].forEach((maxAttempts) => {
    it(`rejects unsupported maxAttempts (${String(maxAttempts)}) instead of reporting deferral`, async () => {
      await expect(start(['a'], { maxAttempts })).to.be.rejectedWith(TypeError, 'maxAttempts');
      expect(createIntentClassifierStub).to.not.have.been.called;
      expect(classifyIntentsSpy).to.not.have.been.called;
    });
  });

  it('records a rejected completed classifier call as null rather than deferral', async () => {
    classify.rejects(new Error('unavailable'));

    const result = await start(['a'], { maxAttempts: 1 });

    expect([...result]).to.deep.equal([['a', null]]);
    expect(classify).to.have.been.calledOnce;
    expect(log.warn).to.have.been.calledOnceWithExactly(
      'serenity async intent classification: unexpected classifier failures',
      { count: 1 },
    );
  });

  it('aggregates unexpected classifier errors without logging prompt or error text', async () => {
    const texts = ['private prompt a', 'private prompt b'];
    const errorText = 'private provider diagnostic';
    classify.rejects(new Error(errorText));

    const result = await start(texts, { maxAttempts: 1 });

    expect([...result]).to.deep.equal(texts.map((text) => [text, null]));
    expect(log.warn).to.have.been.calledOnceWithExactly(
      'serenity async intent classification: unexpected classifier failures',
      { count: 2 },
    );
    const logged = JSON.stringify(log.warn.args);
    texts.forEach((text) => expect(logged).not.to.include(text));
    expect(logged).not.to.include(errorText);
  });

  it('builds the classifier with the background spec and unchanged taxonomy', async () => {
    const env = { AZURE_OPEN_AI_API_DEPLOYMENT_NAME: 'synthetic-deployment' };
    await start(['a'], { env });

    expect(createIntentClassifierStub).to.have.been.calledOnce;
    expect(createIntentClassifierStub.firstCall.args[0]).to.deep.equal({ env, log });
    const spec = createIntentClassifierStub.firstCall.args[1];
    expect(spec === taxonomy.SERENITY_BACKGROUND_INTENT_CATEGORY_SPEC).to.equal(true);
    expect(spec.systemPrompt).to.equal(taxonomy.SERENITY_INTENT_SYSTEM_PROMPT);
    expect(spec.invokeTimeoutMs).to.equal(10000);
    expect(taxonomy.PER_CALL_MS).to.equal(3000);
    [
      { intent: 'Task', confidence: 0.97 },
      { intent: 'task', confidence: 0.97 },
      { intent: 'Task', confidence: 0.49 },
      {},
    ].forEach((parsed) => {
      expect(spec.parseResult(parsed), JSON.stringify(parsed))
        .to.equal(taxonomy.SERENITY_INTENT_CATEGORY_SPEC.parseResult(parsed));
    });
  });

  [4000, 6000].forEach((costMs) => {
    it(`preserves background classifications completed after ${costMs}ms`, async () => {
      classify.callsFake(() => new Promise((resolve) => {
        setTimeout(() => resolve('Commercial'), costMs);
      }));

      const work = start(['a']);
      await clock.tickAsync(costMs);
      const result = await work;

      expect(result.get('a')).to.equal('Commercial');
      expect(classify).to.have.been.calledOnce;
      expect(createIntentClassifierStub.firstCall.args[1].invokeTimeoutMs).to.equal(10000);
      expect(Date.now() - NOW).to.equal(costMs);
    });
  });

  it('deduplicates valid texts and ignores empty, whitespace-only and non-string inputs', async () => {
    const work = start(['a', 'a', '', '  ', null, undefined, 7]);
    await clock.runAllAsync();
    const result = await work;

    expect([...result]).to.deep.equal([['a', 'Task']]);
    expect(classifyIntentsSpy.firstCall.args[1]).to.deep.equal(['a']);
    expect(classify).to.have.been.calledOnceWithExactly('a');
  });

  [undefined, null, NaN, Infinity, -Infinity, '1800000000000'].forEach((deadline) => {
    it(`rejects a non-finite or non-numeric deadline (${String(deadline)})`, async () => {
      await expect(classifyPromptIntentsUnbounded(['a'], { log, deadline }))
        .to.be.rejectedWith(TypeError, 'deadline');
      expect(createIntentClassifierStub).to.not.have.been.called;
      expect(classifyIntentsSpy).to.not.have.been.called;
    });
  });

  it('requires a deadline even with no options or no texts', async () => {
    await expect(classifyPromptIntentsUnbounded(['a']))
      .to.be.rejectedWith(TypeError, 'deadline');
    await expect(classifyPromptIntentsUnbounded([], { log }))
      .to.be.rejectedWith(TypeError, 'deadline');
    expect(createIntentClassifierStub).to.not.have.been.called;
  });

  [-1, 0, 1, 9999, 10000].forEach((remainingMs) => {
    it(`defers without scheduling when the remaining budget is ${remainingMs}ms`, async () => {
      const result = await start(['a'], { deadline: Date.now() + remainingMs });

      expect(result.has('a')).to.equal(false);
      expect(createIntentClassifierStub).to.not.have.been.called;
      expect(classifyIntentsSpy).to.not.have.been.called;
      expect(clock.countTimers()).to.equal(0);
    });
  });

  it('drains admitted calls and preserves failures separately from never-tried texts', async () => {
    const texts = Array.from({ length: 17 }, (_, index) => `prompt-${index}`);
    classify.callsFake((text) => new Promise((resolve) => {
      setTimeout(() => resolve(text === 'prompt-1' ? null : 'Task'), 6000);
    }));
    let settled = false;
    const work = start(texts, { deadline: Date.now() + 20000 }).then((result) => {
      settled = true;
      return result;
    });

    await clock.tickAsync(10000);
    expect(settled).to.equal(false);
    expect(classify.callCount).to.equal(16);
    await clock.tickAsync(2000);
    await clock.runAllAsync();
    const result = await work;

    expect(result.size).to.equal(16);
    expect(result.get('prompt-1')).to.equal(null);
    expect(result.has('prompt-16')).to.equal(false);
    expect(result.get('prompt-15')).to.equal('Task');
    expect(classifyIntentsSpy).to.have.been.calledOnce;
    const snapshot = [...result];
    await clock.tickAsync(60000);
    expect([...result]).to.deep.equal(snapshot);
    expect(classify.callCount).to.equal(16);
    expect(clock.countTimers()).to.equal(0);
  });

  it('guards admission at the exact boundary before the shared cap timer runs', async () => {
    const texts = Array.from({ length: 12 }, (_, index) => `prompt-${index}`);
    classify.callsFake(() => new Promise((resolve) => {
      setTimeout(() => resolve(null), 10000);
    }));

    const work = start(texts, { deadline: Date.now() + 20000 });
    await clock.tickAsync(10000);
    expect(classify.callCount).to.equal(8);
    await clock.runAllAsync();
    const result = await work;

    expect(classify.callCount).to.equal(8);
    expect(result.size).to.equal(8);
    expect([...result.values()]).to.deep.equal(Array(8).fill(null));
    texts.slice(8).forEach((text) => expect(result.has(text)).to.equal(false));
    expect(classifyIntentsSpy).to.have.been.calledOnce;
    expect(clock.countTimers()).to.equal(0);
  });

  it('uses a positive one-millisecond admission cap and drains its first wave', async () => {
    classify.callsFake(() => new Promise((resolve) => {
      setTimeout(() => resolve('Task'), 10000);
    }));
    const texts = Array.from({ length: 9 }, (_, index) => `prompt-${index}`);
    let settled = false;
    const work = start(texts, { deadline: Date.now() + 10001 }).then((result) => {
      settled = true;
      return result;
    });

    await clock.tickAsync(1);
    expect(settled).to.equal(false);
    expect(classify.callCount).to.equal(8);
    expect(classifyIntentsSpy.firstCall.args[2].timeoutMs).to.equal(1);
    await clock.tickAsync(9999);
    const result = await work;

    expect(result.size).to.equal(8);
    expect(result.has('prompt-8')).to.equal(false);
    expect(Date.now() - NOW).to.equal(10000);
    expect(clock.countTimers()).to.equal(0);
  });

  it('skips backoff when it would leave no positive full-call admission window', async () => {
    classify.callsFake(() => new Promise((resolve) => {
      setTimeout(() => resolve(null), 1000);
    }));

    const work = start(['a'], { deadline: Date.now() + 11500 });
    await clock.tickAsync(1000);
    expect(clock.countTimers()).to.equal(0);
    const result = await work;

    expect(result.get('a')).to.equal(null);
    expect(classify).to.have.been.calledOnce;
    expect(Date.now() - NOW).to.equal(1000);
    expect(clock.countTimers()).to.equal(0);
    await clock.tickAsync(20000);
    expect(classify).to.have.been.calledOnce;
  });

  it('rechecks the deadline after backoff before admitting another round', async () => {
    classify.resolves(null);
    const work = start(['a'], { deadline: Date.now() + 11000 });

    await clock.tickAsync(0);
    expect(classify).to.have.been.calledOnce;
    clock.setSystemTime(NOW + 11000);
    await clock.tickAsync(500);
    expect(classifyIntentsSpy).to.have.been.calledOnce;
    await clock.runAllAsync();
    const result = await work;

    expect(result.get('a')).to.equal(null);
    expect(classifyIntentsSpy).to.have.been.calledOnce;
    expect(classify).to.have.been.calledOnce;
    expect(clock.countTimers()).to.equal(0);
  });

  [200, 500].forEach((size) => {
    it(`bounds a real-helper ${size}-text all-timeout workload with eight concurrent calls`, async () => {
      let active = 0;
      let peakActive = 0;
      const attempts = new Map();
      classify.callsFake((text) => new Promise((resolve) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        attempts.set(text, (attempts.get(text) || 0) + 1);
        setTimeout(() => {
          active -= 1;
          resolve(null);
        }, 10000);
      }));
      const texts = Array.from({ length: size }, (_, index) => `prompt-${index}`);
      const deadline = Date.now() + 540000;

      let finishedAt;
      const work = start(texts, { deadline }).then((result) => {
        finishedAt = Date.now();
        return result;
      });
      await clock.tickAsync(540000);
      expect(finishedAt).to.be.a('number').at.most(deadline);
      const result = await work;

      expect(finishedAt).to.be.at.most(deadline);
      expect(peakActive).to.equal(8);
      expect(active).to.equal(0);
      expect(classify.callCount).to.be.lessThan(size * 5);
      expect([...attempts.values()].every((count) => count <= 5)).to.equal(true);
      expect(result.size).to.equal(attempts.size);
      expect([...result.values()].every((value) => value === null)).to.equal(true);
      texts.forEach((text) => expect(result.has(text)).to.equal(attempts.has(text)));
      if (size === 500) {
        expect(result.size).to.be.lessThan(size);
      }
      classifyIntentsSpy.getCalls().forEach(({ args }) => {
        expect(args[2].maxConcurrency).to.equal(8);
        expect(Number.isFinite(args[2].timeoutMs)).to.equal(true);
        expect(args[2].timeoutMs).to.be.greaterThan(0);
      });
      const snapshot = [...result];
      const { callCount } = classify;
      await clock.tickAsync(60000);
      expect([...result]).to.deep.equal(snapshot);
      expect(classify.callCount).to.equal(callCount);
      expect(clock.countTimers()).to.equal(0);
    });
  });
});
