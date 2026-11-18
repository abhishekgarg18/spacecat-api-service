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

/**
 * Maps raw Brand24 wire shapes (snake_case, numeric sentiment codes, HTML-tagged text) to the
 * source-agnostic, camelCase "Market Discovery" shapes `controllers/market-discovery.js` returns.
 * Clients only ever see these shapes — they have no reason to know it's Brand24 on the other
 * end, and shouldn't need to change if the vendor ever does.
 */

import { usableMentionHost, usableMentionUrl } from './mention-links.js';

const SENTIMENT_BY_CODE = {
  1: 'positive',
  0: 'neutral',
  '-1': 'negative',
};

/**
 * The vendor wraps salient phrases in `<b>...</b>`. Stripped from every text field on the surface,
 * not just some: mention text originates from arbitrary crawled pages and social posts, so it must
 * never reach a consumer as markup, and a per-field rule would force every consumer to know which
 * fields carry third-party HTML. Tolerates a missing value so one malformed vendor row cannot throw
 * and turn the whole response into a 500.
 */
function stripHtmlTags(value) {
  return typeof value === 'string' ? value.replace(/<[^>]*>/g, '') : value ?? null;
}

/**
 * Maps a raw Brand24 mention to the Market Discovery `Mention` shape. Every mention is kept, with
 * all of its data, so counts match the vendor's; `url`/`host` are null when the vendor's value
 * isn't usable (see `mention-links.js`, which also turns an X post id into its link).
 */
function normalizeMention(raw) {
  return {
    date: raw.date ?? null,
    time: raw.time ?? null,
    // The vendor sends "" for a post without a title (every X post); published as null, like any
    // other value it did not provide.
    title: stripHtmlTags(raw.title) || null,
    content: stripHtmlTags(raw.content) || null,
    url: usableMentionUrl(raw),
    host: usableMentionHost(raw),
    category: raw.category ?? null,
    tags: raw.tags ?? [],
    sentiment: SENTIMENT_BY_CODE[raw.sentiment ?? 0] ?? 'neutral',
  };
}

// `mentions/fetch` codes differ from `mentions`: 2 is negative (there is no -1).
const EVENT_SOURCE_SENTIMENT_BY_CODE = {
  0: 'neutral',
  1: 'positive',
  2: 'negative',
};

const EVENT_SOURCE_CATEGORY_BY_CODE = {
  1: 'x',
  2: 'instagram',
  3: 'blogs',
  4: 'videos',
  5: 'facebook',
  6: 'other_socials',
  7: 'news',
  8: 'web',
  9: 'podcasts',
  10: 'newsletter',
  11: 'tiktok',
  12: 'linkedin',
};

function normalizeEventSource(raw) {
  const category = typeof raw.category === 'number'
    ? EVENT_SOURCE_CATEGORY_BY_CODE[raw.category] ?? null
    : raw.category;
  const timestamp = typeof raw.created_date === 'string' ? Date.parse(raw.created_date) : NaN;
  const created = Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
  return {
    ...normalizeMention({
      ...raw,
      source: raw.url ?? raw.source,
      date: raw.date ?? created?.slice(0, 10),
      time: raw.time ?? created?.slice(11, 19),
      category: typeof category === 'string' ? category : null,
    }),
    sentiment: EVENT_SOURCE_SENTIMENT_BY_CODE[raw.sentiment] ?? null,
  };
}

/** Maps a raw Brand24 daily-metrics day to the Market Discovery `DailyMetricDay` shape. */
function normalizeDailyMetricDay(raw) {
  return {
    date: raw.date ?? null,
    mentionsCount: raw.mentions_count ?? null,
    reachTotal: raw.reach_total ?? null,
    sentiment: {
      positive: raw.positive_mentions ?? null,
      neutral: raw.neutral_mentions ?? null,
      negative: raw.negative_mentions ?? null,
    },
    engagement: {
      likes: raw.likes_count ?? null,
      comments: raw.comments_count ?? null,
      shares: raw.shares_count ?? null,
    },
  };
}

