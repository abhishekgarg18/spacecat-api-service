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
  readViewQuery, readIndexQuery, queryForType, PAGE_URL_MAX_LENGTH, VIEW_MODES,
  AI_SUMMARY_CONTAINS_MAX_LENGTH,
} from '../../../src/support/opportunity-view/parameters.js';
import { pageKey } from '../../../src/support/opportunity-view/page-key.js';

const AGENTIC = 'llm-error-pages-5xx';
const invalid = (fn) => expect(fn).to.throw().with.property('status', 400);

describe('lean view parameters', () => {
  it('accepts absent query and native scalar locale', () => {
    expect(readViewQuery(undefined)).to.deep.equal({});
    expect(readViewQuery(null)).to.deep.equal({});
    expect(queryForType('generic-opportunity', readViewQuery({ locale: 'fr_fr' })))
      .to.deep.equal({ locale: 'fr_fr' });
  });

  it('rejects old framework controls before source reads', () => {
    ['q', 'bucket', 'mode', 'sort', 'limit', 'cursor', 'representation', 'type',
      'includePendingValidation', 'filter[category]'].forEach((key) => {
      invalid(() => readViewQuery({ [key]: 'value' }));
    });
  });

  it('rejects malformed query values and repeated scalar locale', () => {
    [[], 'locale', { locale: ['fr_fr', 'en_us'] }, { locale: null },
      { locale: 'fr-FR' }, { locale: '' }, { country: [] }, { userAgent: [3] },
      { category: ' ' }, { period: [null] }].forEach((query) => {
      invalid(() => readViewQuery(query));
    });
  });

  it('normalizes Agentic strings to unique lists without mutating inputs', () => {
    const query = readViewQuery({ period: ['2026-W05', '2026-W05'], userAgent: 'ClaudeBot' });
    expect(queryForType(AGENTIC, query)).to.deep.equal({
      period: ['2026-W05'], userAgent: ['ClaudeBot'],
    });
    expect(query.period).to.deep.equal(['2026-W05', '2026-W05']);
    invalid(() => queryForType(AGENTIC, { storeView: 'https://example.test/store' }));
  });

  it('allows only real server-side input selectors for Commerce and Summarization', () => {
    expect(queryForType('commerce-product-page-enrichment', { storeView: 'store' }))
      .to.deep.equal({ storeView: 'store' });
    expect(queryForType('summarization', {
      platform: 'chatgpt',
      category: 'Coffee',
      region: 'US',
      channel: 'owned',
      citationWindow: 'last-4-weeks',
    })).to.deep.equal({
      platform: 'chatgpt',
      category: 'Coffee',
      region: 'US',
      channel: 'owned',
      citationWindow: 'last-4-weeks',
    });
    invalid(() => queryForType('commerce-product-catalog-enrichment', { storeView: ['store'] }));
    invalid(() => queryForType('summarization', { category: ['Coffee'] }));
    // platform and citationWindow have one value domain across every family, so they are rejected
    // at read time, before the opportunity type is known and before any lookup.
    invalid(() => readViewQuery({ platform: 'unknown' }));
    invalid(() => readViewQuery({ citationWindow: 'last-week' }));
    invalid(() => readViewQuery({ storeView: ['store'] }));
  });

  it('accepts excludeAiSummary as a literal true or false, for prerender only', () => {
    ['true', 'false'].forEach((value) => {
      const query = readViewQuery({ excludeAiSummary: value });
      expect(query).to.deep.equal({ excludeAiSummary: value });
      expect(queryForType('prerender', query)).to.deep.equal({ excludeAiSummary: value });
      expect(queryForType('prerender', readViewQuery({ excludeAiSummary: value, locale: 'fr_fr' })))
        .to.deep.equal({ excludeAiSummary: value, locale: 'fr_fr' });
    });
  });

  it('rejects an invalid, blank or repeated excludeAiSummary before any lookup', () => {
    ['TRUE', 'True', '1', '0', 'yes', 'on', 'null', ' true', 'true '].forEach((value) => {
      invalid(() => readViewQuery({ excludeAiSummary: value }));
    });
    ['', '  ', null, undefined, true, 1, [], ['true'], ['true', 'true'], ['true', 'false']]
      .forEach((value) => {
        invalid(() => readViewQuery({ excludeAiSummary: value }));
      });
    let error;
    try {
      readViewQuery({ excludeAiSummary: 'yes' });
    } catch (e) {
      error = e;
    }
    expect(error.parameter).to.equal('excludeAiSummary');
    expect(error.message).to.equal('Invalid opportunity view parameter: excludeAiSummary');
  });

  it('rejects excludeAiSummary on every type but prerender', () => {
    [AGENTIC, 'info-gain', 'wikipedia-analysis', 'llm-blocked', 'cited-analysis',
      'generic-opportunity', 'offsite-competitor-analysis', 'toc', 'summarization',
      'commerce-product-page-enrichment'].forEach((type) => {
      ['true', 'false'].forEach((value) => {
        invalid(() => queryForType(type, readViewQuery({ excludeAiSummary: value })));
      });
    });
  });

  describe('mode and aiSummaryContains (LLMO-8464)', () => {
    const rejected = (data, parameter) => {
      let error;
      try {
        readViewQuery(data);
      } catch (e) {
        error = e;
      }
      expect(error, JSON.stringify(data)).to.be.an('error');
      expect(error.status).to.equal(400);
      expect(error.parameter).to.equal(parameter);
    };

    it('publishes the three modes and the search length limit', () => {
      expect(VIEW_MODES).to.deep.equal(['full', 'summary', 'ai-summary-matches']);
      expect(AI_SUMMARY_CONTAINS_MAX_LENGTH).to.equal(512);
    });

    it('accepts full and summary alone, and the matches mode with its text, for prerender', () => {
      [{ mode: 'full' }, { mode: 'summary', excludeAiSummary: 'true' },
        { mode: 'ai-summary-matches', aiSummaryContains: 'Product copy' },
        { mode: 'ai-summary-matches', aiSummaryContains: 'x'.repeat(512), locale: 'fr_fr' },
      ].forEach((data) => {
        expect(queryForType('prerender', readViewQuery(data))).to.deep.equal(data);
      });
    });

    it('rejects an unknown, blank or repeated mode before any lookup', () => {
      ['FULL', 'cards', 'records', ' summary', '', '  ', ['summary'], ['full', 'summary']]
        .forEach((mode) => rejected({ mode }, 'mode'));
    });

    it('keeps the text and the matches mode together, and bounds the text', () => {
      rejected({ aiSummaryContains: 'copy' }, 'aiSummaryContains');
      rejected({ mode: 'summary', aiSummaryContains: 'copy' }, 'aiSummaryContains');
      rejected({ mode: 'ai-summary-matches' }, 'aiSummaryContains');
      rejected({ mode: 'ai-summary-matches', aiSummaryContains: '   ' }, 'aiSummaryContains');
      rejected({ mode: 'ai-summary-matches', aiSummaryContains: 'x'.repeat(513) }, 'aiSummaryContains');
      rejected({ mode: 'ai-summary-matches', aiSummaryContains: ['a', 'b'] }, 'aiSummaryContains');
    });

    it('counts the text in characters (code points), not UTF-16 code units', () => {
      // Each emoji is one character but two UTF-16 code units.
      const text = '\u{1F600}'.repeat(512);
      expect(text.length).to.equal(1024);
      const data = { mode: 'ai-summary-matches', aiSummaryContains: text };
      expect(queryForType('prerender', readViewQuery(data))).to.deep.equal(data);
      rejected({ mode: 'ai-summary-matches', aiSummaryContains: `${text}x` }, 'aiSummaryContains');
    });

    it('rejects a mode on every type but prerender', () => {
      ['info-gain', 'llm-blocked', 'toc', 'summarization', 'commerce-product-page-enrichment',
        AGENTIC].forEach((type) => {
        invalid(() => queryForType(type, readViewQuery({ mode: 'summary' })));
        invalid(() => queryForType(type, readViewQuery({ mode: 'full' })));
      });
    });
  });

  it('does not turn client-side tabs or selectors into generic family parameters', () => {
    ['prerender', 'info-gain', 'wikipedia-analysis', 'llm-blocked', 'cited-analysis',
      'generic-opportunity', 'offsite-competitor-analysis', 'toc', 'content-freshness']
      .forEach((type) => {
        invalid(() => queryForType(type, { category: 'Coffee' }));
        invalid(() => queryForType(type, { storeView: 'store' }));
        expect(queryForType(type, { locale: 'en_us' })).to.deep.equal({ locale: 'en_us' });
      });
  });
});

