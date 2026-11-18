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
  normalizeUrl, getLatestOaeValidationJobId, getRoutingOutcomesBySuggestionId,
  isDomainWideExperiment, buildDeployedUrlEntries, resolveReportPlatforms, buildSuggestionUrlMap,
} from '../../../src/support/geo-experiment-report/header.js';

describe('geo experiment report header', () => {
  it('normalizes URL comparison keys, preserving queries on supported domains', () => {
    for (const [input, output] of [
      [undefined, undefined], [null, null], [7, 7], ['', ''],
      ['/path/?q=1', '/path'], ['/', '/'], ['/path?q=1#hash', '/path#hash'],
      [' example.com/path/?q=1 ', 'https://www.example.com/path'],
      ['https://sub.example.com/a?q=1', 'https://sub.example.com/a'],
      ['https://www.example.com/', 'https://www.example.com'],
      ['https://youtube.com/watch?v=1', 'https://www.youtube.com/watch?v=1'],
      ['https://video.youtube.com/watch?v=1', 'https://video.youtube.com/watch?v=1'],
      ['bad host/?q=1', 'bad host'],
    ]) {
      expect(normalizeUrl(input), String(input)).to.equal(output);
    }
  });

  it('exposes uppercase schemes being parsed as hostnames before their fallback is reachable', () => {
    expect(normalizeUrl('HTTP://example.com/a')).to.equal('https://www.http//example.com/a');
    expect(normalizeUrl('HTTPS://example.com/a')).to.equal('https://www.https//example.com/a');
    expect(normalizeUrl('HTTP://exa mple.com/')).to.equal('https://www.http//exa%20mple.com');
    expect(normalizeUrl('HTTPS://exa mple.com/')).to.equal('https://www.https//exa%20mple.com');
  });

  it('takes only the final routing job id and recognizes domain-wide patterns', () => {
    for (const value of [undefined, {}, []]) {
      expect(getLatestOaeValidationJobId(value)).to.equal(undefined);
    }
    expect(getLatestOaeValidationJobId(['old', 'latest'])).to.equal('latest');
    expect(isDomainWideExperiment()).to.equal(false);
    expect(isDomainWideExperiment({ patterns: '/*' })).to.equal(false);
    expect(isDomainWideExperiment({ patterns: ['/a'] })).to.equal(false);
    expect(isDomainWideExperiment({ patterns: ['/a', '/*'] })).to.equal(true);
  });

  it('maps routing states and preserves numeric and nonempty string origin status', () => {
    expect(getRoutingOutcomesBySuggestionId()).to.deep.equal(new Map());
    const suggestions = [
      { suggestionId: 'pending', status: 'IN_PROGRESS', outcome: 'pass' },
      { suggestionId: 'pass', outcome: 'pass', metadata: { origin_status: 200 } },
      { suggestionId: 'fail', outcome: 'fail', metadata: { origin_status: '404' } },
      { suggestionId: 'empty', outcome: 'other', metadata: { origin_status: '' } },
      { suggestionId: 'bool', metadata: { origin_status: false } },
      { suggestionId: 'missing' },
    ];
    expect(getRoutingOutcomesBySuggestionId({ suggestions })).to.deep.equal(new Map([
      ['pending', { outcome: 'pending' }],
      ['pass', { outcome: 'pass', originStatus: 200 }],
      ['fail', { outcome: 'fail', originStatus: '404' }],
      ['empty', { outcome: 'unknown', originStatus: undefined }],
      ['bool', { outcome: 'unknown', originStatus: undefined }],
      ['missing', { outcome: 'unknown', originStatus: undefined }],
    ]));
  });

  it('deduplicates deployed URLs, tags measured matches, and carries routing outcomes', () => {
    const input = {
      measuredUrls: ['https://example.com/a/', '/unmatched', '/unmatched'],
      suggestionIds: ['a', 'duplicate', 'missing', 'b'],
      suggestionUrlById: new Map([
        ['a', 'https://example.com/a'], ['duplicate', 'https://example.com/a/?q=1'], ['b', '/b'],
      ]),
      routingOutcomesBySuggestionId: new Map([['a', { outcome: 'pass', originStatus: 200 }]]),
      includeUnmatchedMeasuredUrls: true,
    };
    const expected = [
      {
        url: 'https://example.com/a', measured: true, routingOutcome: 'pass', routingOriginStatus: 200,
      },
      {
        url: '/b', measured: false, routingOutcome: undefined, routingOriginStatus: undefined,
      },
    ];
    expect(buildDeployedUrlEntries(input)).to.deep.equal([...expected, { url: '/unmatched', measured: true }]);
    expect(buildDeployedUrlEntries({ ...input, includeUnmatchedMeasuredUrls: false }))
      .to.deep.equal(expected);
    expect(buildDeployedUrlEntries({
      ...input, suggestionIds: ['a'], routingOutcomesBySuggestionId: undefined, includeUnmatchedMeasuredUrls: false,
    })[0]).to.include({ measured: true, routingOutcome: undefined });
  });

  it('attaches high-impact routing outcomes to domain-wide measured URLs', () => {
    const entries = buildDeployedUrlEntries({
      measuredUrls: ['https://example.com/a', 'https://example.com/b', 'https://example.com/c'],
      suggestionIds: ['pattern'],
      measuredSuggestionIds: ['hi-a', 'hi-a2', 'hi-b', 'hi-outside', 'hi-missing', 'hi-none'],
      suggestionUrlById: new Map([
        ['pattern', 'https://example.com/a/'],
        ['hi-a', 'https://example.com/a'],
        ['hi-a2', 'https://example.com/a?x=1'],
        ['hi-b', 'https://example.com/b'],
        ['hi-outside', 'https://example.com/other'],
        ['hi-none', 'https://example.com/c'],
      ]),
      routingOutcomesBySuggestionId: new Map([
        ['hi-a', { outcome: 'fail', originStatus: 404 }],
        ['hi-a2', { outcome: 'pass', originStatus: 200 }],
        ['hi-b', { outcome: 'unknown', originStatus: 'timeout' }],
        ['hi-outside', { outcome: 'pass', originStatus: 200 }],
      ]),
      includeUnmatchedMeasuredUrls: true,
    });
    expect(entries).to.deep.equal([
      {
        url: 'https://example.com/a/', measured: true, routingOutcome: 'fail', routingOriginStatus: 404,
      },
      {
        url: 'https://example.com/b', measured: true, routingOutcome: 'unknown', routingOriginStatus: 'timeout',
      },
      { url: 'https://example.com/c', measured: true },
    ]);
  });

  it('uses configured platforms measured by insights or Brand Presence, then falls back', () => {
    const metadata = { scheduleConfig: { pre: { platforms: ['chatgpt_paid', 'perplexity'] } } };
    expect(resolveReportPlatforms({ metadata })).to.deep.equal({
      platforms: ['chatgpt_paid', 'perplexity'], platformEntries: ['chatgpt_paid', 'perplexity'],
    });
    expect(resolveReportPlatforms({
      metadata, insightsPlatformIds: ['perplexity'], effectivePlatforms: ['chatgpt_paid'],
    })).to.deep.equal({ platforms: ['perplexity'], platformEntries: ['perplexity'] });
    expect(resolveReportPlatforms({ metadata, effectivePlatforms: ['chatgpt_paid'] }))
      .to.deep.equal({ platforms: ['chatgpt_paid'], platformEntries: ['chatgpt_paid'] });
    expect(resolveReportPlatforms({ metadata, effectivePlatforms: [], newlyCitedPlatforms: ['other'] }))
      .to.deep.equal({ platforms: ['other'], platformEntries: ['other'] });
    expect(resolveReportPlatforms({ newlyCitedPlatforms: ['other'] }))
      .to.deep.equal({ platforms: ['other'], platformEntries: ['other'] });
    expect(resolveReportPlatforms({ metadata: {}, newlyCitedPlatforms: [] })).to.deep.equal({
      platforms: ['chatgpt_paid', 'chatgpt_free', 'perplexity'],
      platformEntries: ['chatgpt_paid', 'chatgpt_free', 'perplexity'],
    });
  });

  it('maps only suggestions with both an id and URL', () => {
    expect(buildSuggestionUrlMap(null)).to.deep.equal(new Map());
    expect(buildSuggestionUrlMap([
      { getId: () => 'ok', getData: () => ({ url: '/a' }) },
      { getId: () => '', getData: () => ({ url: '/b' }) },
      { getId: () => 'missing', getData: () => undefined },
      { getId: () => 'empty', getData: () => ({ url: '' }) },
    ])).to.deep.equal(new Map([['ok', '/a']]));
  });
});