/** Maps a raw Brand24 domains row to the Market Discovery `TopDomain` shape. */
function normalizeTopDomain(raw) {
  return {
    domain: raw.domain ?? null,
    sourcesCount: raw.mentions_count ?? null,
  };
}

/**
 * Maps a raw Brand24 topic to the Market Discovery `Topic` shape. Name and description are
 * AI-generated from crawled mentions, so they get the same markup stripping as every other text
 * field on the surface. `sentiment` and `shareOfVoice` are percentages (0-100).
 */
function normalizeTopic(raw) {
  return {
    id: raw.topic_id ?? null,
    name: stripHtmlTags(raw.topic_name),
    description: stripHtmlTags(raw.description),
    emoticon: raw.emoticon ?? null,
    mentions: raw.mentions ?? null,
    reach: raw.reach ?? null,
    sentiment: {
      positive: raw.sentiment?.positive ?? null,
      neutral: raw.sentiment?.neutral ?? null,
      negative: raw.sentiment?.negative ?? null,
    },
    shareOfVoice: raw.share_of_voice ?? null,
  };
}

/** Sums one domain's daily metrics into its sentiment counts. */
function normalizeDomainMetrics(days) {
  const sentiment = { positive: 0, neutral: 0, negative: 0 };
  for (const day of days) {
    sentiment.positive += day?.positive_mentions ?? 0;
    sentiment.neutral += day?.neutral_mentions ?? 0;
    sentiment.negative += day?.negative_mentions ?? 0;
  }
  return { sentiment };
}

/** Maps a raw Brand24 project-events (anomaly) row to the Market Discovery `Event` shape. */
function normalizeEvent(raw) {
  return {
    date: raw.anomaly_date ?? null,
    description: stripHtmlTags(raw.description),
    peakMentions: raw.peak_mentions ?? null,
    peakReach: raw.peak_reach ?? null,
    isHashtagAnomaly: Boolean(raw.is_hashtag_anomaly),
    isUserDiscussionAnomaly: Boolean(raw.is_user_discussion_anomaly),
    isEmotionalAnomaly: Boolean(raw.is_emotional_anomaly),
    isNewsAnomaly: Boolean(raw.is_news_anomaly),
    isSocialMediaAnomaly: Boolean(raw.is_social_media_anomaly),
    isNonSocialMediaAnomaly: Boolean(raw.is_non_social_media_anomaly),
  };
}

/**
 * Maps a raw Brand24 event-sentiment row to the Market Discovery `EventSentiment` shape. The
 * description is stripped exactly like `normalizeEvent`'s, because it is the key a consumer uses
 * to match this row to its event from `project-events` (the vendor documents no other id).
 * Percentages stay null when the vendor analyzed no mention of the event, rather than reading as
 * a 0% breakdown.
 */
function normalizeEventSentiment(raw) {
  return {
    description: stripHtmlTags(raw.description),
    mentionsAnalyzed: raw.mentions_analyzed ?? null,
    sentiment: {
      positive: raw.sentiment?.positive ?? null,
      neutral: raw.sentiment?.neutral ?? null,
      negative: raw.sentiment?.negative ?? null,
    },
  };
}

/**
 * The collection field each endpoint's payload carries, and whose type the mapping depends on.
 * Absent is fine — the vendor omits it for a window with nothing in it — but present-and-wrong
 * means the payload cannot be mapped at all.
 */
const COLLECTION_FIELD_BY_ENDPOINT = {
  mentions: 'results',
  'event-sources': 'results',
  topics: 'topics',
  'daily-metrics': 'days',
  'domain-metrics': 'days',
  'project-events': 'anomalies',
  'event-sentiment': 'events',
  'top-domains': 'domains',
};

/**
 * Checks that a `status: "success"` payload is shaped the way its endpoint's mapping requires, so
 * an unusable provider response surfaces as the 502 the contract documents rather than throwing
 * mid-map and degrading into a generic 500.
 *
 * Deliberately shallow. An individual row with missing or oddly-typed fields is tolerated and
 * mapped to nulls, because one malformed row should not deny a whole page; it is the container
 * being the wrong type that makes the payload unmappable.
 *
 * @param {string} endpointKey
 * @param {unknown} data - The unwrapped `data` from a success envelope.
 * @returns {string|null} An error string, or null when the payload can be mapped.
 */
