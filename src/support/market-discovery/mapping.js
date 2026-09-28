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

import { filterUsableMentions } from './mentions-filter.js';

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
 * Maps a raw Brand24 mention to the Market Discovery `Mention` shape.
 *
 * Callers must run `filterUsableMentions` first — `url`/`host` below are read with no
 * null-guard, which is only safe because that filter has already dropped every mention whose
 * `source`/`host` wouldn't survive it. `normalizeMarketDiscoveryData` is the one caller and does
 * this; if the two ever run independently, this contract breaks silently.
 */
function normalizeMention(raw) {
  return {
    date: raw.date ?? null,
    time: raw.time ?? null,
    title: stripHtmlTags(raw.title),
    content: stripHtmlTags(raw.content),
    // Always linkable: `filterUsableMentions` has already dropped any mention whose `source`
    // isn't a resolvable http(s) URL (e.g. X/Twitter's own "Tweet-ID: <id>" value).
    url: raw.source,
    host: raw.host,
    category: raw.category ?? null,
    tags: raw.tags ?? [],
    sentiment: SENTIMENT_BY_CODE[raw.sentiment ?? 0] ?? 'neutral',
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
 * The collection field each endpoint's payload carries, and whose type the mapping depends on.
 * Absent is fine — the vendor omits it for a window with nothing in it — but present-and-wrong
 * means the payload cannot be mapped at all.
 */
const COLLECTION_FIELD_BY_ENDPOINT = {
  mentions: 'results',
  'daily-metrics': 'days',
  'project-events': 'anomalies',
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
 *
 * Mentions are filtered before they are mapped — `filterUsableMentions` reads Brand24's own
 * `source`/`host` fields, and owning both steps here means every consumer of the response agrees
 * on which mentions exist.
 */
export function normalizeMarketDiscoveryData(endpointKey, data) {
  switch (endpointKey) {
    case 'mentions':
      return {
        mentions: filterUsableMentions(data?.results).map(normalizeMention),
        // Guarded together: `has_more_mentions` without a `cursor` would make a paginator
        // re-request the first page forever.
        hasMore: Boolean(data?.has_more_mentions && data?.cursor),
        cursor: data?.cursor ?? '',
      };
    case 'daily-metrics':
      return (data?.days ?? []).map(normalizeDailyMetricDay);
    case 'project-events': {
      const events = (data?.anomalies ?? []).map(normalizeEvent);
      // Falls back to the mapped count, not a bare 0: the vendor omits `total` on some payload
      // shapes, and hardcoding 0 there would make the envelope internally inconsistent whenever
      // `anomalies` is non-empty (a `total` of 0 alongside real events).
      return { events, total: data?.total ?? events.length };
    }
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
