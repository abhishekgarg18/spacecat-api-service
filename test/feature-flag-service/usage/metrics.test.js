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
import { createUsageMetrics } from '../../../src/feature-flag-service/usage/metrics.js';

describe('bounded usage health observations', () => {
  it('distinguishes no evidence, local acknowledgement and sticky degraded confidence', () => {
    const events = [];
    const metrics = createUsageMetrics({ emit: (event) => events.push(event) });
    expect(metrics.snapshot()).to.include({ confidence: 'UNKNOWN', lastSuccessAt: null, lagMs: null });
    metrics.observe({ outcome: 'failed', attempted: 2, duplicates: 1 });
    const failure = metrics.snapshot();
    expect(failure.confidence).to.equal('DEGRADED');
    expect(failure.lastFailureAt).to.be.a('number');
    metrics.observe({ outcome: 'recorded', attempted: 2, duplicates: 0 });
    const health = metrics.snapshot();
    expect(health).to.include({
      attempts: 2,
      successes: 1,
      confidence: 'DEGRADED',
      provenance: 'process-local-rpc-acknowledgement',
    });
    expect(health.lastSuccessAt).to.be.at.least(failure.lastFailureAt);
    expect(health.lagMs).to.be.at.least(0);
    expect(Object.isFrozen(health)).to.equal(true);
    expect(events.map((e) => e.code)).to.deep.equal([
      'fflags.usage_write_failed', 'fflags.usage_recorded',
    ]);
    expect(Object.keys(events[0]).sort()).to.deep.equal([
      'code', 'operation', 'outcome', 'at', 'attempted', 'deduplicated', 'provenance', 'confidence',
    ].sort());
    expect(JSON.stringify(events)).not.to.match(/flagId|flagName|organization|subject|sqlCoalesced/);
  });
  it('contains failing diagnostic callbacks', () => {
    const metrics = createUsageMetrics({
      emit: () => {
        throw new Error('secret');
      },
    });
    expect(() => metrics.observe({ outcome: 'failed', attempted: 1, duplicates: 0 })).not.to.throw();
    expect(metrics.snapshot().confidence).to.equal('DEGRADED');
  });
  it('measures exact elapsed acknowledgement lag rather than accepting constant zero', () => {
    const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    try {
      const metrics = createUsageMetrics();
      metrics.observe({ outcome: 'recorded', attempted: 1, duplicates: 0 });
      const at = Date.now();
      expect(metrics.snapshot()).to.include({ lastSuccessAt: at, lagMs: 0 });
      clock.tick(1250);
      expect(metrics.snapshot()).to.include({ lastSuccessAt: at, lagMs: 1250 });
      metrics.observe({ outcome: 'failed', attempted: 1, duplicates: 0 });
      clock.tick(250);
      expect(metrics.snapshot()).to.include({ confidence: 'DEGRADED', lastSuccessAt: at, lagMs: 1500 });
    } finally {
      clock.restore();
    }
  });
});