export function validateMarketDiscoveryShape(endpointKey, data) {
  const field = COLLECTION_FIELD_BY_ENDPOINT[endpointKey];
  if (!field) {
    return null;
  }
  // A scalar `data` is the vendor's "nothing here" form and maps to an empty page; an absent
  // collection is a legitimately empty window.
  const collection = data === null || typeof data !== 'object' ? undefined : data[field];
  if (collection !== undefined && collection !== null && !Array.isArray(collection)) {
    return `${endpointKey} payload has a non-array "${field}"`;
  }
  return null;
}

/**
 * Maps a raw Brand24 response body to the Market Discovery shape for the given `endpointKey`.
 * Every key in the registry has a mapping; an unrecognised one passes through unchanged rather
 * than throwing, so a newly registered endpoint is visible before its mapping is written.
 */
export function normalizeMarketDiscoveryData(endpointKey, data) {
  switch (endpointKey) {
    case 'mentions':
      return {
        // A row that isn't an object can't be mapped at all; skipped rather than failing the page.
        mentions: (Array.isArray(data?.results) ? data.results : [])
          .filter((raw) => raw !== null && typeof raw === 'object')
          .map(normalizeMention),
        // Guarded together: `has_more_mentions` without a `cursor` would make a paginator
        // re-request the first page forever.
        hasMore: Boolean(data?.has_more_mentions && data?.cursor),
        cursor: data?.cursor ?? '',
      };
    case 'event-sources':
      return {
        sources: (Array.isArray(data?.results) ? data.results : [])
          .filter((raw) => raw !== null && typeof raw === 'object')
          .map(normalizeEventSource),
        hasMore: Boolean(data?.has_more_mentions),
        cursor: typeof data?.after_id_str === 'string' ? data.after_id_str : '',
      };
    case 'daily-metrics':
      return (data?.days ?? []).map(normalizeDailyMetricDay);
    case 'domain-metrics':
      return normalizeDomainMetrics(data?.days ?? []);
    case 'project-events': {
      const events = (data?.anomalies ?? []).map(normalizeEvent);
      // Falls back to the mapped count, not a bare 0: the vendor omits `total` on some payload
      // shapes, and hardcoding 0 there would make the envelope internally inconsistent whenever
      // `anomalies` is non-empty (a `total` of 0 alongside real events).
      return { events, total: data?.total ?? events.length };
    }
    case 'event-sentiment':
      return {
        eventDate: data?.event_date ?? null,
        // A row that isn't an object can't be mapped at all; skipped rather than failing the day.
        events: (Array.isArray(data?.events) ? data.events : [])
          .filter((raw) => raw !== null && typeof raw === 'object')
          .map(normalizeEventSentiment),
      };
    case 'top-domains': {
      const domains = (data?.domains ?? []).map(normalizeTopDomain);
      // Never fewer distinct domains than were returned, should the vendor omit the total.
      return { domains, totalDomains: data?.total_domains ?? domains.length };
    }
    case 'topics':
      return {
        // `ok` or `unavailable` (the vendor's analysis is not ready or not enabled for the
        // project); null when the vendor did not say. `topics` is empty when unavailable.
        analysisStatus: data?.status ?? null,
        eventDate: data?.event_date ?? null,
        // A row that isn't an object can't be mapped at all; skipped rather than failing the page.
        topics: (Array.isArray(data?.topics) ? data.topics : [])
          .filter((raw) => raw !== null && typeof raw === 'object')
          .map(normalizeTopic),
      };
    // `|| null` throughout, not `??`: the schema says these are null when the provider produced
    // nothing, and the vendor represents "nothing" as an empty string.
    case 'ai-summary':
      return { summary: data?.summary || null };
    case 'ai-insights':
      return {
        headline: data?.headline || null,
        trends: data?.trends || null,
        insights: data?.insights || null,
        recommendations: data?.recommendations || null,
      };
    default:
      return data;
  }
}
