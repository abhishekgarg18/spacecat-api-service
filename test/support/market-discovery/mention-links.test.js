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
  usableMentionHost,
  usableMentionUrl,
} from '../../../src/support/market-discovery/mention-links.js';

/**
 * Mentions are never dropped, so these checks are what keep a non-link out of the published
 * `url` (a client renders it as a link) and a broken host out of `host`.
 */
describe('Market Discovery mention links', () => {
  const usable = { source: 'https://example.com/a', host: 'example.com' };

  it('keeps an http(s) link and a resolvable host', () => {
    expect(usableMentionUrl(usable)).to.equal('https://example.com/a');
    expect(usableMentionUrl({ ...usable, source: 'http://example.com/a' })).to.equal('http://example.com/a');
    expect(usableMentionHost(usable)).to.equal('example.com');
    expect(usableMentionHost({ host: 'news.sub-domain.example.co.uk' })).to.equal('news.sub-domain.example.co.uk');
  });

  it('turns an X post id into the post\'s link', () => {
    expect(usableMentionUrl({ source: 'Tweet-ID: 2109901958374924540', host: 'twitter.com' }))
      .to.equal('https://x.com/i/web/status/2109901958374924540');
  });

  it('nulls a link that is not a resolvable http(s) URL', () => {
    const sources = [
      // Only the exact X post id form becomes a link.
      'Tweet-ID: 12a',
      'Tweet-ID:',
      'ftp://example.com/a',
      // eslint-disable-next-line no-script-url
      'javascript:alert(1)',
      '',
      undefined,
      42,
      // Scheme-only values pass a prefix test but have no host.
      'https://',
      'http://',
      'https:///path',
    ];
    sources.forEach((source) => {
      expect(usableMentionUrl({ ...usable, source }), JSON.stringify(source)).to.equal(null);
    });
  });

  it('nulls a host that is not a plausible domain', () => {
    ['', 'not a host', 'localhost', ' example.com', undefined, 42].forEach((host) => {
      expect(usableMentionHost({ ...usable, host }), JSON.stringify(host)).to.equal(null);
    });
  });

  it('tolerates a missing mention', () => {
    expect(usableMentionUrl(undefined)).to.equal(null);
    expect(usableMentionHost(null)).to.equal(null);
  });
});
