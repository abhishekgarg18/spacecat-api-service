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
import {
  urlPresenceHref, aggregateTopUrlPerformers, aggregateNewlyCitedByPlatform,
  aggregateImprovedPrompts, aggregateCitationRateTrend, aggregateClaimCoveragePresence,
  buildClaimCoverage,
} from '../../../src/support/geo-experiment-report/insights.js';

describe('geo experiment report insights', () => {
  it('keeps the full URL and preserves malformed URLs through the UI fallback', () => {
    expect(urlPresenceHref('example.com/a?q=1')).to.equal('https://example.com/a?q=1');
    expect(urlPresenceHref('example.com')).to.equal('https://example.com/');
    expect(urlPresenceHref('[invalid')).to.equal('/[invalid');
    expect(urlPresenceHref('/[ invalid')).to.equal('/[ invalid');
  });

  it('sums platforms, sorts gains, omits unchanged and lost URLs, and caps only displayed rows', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      url: `example.com/${i}`, preRuns: 1, postRuns: i + 2, status: 'maintained',
    }));
    const table = {
      platforms: {
        a: [...rows, { url: 'example.com/lost', preRuns: 5, postRuns: 1 }, { url: 'example.com/same', preRuns: 1, postRuns: 1 }],
        b: [{ url: 'example.com/0', preRuns: 1, postRuns: 20 }],
      },
    };
    const result = aggregateTopUrlPerformers(table);
    expect(result.total).to.equal(12);
    expect(result.rows).to.have.length(10);
    expect(result.rows[0]).to.deep.equal({
      url: 'https://example.com/0', baseline: 2, after: 22, change: 20,
    });
    expect(result.rows[1]).to.deep.equal({
      url: 'https://example.com/11', baseline: 1, after: 13, change: 12,
    });
    expect(aggregateTopUrlPerformers({})).to.equal(null);
  });

  it('groups only gained citations per platform and retains all rows within each group', () => {
    expect(aggregateNewlyCitedByPlatform(null)).to.equal(null);
    expect(aggregateNewlyCitedByPlatform({
      platforms: {
        a: [
          { url: 'one', postRuns: 2, status: 'gained' },
          {
            url: 'two', preRuns: 0, postRuns: 3, status: 'gained',
          },
          {
            url: 'old', preRuns: 1, postRuns: 2, status: 'maintained',
          },
        ],
        b: [{ url: 'three', postRuns: 1, status: 'gained' }, { url: 'four', status: 'gained' }],
      },
    })).to.deep.equal({
      a: [{ url: 'one', before: 0, after: 2 }, { url: 'two', before: 0, after: 3 }],
      b: [{ url: 'three', before: 0, after: 1 }, { url: 'four', before: 0, after: 0 }],
    });
  });

  it('selects improved prompts, sorted by change and deduplicated by normalized text', () => {
    expect(aggregateImprovedPrompts({})).to.equal(null);
    expect(aggregateImprovedPrompts({
      prompts: [{ prompt: 'A', status: 'improved' }, { prompt: ' B ', status: 'improved' }, { prompt: 'C', status: 'no_impact' }],
      promptRates: [
        { prompt: 'A', change: 1 }, { prompt: ' B ', change: 3 },
        { prompt: 'b', change: 4 }, { prompt: 'C', change: 5 },
      ],
    }).map(({ prompt, change }) => ({ prompt, change })))
      .to.deep.equal([{ prompt: ' B ', change: 3 }, { prompt: 'A', change: 1 }]);
    // Both spellings are improved: only the dedup removes the lower one.
    expect(aggregateImprovedPrompts({
      prompts: [{ prompt: ' B ', status: 'improved' }, { prompt: 'b', status: 'improved' }],
      promptRates: [{ prompt: ' B ', change: 3 }, { prompt: 'b', change: 4 }],
    }).map(({ prompt, change }) => ({ prompt, change })))
      .to.deep.equal([{ prompt: 'b', change: 4 }]);
  });

  it('builds a continuous trend, filters malformed points and omits empty date fields', () => {
    for (const table of [null, [], {}, { citationRateTrend: [] }]) {
      expect(aggregateCitationRateTrend(table)).to.deep.equal([]);
    }
    expect(aggregateCitationRateTrend({ citationRateTrend: { pre: 'bad' } })).to.deep.equal([]);
    expect(aggregateCitationRateTrend({
      citationRateTrend: {
        pre: [null, [], { rate: 0.1, date: '2026-01-01' }, { rate: 0.2, date: '' }],
        post: [{ rate: 0.3 }, { rate: 0.4, date: '2026-01-04' }],
      },
    })).to.deep.equal([
      {
        label: 'Pre Execution 1', timestamp: 1, pre: 0.1, preDate: '2026-01-01',
      },
      { label: 'Pre Execution 2', timestamp: 2, pre: 0.2 },
      { label: 'Post Execution 1', timestamp: 3, post: 0.3 },
      {
        label: 'Post Execution 2', timestamp: 4, post: 0.4, postDate: '2026-01-04',
      },
    ]);
    expect(aggregateCitationRateTrend({ citationRateTrend: { post: [{ rate: 1 }] } }))
      .to.deep.equal([{ label: 'Post Execution 1', timestamp: 1, post: 1 }]);
  });

  it('averages only pages having both rates and returns null when none qualify', () => {
    for (const summary of [undefined, {}, { urlRows: {} }, {
      urlRows: [null, {}, { rates: {} }, { rates: { 'claim-citation-rate': { pre: null, post: 1 } } }, { rates: { 'claim-citation-rate': { pre: 1 } } }],
    }]) {
      expect(aggregateClaimCoveragePresence(summary)).to.equal(null);
    }
    expect(aggregateClaimCoveragePresence({
      urlRows: [
        { rates: { 'claim-citation-rate': { pre: 0, post: 1 } } },
        { rates: { 'claim-citation-rate': { pre: 0.5, post: 0.5 } } },
      ],
    })).to.deep.equal({ pre: 0.25, post: 0.75, change: 0.5 });
  });

  it('requires available claim coverage and defaults missing arrays', () => {
    for (const summary of [null, [], {}, { status: 'unavailable' }]) {
      expect(buildClaimCoverage(summary)).to.equal(null);
    }
    expect(buildClaimCoverage({ status: 'available' })).to.deep.equal({
      metrics: [], presenceMetric: null, examples: [], topFacts: [],
    });
  });

  it('projects headline metrics, examples and facts without leaking unrelated fields', () => {
    const metric = {
      id: 'claim-capture-rate', label: 'Capture', available: true, pre: 1, post: 2, change: 1, definition: 'Rate',
    };
    const example = {
      claim: 'Fact', type: 'feature', url: '/page', prompt: 'Question', preExcerpt: 'Before', postExcerpt: 'After', preRate: 0, postRate: 1, delta: 1,
    };
    const fact = {
      url: '/page', claim: 'Fact', type: 'feature', pre: 0, post: 1, delta: 1,
    };
    const result = buildClaimCoverage({
      status: 'available',
      categories: [null, {}, { metrics: [null, { id: 'other' }, { ...metric, private: true }] }],
      examples: [{ ...example, private: true }],
      topFacts: [{ ...fact, private: true }],
      urlRows: [{ rates: { 'claim-citation-rate': { pre: 0, post: 1 } } }],
    });
    expect(result).to.deep.equal({
      metrics: [metric],
      presenceMetric: {
        id: 'claim-citation-rate', available: true, pre: 0, post: 1, change: 1,
      },
      examples: [example],
      topFacts: [fact],
    });
  });
});
