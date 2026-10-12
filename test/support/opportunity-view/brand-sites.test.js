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

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import {
  canonicalSiteBase,
  findMatchingSiteByUrl,
  matchBrandSites,
  normalizeBaseUrlForCompare,
} from '../../../src/support/opportunity-view/brand-sites.js';

/*
 * The expected values in the fixture were produced by running the UI functions themselves
 * (project-elmo-ui, the SHA recorded in the fixture) over these cases, so a divergence of the port
 * from the UI is a failing test rather than a review comment.
 */
const vectors = JSON.parse(readFileSync(new URL('../../fixtures/opportunity-view/brand-sites-vectors.json', import.meta.url), 'utf8'));

describe('opportunity index brand-to-site matching: UI vectors', () => {
  it('records which UI revision the vectors were produced from', () => {
    expect(vectors.generatedFrom.repository).to.equal('Adobe-AEM-Sites/project-elmo-ui');
    expect(vectors.generatedFrom.sha).to.match(/^[0-9a-f]{40}$/);
  });

  describe('normalizeBaseUrlForCompare', () => {
    vectors.normalize.forEach(({ input, expected }) => {
      it(`${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
        expect(normalizeBaseUrlForCompare(input)).to.equal(expected);
      });
    });

    it('returns an empty key for a missing input', () => {
      expect(normalizeBaseUrlForCompare(undefined)).to.equal('');
      expect(normalizeBaseUrlForCompare(null)).to.equal('');
    });
  });

  describe('canonicalSiteBase', () => {
    vectors.canonical.forEach(({ input, expected }) => {
      it(`${JSON.stringify(input)} -> ${JSON.stringify(expected)}`, () => {
        expect(canonicalSiteBase(input)).to.equal(expected);
      });
    });
  });

  describe('findMatchingSiteByUrl', () => {
    vectors.find.forEach(({ sites, input, expectedSiteId }) => {
      it(`${sites}: ${JSON.stringify(input)} -> ${expectedSiteId ?? 'no site'}`, () => {
        const match = findMatchingSiteByUrl(input, vectors.siteLists[sites]);
        expect(match?.id ?? null).to.equal(expectedSiteId);
      });
    });

    it('returns null without sites', () => {
      expect(findMatchingSiteByUrl('https://a.com', undefined)).to.equal(null);
      expect(findMatchingSiteByUrl('https://a.com', null)).to.equal(null);
    });

    it('returns null for a missing url', () => {
      expect(findMatchingSiteByUrl(undefined, vectors.siteLists.plain)).to.equal(null);
    });
  });

  describe('matchBrandSites', () => {
    vectors.brands.forEach(({
      name, sites, baseUrl, urls, expectedSiteIds,
    }) => {
      it(name, () => {
        const brand = { baseUrl, urls: urls.map((value) => ({ value })) };
        const matched = matchBrandSites(brand, vectors.siteLists[sites]);
        expect(matched.map((site) => site.id)).to.deep.equal(expectedSiteIds);
      });
    });
  });
});

describe('opportunity index brand-to-site matching: server determinism', () => {
  const sites = vectors.siteLists.plain;

  it('gives the same sites whatever order the brand URLs arrive in', () => {
    const values = ['https://shop.example.com', 'https://other.org', 'https://www.example.com'];
    const urls = (list) => list.map((value) => ({ value }));
    const forward = matchBrandSites({ baseUrl: null, urls: urls(values) }, sites);
    const backward = matchBrandSites({ baseUrl: null, urls: urls([...values].reverse()) }, sites);
    expect(forward.map((site) => site.id)).to.deep.equal(backward.map((site) => site.id));
  });

  it('puts the base URL first, then the sorted URLs', () => {
    const matched = matchBrandSites({
      baseUrl: 'https://other.org',
      urls: [{ value: 'https://www.example.com' }, { value: 'https://shop.example.com' }],
    }, sites);
    expect(matched.map((site) => site.baseURL)).to.deep.equal([
      'https://other.org', 'https://shop.example.com', 'https://www.example.com',
    ]);
  });

  it('ignores entries without a string value and a brand without URLs', () => {
    const urls = [{}, { value: null }, null, { value: 7 }];
    expect(matchBrandSites({ urls }, sites)).to.deep.equal([]);
    expect(matchBrandSites({}, sites)).to.deep.equal([]);
    expect(matchBrandSites(null, sites)).to.deep.equal([]);
  });

  it('holds a site once when two different origins resolve to it', () => {
    // The origin dedupe keys keep the scheme, so these are two candidates for one site.
    const matched = matchBrandSites({
      baseUrl: 'https://example.com',
      urls: [{ value: 'http://example.com' }],
    }, vectors.siteLists.pathScoped);
    expect(matched.map((site) => site.baseURL)).to.deep.equal(['https://example.com']);
  });
});
