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
  MAX_LOGGED_MARKETS,
  inputMarketCarriers,
  summarizeMarkets,
} from '../../../src/support/serenity/market-summary.js';

describe('serenity market summary for logs', () => {
  it('reads the single CSV market and every manual-prompt market', () => {
    const csv = { kind: 'csv', geoTargetId: 2036, languageCode: 'en' };
    const prompts = [{ text: 'secret prompt', geoTargetId: 2250, languageCode: 'fr' }];

    expect(inputMarketCarriers(csv)).to.deep.equal([csv]);
    expect(inputMarketCarriers({ kind: 'manual', prompts })).to.equal(prompts);
    expect(inputMarketCarriers({ kind: 'manual' })).to.deep.equal([]);
    expect(inputMarketCarriers(undefined)).to.deep.equal([]);
  });

  it('returns a sorted, de-duplicated scalar list without prompt text', () => {
    const summary = summarizeMarkets([
      { geoTargetId: 2250, languageCode: 'FR', text: 'must not be logged' },
      { geoTargetId: 2036, languageCode: 'en' },
      { geoTargetId: 2250, languageCode: 'fr' },
    ]);

    expect(summary).to.deep.equal({
      markets: '2036/en,2250/fr', marketCount: 2, marketsTruncated: false,
    });
    expect(JSON.stringify(summary)).to.not.include('must not be logged');
  });

  it('normalizes a numeric-string geoTargetId exactly as the import worker does', () => {
    expect(summarizeMarkets([{ geoTargetId: '2036', languageCode: 'en' }])).to.deep.equal({
      markets: '2036/en', marketCount: 1, marketsTruncated: false,
    });
    expect(summarizeMarkets([
      { geoTargetId: '2036', languageCode: 'en' },
      { geoTargetId: 2036, languageCode: 'en' },
    ]).marketCount).to.equal(1);
  });

  it('ignores invalid or missing markets rather than guessing', () => {
    for (const entries of [
      [],
      [undefined, null, {}],
      [{ geoTargetId: 'abc', languageCode: 'en' }],
      [{ geoTargetId: '', languageCode: 'en' }],
      [{ geoTargetId: 2036, languageCode: 'english!' }],
      [{ geoTargetId: 2036 }],
      [{ geoTargetId: -1, languageCode: 'en' }],
      [{ geoTargetId: 20.5, languageCode: 'en' }],
    ]) {
      expect(summarizeMarkets(entries)).to.deep.equal({
        markets: '', marketCount: 0, marketsTruncated: false,
      });
    }
  });

  it('bounds the named markets, keeps the exact count and never adds a pseudo-label', () => {
    const entries = Array.from({ length: MAX_LOGGED_MARKETS + 3 }, (_, index) => ({
      geoTargetId: 1000 + index, languageCode: 'en',
    }));

    const summary = summarizeMarkets(entries);

    expect(summary.marketCount).to.equal(MAX_LOGGED_MARKETS + 3);
    expect(summary.marketsTruncated).to.equal(true);
    const named = summary.markets.split(',');
    expect(named).to.have.length(MAX_LOGGED_MARKETS);
    expect(named.every((label) => /^\d+\/[a-z-]+$/.test(label))).to.equal(true);
  });
});