describe('lean opportunity index parameters', () => {
  const SITE = '019ee4aa-0000-7000-8000-000000000a01';

  it('accepts an absent query and a single site UUID, defaulting to records mode', () => {
    expect(readIndexQuery(undefined)).to.deep.equal({ mode: 'records' });
    expect(readIndexQuery(null)).to.deep.equal({ mode: 'records' });
    expect(readIndexQuery({})).to.deep.equal({ mode: 'records' });
    expect(readIndexQuery({ siteId: SITE })).to.deep.equal({ siteId: SITE, mode: 'records' });
  });

  it('accepts mode records or cards, with or without siteId', () => {
    expect(readIndexQuery({ mode: 'records' })).to.deep.equal({ mode: 'records' });
    expect(readIndexQuery({ mode: 'cards' })).to.deep.equal({ mode: 'cards' });
    expect(readIndexQuery({ mode: 'cards', siteId: SITE }))
      .to.deep.equal({ mode: 'cards', siteId: SITE });
  });

  it('rejects an unknown, repeated, blank, re-cased or non-string mode', () => {
    [{ mode: 'card' }, { mode: 'Cards' }, { mode: ' cards' }, { mode: '' }, { mode: null },
      { mode: ['cards'] }, { mode: ['cards', 'cards'] }, { mode: 1 }, { mode: SITE }]
      .forEach((query) => invalid(() => readIndexQuery(query)));
  });

  it('rejects every key but siteId, mode and pageUrl, including locale and the raw routes\' site_id alias', () => {
    ['locale', 'site_id', 'brandId', 'limit', 'cursor', 'type', 'status', 'url', 'urls'].forEach((key) => {
      invalid(() => readIndexQuery({ [key]: SITE }));
    });
    invalid(() => readIndexQuery({ siteId: SITE, locale: 'fr_fr' }));
  });

  describe('pageUrl', () => {
    const PAGE = 'https://www.example.com/products/sofa?ref=x';

    it('accepts an absolute http(s) URL with mode cards and a siteId, unchanged', () => {
      expect(readIndexQuery({ mode: 'cards', siteId: SITE, pageUrl: PAGE }))
        .to.deep.equal({ mode: 'cards', siteId: SITE, pageUrl: PAGE });
      expect(readIndexQuery({ pageUrl: 'HTTP://example.com', siteId: SITE, mode: 'cards' }).pageUrl)
        .to.equal('HTTP://example.com');
    });

    it('accepts a URL of exactly the maximum length and rejects one character more', () => {
      const prefix = 'https://example.com/';
      const longest = `${prefix}${'a'.repeat(PAGE_URL_MAX_LENGTH - prefix.length)}`;
      expect(readIndexQuery({ mode: 'cards', siteId: SITE, pageUrl: longest }).pageUrl)
        .to.equal(longest);
      invalid(() => readIndexQuery({ mode: 'cards', siteId: SITE, pageUrl: `${longest}a` }));
    });

    it('accepts only URLs the page filter can key: a space, a non-breaking space, an IDN host', () => {
      ['https://example.com/my page', 'https://example.com/my\u00a0page', 'https://bücher.example/x',
        'HTTP://Example.com:80/a/../b#top', PAGE].forEach((pageUrl) => {
        expect(readIndexQuery({ mode: 'cards', siteId: SITE, pageUrl }).pageUrl).to.equal(pageUrl);
        expect(pageKey(pageUrl, null), pageUrl).to.be.a('string').and.not.equal('');
      });
    });

    it('rejects a URL that carries a user name or a password', () => {
      ['https://user:secret@example.com/x', 'https://user@example.com/x', 'https://:secret@example.com/']
        .forEach((pageUrl) => invalid(() => readIndexQuery({ mode: 'cards', siteId: SITE, pageUrl })));
    });

    it('requires mode cards and a siteId: a page belongs to one site and only cards carry a list', () => {
      [{ pageUrl: PAGE }, { pageUrl: PAGE, siteId: SITE }, { pageUrl: PAGE, mode: 'cards' },
        { pageUrl: PAGE, mode: 'records', siteId: SITE }].forEach((query) => {
        invalid(() => readIndexQuery(query));
      });
    });

    it('rejects a path, another scheme, a blank, repeated, non-string or control-character value', () => {
      ['/products/sofa', 'products/sofa', 'www.example.com/x', 'ftp://example.com/x',
        'mailto:a@example.com', 'https://', '', ' ', ` ${PAGE}`, 'https://example.com/a\nb',
        'https://example.com/a\u0000b', 'https://example.com/\u007f', null, 7, [PAGE], [PAGE, PAGE],
      ].forEach((pageUrl) => invalid(() => readIndexQuery({ mode: 'cards', siteId: SITE, pageUrl })));
    });

    it('names pageUrl as the offending parameter when its dependencies are missing', () => {
      let error;
      try {
        readIndexQuery({ pageUrl: PAGE, mode: 'cards' });
      } catch (e) {
        error = e;
      }
      expect(error.parameter).to.equal('pageUrl');
      expect(error.message).to.equal('Invalid opportunity index parameter: pageUrl');
    });
  });

  it('rejects a non-object query, a repeated, blank, non-string or non-UUID siteId', () => {
    [[], 'siteId', 3, { siteId: [SITE, SITE] }, { siteId: [SITE] }, { siteId: '' },
      { siteId: '  ' }, { siteId: null }, { siteId: 7 }, { siteId: 'all' },
      { siteId: 'not-a-uuid' }].forEach((query) => {
      invalid(() => readIndexQuery(query));
    });
  });

  it('throws the view reader\'s error shape, naming the index and the offending parameter', () => {
    let error;
    try {
      readIndexQuery({ locale: 'fr_fr' });
    } catch (e) {
      error = e;
    }
    expect(error.status).to.equal(400);
    expect(error.parameter).to.equal('locale');
    expect(error.message).to.equal('Invalid opportunity index parameter: locale');
    try {
      readViewQuery({ nope: 'x' });
    } catch (e) {
      expect(e.message).to.equal('Invalid opportunity view parameter: nope');
    }
  });
});
