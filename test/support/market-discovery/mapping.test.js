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
  normalizeMarketDiscoveryData,
  validateMarketDiscoveryShape,
} from '../../../src/support/market-discovery/mapping.js';
import { buildBrand24Path, getBrand24Endpoint } from '../../../src/support/market-discovery/endpoints.js';

/**
 * The mapping table is the contract boundary: it is what turns Brand24's wire shape into the
 * published Market Discovery shape. Tested directly against raw vendor payloads rather than
 * through the controller, so a vendor field rename fails here first and without a running server.
 */
describe('Market Discovery mapping', () => {
  describe('mentions', () => {
    const rawMention = (over = {}) => ({
      date: '2026-01-14',
      time: '09:12:44',
      title: 'A title',
      content: 'Some content',
      source: 'https://example.com/a',
      host: 'example.com',
      category: 'news',
      tags: ['review'],
      sentiment: 1,
      ...over,
    });

    it('maps the vendor shape to the published camelCase shape', () => {
      const result = normalizeMarketDiscoveryData('mentions', {
        results: [rawMention()],
        has_more_mentions: true,
        cursor: 'abc',
      });

      expect(result).to.deep.equal({
        mentions: [{
          date: '2026-01-14',
          time: '09:12:44',
          title: 'A title',
          content: 'Some content',
          url: 'https://example.com/a',
          host: 'example.com',
          category: 'news',
          tags: ['review'],
          sentiment: 'positive',
        }],
        hasMore: true,
        cursor: 'abc',
      });
    });

    it('maps every sentiment code, including negative', () => {
      const byCode = (code) => normalizeMarketDiscoveryData('mentions', {
        results: [rawMention({ sentiment: code })],
      }).mentions[0].sentiment;

      expect(byCode(1)).to.equal('positive');
      expect(byCode(0)).to.equal('neutral');
      expect(byCode(-1)).to.equal('negative');
    });

    it('defaults an absent or unrecognised sentiment code to neutral', () => {
      const byCode = (over) => normalizeMarketDiscoveryData('mentions', {
        results: [rawMention(over)],
      }).mentions[0].sentiment;

      expect(byCode({ sentiment: undefined })).to.equal('neutral');
      expect(byCode({ sentiment: 2 })).to.equal('neutral');
    });

    it('strips vendor markup from title and content, not just from event descriptions', () => {
      const [mention] = normalizeMarketDiscoveryData('mentions', {
        results: [rawMention({
          title: 'The <b>new</b> lineup',
          content: 'It is <b>comfortable</b> and <i>modular</i>.',
        })],
      }).mentions;

      expect(mention.title).to.equal('The new lineup');
      expect(mention.content).to.equal('It is comfortable and modular.');
    });

    it('keeps every mention and its data, nulling only a link or host that is not usable', () => {
      const result = normalizeMarketDiscoveryData('mentions', {
        results: [
          rawMention(),
          // X/Twitter returns an internal id where a URL belongs, and an empty title.
          rawMention({
            source: 'Tweet-ID: 123', host: 'twitter.com', title: '', content: '',
          }),
          rawMention({ host: 'not a host' }),
          // A row that isn't an object has nothing to map.
          null,
        ],
      });

      expect(result.mentions).to.have.lengthOf(3);
      expect(result.mentions[1]).to.deep.equal({
        date: '2026-01-14',
        time: '09:12:44',
        title: null,
        content: null,
        url: 'https://x.com/i/web/status/123',
        host: 'twitter.com',
        category: 'news',
        tags: ['review'],
        sentiment: 'positive',
      });
      expect(result.mentions[2]).to.deep.include({ url: 'https://example.com/a', host: null });
    });

    it('defaults tags to an empty array', () => {
      const [mention] = normalizeMarketDiscoveryData('mentions', {
        results: [rawMention({ tags: undefined })],
      }).mentions;
      expect(mention.tags).to.deep.equal([]);
    });

    it('emits every published field even when the vendor omits it, so the shape is stable', () => {
      const [mention] = normalizeMarketDiscoveryData('mentions', {
        results: [{}],
      }).mentions;

      expect(Object.keys(mention).sort()).to.deep.equal([
        'category', 'content', 'date', 'host', 'sentiment', 'tags', 'time', 'title', 'url',
      ]);
      expect(mention.date).to.equal(null);
      expect(mention.time).to.equal(null);
      expect(mention.url).to.equal(null);
      expect(mention.host).to.equal(null);
      expect(mention.category).to.equal(null);
    });

    it('never reports hasMore without a cursor, which would loop a paginator on page one', () => {
      const result = normalizeMarketDiscoveryData('mentions', {
        results: [],
        has_more_mentions: true,
        cursor: '',
      });
      expect(result).to.deep.equal({ mentions: [], hasMore: false, cursor: '' });
    });

    it('maps an absent or non-array results payload to an empty page', () => {
      expect(normalizeMarketDiscoveryData('mentions', undefined))
        .to.deep.equal({ mentions: [], hasMore: false, cursor: '' });
      // A scalar `data`, which the vendor can send in place of an object.
      expect(normalizeMarketDiscoveryData('mentions', 'no data yet'))
        .to.deep.equal({ mentions: [], hasMore: false, cursor: '' });
    });
  });

  describe('event-sources', () => {
    it('keeps missing and unknown sentiment unavailable without changing known codes', () => {
      const { sources } = normalizeMarketDiscoveryData('event-sources', {
        results: [0, 1, 2, null, undefined, 99].map((sentiment) => ({ sentiment })),
      });

      expect(sources.map((source) => source.sentiment))
        .to.deep.equal(['neutral', 'positive', 'negative', null, null, null]);
    });

    it('resolves a text Twitter post id to the same link as a period source without rounding it', () => {
      const postId = '1980246417592475904';
      const source = `Tweet-ID: ${postId}`;
      const [periodMention] = normalizeMarketDiscoveryData('mentions', {
        results: [{
          source, host: 'twitter.com', title: '', category: 'x',
        }],
      }).mentions;
      const [eventSource] = normalizeMarketDiscoveryData('event-sources', {
        results: [{
          url: source, host: 'twitter.com', title: '', category: 1,
        }],
      }).sources;

      expect(eventSource.url).to.equal(`https://x.com/i/web/status/${postId}`);
      expect(eventSource.url).to.equal(periodMention.url);
      expect(eventSource.category).to.equal(periodMention.category);
    });

    it('maps all twelve numeric category ids to the existing category tokens', () => {
      const categories = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
      const { sources } = normalizeMarketDiscoveryData('event-sources', {
        results: categories.map((category) => ({ category })),
      });

      expect(sources.map((source) => source.category)).to.deep.equal([
        'x', 'instagram', 'blogs', 'videos', 'facebook', 'other_socials',
        'news', 'web', 'podcasts', 'newsletter', 'tiktok', 'linkedin',
      ]);
    });

    it('preserves string categories and keeps unknown ids or malformed values unavailable', () => {
      const categories = ['news', 99, null, undefined, {}];
      const { sources } = normalizeMarketDiscoveryData('event-sources', {
        results: categories.map((category) => ({ category })),
      });

      expect(sources.map((source) => source.category)).to.deep.equal(['news', null, null, null, null]);
    });
  });

  describe('daily-metrics', () => {
    it('maps each day to the published shape', () => {
      const result = normalizeMarketDiscoveryData('daily-metrics', {
        days: [{
          date: '2026-01-13',
          mentions_count: 42,
          reach_total: 128400,
          positive_mentions: 25,
          neutral_mentions: 14,
          negative_mentions: 3,
          likes_count: 310,
          comments_count: 48,
          shares_count: 17,
        }],
      });

      expect(result).to.deep.equal([{
        date: '2026-01-13',
        mentionsCount: 42,
        reachTotal: 128400,
        sentiment: { positive: 25, neutral: 14, negative: 3 },
        engagement: { likes: 310, comments: 48, shares: 17 },
      }]);
    });

    it('maps an absent payload to an empty series', () => {
      expect(normalizeMarketDiscoveryData('daily-metrics', undefined)).to.deep.equal([]);
      expect(normalizeMarketDiscoveryData('daily-metrics', {})).to.deep.equal([]);
    });

    it('emits every published field for a sparse day', () => {
      const [day] = normalizeMarketDiscoveryData('daily-metrics', { days: [{}] });
      expect(day).to.deep.equal({
        date: null,
        mentionsCount: null,
        reachTotal: null,
        sentiment: { positive: null, neutral: null, negative: null },
        engagement: { likes: null, comments: null, shares: null },
      });
    });
  });

  describe('project-events', () => {
    it('maps anomalies and strips vendor markup from the description', () => {
      const result = normalizeMarketDiscoveryData('project-events', {
        anomalies: [{
          anomaly_date: '2026-01-14',
          description: 'Volume rose after <b>major</b> coverage.',
          peak_mentions: 57,
          peak_reach: 201750,
          is_hashtag_anomaly: false,
          is_user_discussion_anomaly: false,
          is_emotional_anomaly: false,
          is_news_anomaly: true,
          is_social_media_anomaly: false,
          is_non_social_media_anomaly: true,
        }],
        total: 1,
      });

      expect(result).to.deep.equal({
        events: [{
          date: '2026-01-14',
          description: 'Volume rose after major coverage.',
          peakMentions: 57,
          peakReach: 201750,
          isHashtagAnomaly: false,
          isUserDiscussionAnomaly: false,
          isEmotionalAnomaly: false,
          isNewsAnomaly: true,
          isSocialMediaAnomaly: false,
          isNonSocialMediaAnomaly: true,
        }],
        total: 1,
      });
    });

    it('does not throw on an anomaly row with no description, and still emits every field', () => {
      const result = normalizeMarketDiscoveryData('project-events', {
        anomalies: [{ anomaly_date: '2026-01-14' }],
      });
      expect(result.events[0]).to.deep.equal({
        date: '2026-01-14',
        description: null,
        peakMentions: null,
        peakReach: null,
        isHashtagAnomaly: false,
        isUserDiscussionAnomaly: false,
        isEmotionalAnomaly: false,
        isNewsAnomaly: false,
        isSocialMediaAnomaly: false,
        isNonSocialMediaAnomaly: false,
      });
      // No `total` in the payload, but one real anomaly: falls back to the mapped count, not a
      // bare 0, so the envelope never claims zero events alongside a non-empty `events` array.
      expect(result.total).to.equal(1);
    });

    it('maps an absent payload to an empty set', () => {
      expect(normalizeMarketDiscoveryData('project-events', undefined))
        .to.deep.equal({ events: [], total: 0 });
    });
  });

  describe('event-sentiment', () => {
    it('maps each event, stripping its description the same way project-events does', () => {
      const result = normalizeMarketDiscoveryData('event-sentiment', {
        project_id: 7,
        event_date: '2024-01-15',
        events: [{
          description: 'Fuel prices rise after the new <b>excise tax</b>',
          mentions_analyzed: 180,
          sentiment: { positive: 4.4, neutral: 41.7, negative: 53.9 },
        }],
      });
      expect(result).to.deep.equal({
        eventDate: '2024-01-15',
        events: [{
          description: 'Fuel prices rise after the new excise tax',
          mentionsAnalyzed: 180,
          sentiment: { positive: 4.4, neutral: 41.7, negative: 53.9 },
        }],
      });
      // The description is the only key matching a row to its event from project-events.
      expect(result.events[0].description).to.equal(
        normalizeMarketDiscoveryData('project-events', {
          anomalies: [{ description: 'Fuel prices rise after the new <b>excise tax</b>' }],
        }).events[0].description,
      );
    });

    it('keeps null percentages and missing fields as null, and skips non-object rows', () => {
      const noSentiment = { positive: null, neutral: null, negative: null };
      expect(normalizeMarketDiscoveryData('event-sentiment', {
        events: [
          { description: null, mentions_analyzed: 0, sentiment: noSentiment },
          {},
          null,
          'oops',
        ],
      })).to.deep.equal({
        eventDate: null,
        events: [
          { description: null, mentionsAnalyzed: 0, sentiment: noSentiment },
          { description: null, mentionsAnalyzed: null, sentiment: noSentiment },
        ],
      });
    });

    it('maps an absent payload to an empty day, and rejects a non-array events', () => {
      expect(normalizeMarketDiscoveryData('event-sentiment', undefined))
        .to.deep.equal({ eventDate: null, events: [] });
      expect(validateMarketDiscoveryShape('event-sentiment', { events: [] })).to.equal(null);
      expect(validateMarketDiscoveryShape('event-sentiment', { events: 'oops' }))
        .to.equal('event-sentiment payload has a non-array "events"');
    });
  });

  describe('top-domains', () => {
    it('maps the ranking and the distinct-domain total, dropping vendor-only fields', () => {
      expect(normalizeMarketDiscoveryData('top-domains', {
        project_id: 7,
        domains: [{
          domain: 'reddit.com', mentions_count: 18, reach: 270000, visits: 4600000000, influence_score: 10,
        }],
        total_domains: 42,
      })).to.deep.equal({ domains: [{ domain: 'reddit.com', sourcesCount: 18 }], totalDomains: 42 });
    });

    it('never reports fewer domains than it returns, and maps an absent payload to none', () => {
      expect(normalizeMarketDiscoveryData('top-domains', { domains: [{}] }))
        .to.deep.equal({ domains: [{ domain: null, sourcesCount: null }], totalDomains: 1 });
      expect(normalizeMarketDiscoveryData('top-domains', undefined))
        .to.deep.equal({ domains: [], totalDomains: 0 });
    });
  });

  describe('topics', () => {
    const noSentiment = { positive: null, neutral: null, negative: null };

    it('maps each topic, stripping markup from its AI-generated text', () => {
      expect(normalizeMarketDiscoveryData('topics', {
        project_id: 7,
        status: 'ok',
        event_date: '2024-01-15',
        topics: [{
          topic_id: 1,
          topic_name: 'Product <b>Launch</b>',
          description: 'Discussions about <b>new</b> releases',
          emoticon: '🚀',
          mentions: 542,
          reach: 1250000.5,
          sentiment: { positive: 45.2, negative: 12.8, neutral: 42 },
          share_of_voice: 35.67,
        }],
      })).to.deep.equal({
        analysisStatus: 'ok',
        eventDate: '2024-01-15',
        topics: [{
          id: 1,
          name: 'Product Launch',
          description: 'Discussions about new releases',
          emoticon: '🚀',
          mentions: 542,
          reach: 1250000.5,
          sentiment: { positive: 45.2, neutral: 42, negative: 12.8 },
          shareOfVoice: 35.67,
        }],
      });
    });

    it('maps missing fields to null and skips non-object rows', () => {
      expect(normalizeMarketDiscoveryData('topics', { topics: [{}, null, 'oops'] })).to.deep.equal({
        analysisStatus: null,
        eventDate: null,
        topics: [{
          id: null,
          name: null,
          description: null,
          emoticon: null,
          mentions: null,
          reach: null,
          sentiment: noSentiment,
          shareOfVoice: null,
        }],
      });
    });

    it('keeps an unavailable analysis distinguishable from an empty one', () => {
      expect(normalizeMarketDiscoveryData('topics', { project_id: 7, status: 'unavailable', topics: [] }))
        .to.deep.equal({ analysisStatus: 'unavailable', eventDate: null, topics: [] });
      expect(normalizeMarketDiscoveryData('topics', undefined))
        .to.deep.equal({ analysisStatus: null, eventDate: null, topics: [] });
    });

    it('rejects a non-array topics', () => {
      expect(validateMarketDiscoveryShape('topics', { topics: [] })).to.equal(null);
      expect(validateMarketDiscoveryShape('topics', { topics: {} }))
        .to.equal('topics payload has a non-array "topics"');
    });
  });

  describe('domain-metrics', () => {
    it('sums the days into sentiment counts, a missing count or day as none', () => {
      expect(normalizeMarketDiscoveryData('domain-metrics', {
        days: [
          { positive_mentions: 2, neutral_mentions: 5, negative_mentions: 1 },
          { positive_mentions: 1 },
          null,
        ],
      })).to.deep.equal({ sentiment: { positive: 3, neutral: 5, negative: 1 } });
      expect(normalizeMarketDiscoveryData('domain-metrics', undefined))
        .to.deep.equal({ sentiment: { positive: 0, neutral: 0, negative: 0 } });
      expect(validateMarketDiscoveryShape('domain-metrics', { days: 'nope' }))
        .to.equal('domain-metrics payload has a non-array "days"');
    });
  });

  describe('ai-summary and ai-insights', () => {
    it('maps the summary, and an empty summary to null', () => {
      expect(normalizeMarketDiscoveryData('ai-summary', { summary: 'All good.' }))
        .to.deep.equal({ summary: 'All good.' });
      expect(normalizeMarketDiscoveryData('ai-summary', { summary: '' }))
        .to.deep.equal({ summary: null });
      expect(normalizeMarketDiscoveryData('ai-summary', undefined))
        .to.deep.equal({ summary: null });
    });

    it('always returns every insights field, so the shape never varies', () => {
      expect(normalizeMarketDiscoveryData('ai-insights', {
        headline: 'H', trends: 'T', insights: 'I', recommendations: 'R',
      })).to.deep.equal({
        headline: 'H', trends: 'T', insights: 'I', recommendations: 'R',
      });

      // Empty strings are the vendor's "nothing generated", and the schema says null.
      expect(normalizeMarketDiscoveryData('ai-insights', { headline: '', trends: 'T' }))
        .to.deep.equal({
          headline: null, trends: 'T', insights: null, recommendations: null,
        });

      expect(normalizeMarketDiscoveryData('ai-insights', undefined)).to.deep.equal({
        headline: null, trends: null, insights: null, recommendations: null,
      });
    });
  });

  it('passes an unmapped endpoint key through unchanged', () => {
    const raw = { some_vendor_field: 1 };
    expect(normalizeMarketDiscoveryData('not-a-registered-endpoint', raw)).to.equal(raw);
  });

  describe('validateMarketDiscoveryShape', () => {
    it('accepts an absent collection, which is a legitimately empty window', () => {
      expect(validateMarketDiscoveryShape('mentions', {})).to.equal(null);
      expect(validateMarketDiscoveryShape('project-events', {})).to.equal(null);
      expect(validateMarketDiscoveryShape('daily-metrics', { days: null })).to.equal(null);
    });

    it('accepts a scalar payload, the vendor\'s "nothing here" form', () => {
      expect(validateMarketDiscoveryShape('mentions', 'no data yet')).to.equal(null);
      expect(validateMarketDiscoveryShape('mentions', undefined)).to.equal(null);
      expect(validateMarketDiscoveryShape('mentions', null)).to.equal(null);
    });

    it('accepts a well-formed collection', () => {
      expect(validateMarketDiscoveryShape('mentions', { results: [] })).to.equal(null);
      expect(validateMarketDiscoveryShape('project-events', { anomalies: [{}] })).to.equal(null);
    });

    it('rejects a collection of the wrong type, which the mapping cannot walk', () => {
      // Previously this threw mid-map and surfaced as a generic 500 rather than the documented 502.
      expect(validateMarketDiscoveryShape('project-events', { anomalies: 'oops' }))
        .to.match(/non-array "anomalies"/);
      expect(validateMarketDiscoveryShape('daily-metrics', { days: 42 }))
        .to.match(/non-array "days"/);
      expect(validateMarketDiscoveryShape('mentions', { results: { 0: 'x' } }))
        .to.match(/non-array "results"/);
    });

    it('has nothing to check on the endpoints that return no collection', () => {
      expect(validateMarketDiscoveryShape('ai-summary', { summary: 'x' })).to.equal(null);
      expect(validateMarketDiscoveryShape('ai-insights', 'anything')).to.equal(null);
    });
  });

  describe('buildBrand24Path', () => {
    const def = getBrand24Endpoint('mentions');

    it('interpolates the project id', () => {
      expect(buildBrand24Path(def, { project_id: '1234567' }))
        .to.equal('/api-data/v1/project/1234567/mentions');
    });

    it('throws rather than addressing /project//mentions when the project id is missing', () => {
      // Silently building a path with an empty segment would spend an upstream call that could
      // only ever fail, and would look like a vendor problem in the logs.
      for (const pathValues of [{}, { project_id: '' }, { project_id: null }, undefined]) {
        expect(() => buildBrand24Path(def, pathValues)).to.throw('requires a project_id');
      }
    });
  });
});
