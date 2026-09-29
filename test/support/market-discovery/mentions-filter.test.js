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

import { filterUsableMentions } from '../../../src/support/market-discovery/mentions-filter.js';

/**
 * This filter is what lets the published schema promise that `url` and `host` are always
 * populated, so each way a vendor row can fail that promise is pinned here.
 */
describe('Market Discovery mentions filter', () => {
  const usable = { source: 'https://example.com/a', host: 'example.com' };

  it('keeps a mention with an http(s) link and a resolvable host', () => {
    expect(filterUsableMentions([usable])).to.deep.equal([usable]);
    expect(filterUsableMentions([{ ...usable, source: 'http://example.com/a' }]))
      .to.have.lengthOf(1);
  });

  it('drops a mention whose link is not a resolvable http(s) URL', () => {
    const cases = [
      // X/Twitter returns an internal post id where a URL belongs.
      { ...usable, source: 'Tweet-ID: 1234567890' },
      { ...usable, source: 'ftp://example.com/a' },
      { ...usable, source: '' },
      { ...usable, source: undefined },
      { ...usable, source: 42 },
      // Scheme-only values pass a prefix test but have no host, so they would be published as a
      // `format: uri` link that resolves to nothing.
      { ...usable, source: 'https://' },
      { ...usable, source: 'http://' },
      { ...usable, source: 'https:///path' },
    ];
    cases.forEach((mention) => {
      expect(filterUsableMentions([mention]), JSON.stringify(mention.source)).to.deep.equal([]);
    });
  });

  it('drops a mention with no resolvable host', () => {
    const cases = ['', 'not a host', 'localhost', ' example.com', undefined, 42];
    cases.forEach((host) => {
      expect(filterUsableMentions([{ ...usable, host }]), JSON.stringify(host)).to.deep.equal([]);
    });
  });

  it('accepts a multi-label host and one with hyphens', () => {
    expect(filterUsableMentions([{ ...usable, host: 'news.sub-domain.example.co.uk' }]))
      .to.have.lengthOf(1);
  });

  it('returns an empty array for anything that is not an array, so callers can map unconditionally', () => {
    expect(filterUsableMentions(undefined)).to.deep.equal([]);
    expect(filterUsableMentions(null)).to.deep.equal([]);
    // The vendor can answer a success envelope with a bare string instead of a payload object.
    expect(filterUsableMentions('no data yet')).to.deep.equal([]);
    expect(filterUsableMentions({ results: [] })).to.deep.equal([]);
  });

  it('preserves order and keeps only the usable rows from a mixed page', () => {
    const second = { source: 'https://forum.example.net/t/1', host: 'forum.example.net' };
    const page = [usable, { ...usable, source: 'Tweet-ID: 1' }, second];
    expect(filterUsableMentions(page)).to.deep.equal([usable, second]);
  });
});
