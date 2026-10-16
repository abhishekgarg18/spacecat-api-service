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
import { normalizeCompetitorInputs, normalizeCompetitorUrl } from '../../src/support/competitor-url.js';

describe('competitor URL write contract', () => {
  [
    [' HTTPS://EXAMPLE.COM/A,b;c?Q=X#Frag ', 'https://example.com/A,b;c?Q=X#Frag'],
    ['http://LOCALHOST', 'http://localhost'],
    ['https://Example.com:443/a/../b', 'https://example.com:443/a/../b'],
    ['https://Example.com/%2f?q=%2F#A', 'https://example.com/%2f?q=%2F#A'],
    ['http://[2001:DB8::1]:8080/path', 'http://[2001:db8::1]:8080/path'],
    ['https://Example.com?Q=1#Frag', 'https://example.com?Q=1#Frag'],
    ['https://BÜCHER.example:0443/?#', 'https://bücher.example:0443/?#'],
    ['https://Example.com?', 'https://example.com?'],
    ['https://Example.com#', 'https://example.com#'],
    ['https://Example.com/?#', 'https://example.com/?#'],
    ['https://BÜCHER.example:0443/X', 'https://bücher.example:0443/X'],
    ['http://999.999.999.999', 'http://999.999.999.999'],
    ['http://123.456', 'http://123.456'],
    ['http://example.com:0', 'http://example.com:0'],
    ['https://.', 'https://.'],
    ['https://a..b', 'https://a..b'],
    ['https://exa\u200bmple.com', 'https://exa\u200bmple.com'],
  ].forEach(([input, output]) => {
    it(`preserves raw suffix and explicit port for ${input}`, () => {
      expect(normalizeCompetitorUrl(input, 'Rival')).to.equal(output);
    });
  });

  [
    '', ' \t ', null, '//example.com', 'https:example.com', 'https:///example.com',
    'ftp://example.com', 'https://user:password@example.com', 'https://@example.com',
    'https://example.com\\bad', 'https://exa mple.com', 'https://example.com/a\nb',
    'https://example.com:99999', 'https://[broken/path', 'https://example.com:',
    'https://example.com:abc', 'https://example.com/\u0085', 'https://%65xample.com',
    'https://host:', 'https://host:+1', 'https://host:１２', 'https://[::1]junk',
    'https://host%2eexample', 'https://host|evil', 'https://exa<mple.com', 'https://host/a\u0085b',
    'https://host／path', 'https://host：443', 'https://[1:2:3]/', 'https://[127.0.0.1]/',
    'http\u017f://example.com',
  ].forEach((input) => {
    it(`rejects invalid input ${JSON.stringify(input)} with competitor identity`, () => {
      expect(() => normalizeCompetitorUrl(input, 'Rival'))
        .to.throw('Competitor "Rival"');
    });
  });

  it('preserves omission only for a valid exact stored name without copying the URL', () => {
    const rows = [{ name: 'Rival', url: 'https://rival.example' }];
    expect(normalizeCompetitorInputs([{ name: 'Rival', aliases: [] }], rows))
      .to.deep.equal([{ name: 'Rival', aliases: [] }]);
    expect(() => normalizeCompetitorInputs([{ name: 'rival' }], rows)).to.throw('rival');
    expect(() => normalizeCompetitorInputs([{ name: 'Rival' }], [
      { name: 'Rival', url: null },
    ])).to.throw('Rival');
  });

  it('leaves an omitted collection untouched and rejects a non-array collection', () => {
    expect(normalizeCompetitorInputs(undefined)).to.equal(undefined);
    expect(normalizeCompetitorInputs(null)).to.equal(null);
    expect(() => normalizeCompetitorInputs({ name: 'Rival', url: 'https://rival.example' }))
      .to.throw('Competitors must be an array');
  });

  it('rejects explicit invalid URLs even for duplicate or protected entries', () => {
    expect(() => normalizeCompetitorInputs([
      { name: 'Rival', url: 'https://rival.example' },
      {
        name: 'Rival', url: null, source: 'discovered', status: 'ignored',
      },
    ])).to.throw('Rival');
  });
});
