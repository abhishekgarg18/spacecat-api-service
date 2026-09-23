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
 * project-elmo-ui's SPA only ever sees these shapes — it has no reason to know it's Brand24 on
 * the other end, and shouldn't need to change if the vendor ever does.
 */

const SENTIMENT_BY_CODE = {
  1: 'positive',
  0: 'neutral',
  '-1': 'negative',
};

const HTTP_URL_RE = /^https?:\/\//i;

/** Vendor wraps salient phrases in `<b>...</b>`; strip before display. */
function stripHtmlTags(value) {
  return value.replace(/<[^>]*>/g, '');
}

/** Maps a raw Brand24 mention to the Market Discovery `Mention` shape. */
export function normalizeMention(raw) {
  return {
    date: raw.date,
    time: raw.time,
    title: raw.title,
    content: raw.content,
    // X/Twitter's own `source` value is "Tweet-ID: <id>", not a URL — only keep linkable values.
    url: raw.source && HTTP_URL_RE.test(raw.source) ? raw.source : null,
    host: raw.host,
    category: raw.category,
    tags: raw.tags ?? [],
    sentiment: SENTIMENT_BY_CODE[raw.sentiment ?? 0] ?? 'neutral',
  };
}

/** Maps a raw Brand24 daily-metrics day to the Market Discovery `DailyMetricDay` shape. */
export function normalizeDailyMetricDay(raw) {
  return {
    date: raw.date,
    mentionsCount: raw.mentions_count,
    reachTotal: raw.reach_total,
    sentiment: {
      positive: raw.positive_mentions,
      neutral: raw.neutral_mentions,
      negative: raw.negative_mentions,
    },
    engagement: {
      likes: raw.likes_count,
      comments: raw.comments_count,
      shares: raw.shares_count,
    },
  };
}

/** Maps a raw Brand24 project-events (anomaly) row to the Market Discovery `Event` shape. */
export function normalizeEvent(raw) {
  return {
    date: raw.anomaly_date,
    description: stripHtmlTags(raw.description),
    peakMentions: raw.peak_mentions,
    peakReach: raw.peak_reach,
    isHashtagAnomaly: raw.is_hashtag_anomaly,
    isUserDiscussionAnomaly: raw.is_user_discussion_anomaly,
    isEmotionalAnomaly: raw.is_emotional_anomaly,
    isNewsAnomaly: raw.is_news_anomaly,
    isSocialMediaAnomaly: raw.is_social_media_anomaly,
    isNonSocialMediaAnomaly: raw.is_non_social_media_anomaly,
  };
}

/**
 * Maps a raw Brand24 response body to the Market Discovery shape for the given `endpointKey`.
 * Endpoint keys with no defined mapping (e.g. `projects-list`/`domains`, used internally by
 * `getProjectIdForDomain` rather than dispatched through here) pass through unchanged.
 */
export function normalizeMarketDiscoveryData(endpointKey, data) {
  switch (endpointKey) {
    case 'mentions':
      return {
        mentions: (data?.results ?? []).map(normalizeMention),
        hasMore: data?.has_more_mentions ?? false,
        cursor: data?.cursor ?? '',
      };
    case 'daily-metrics':
      return (data?.days ?? []).map(normalizeDailyMetricDay);
    case 'project-events':
      return {
        events: (data?.anomalies ?? []).map(normalizeEvent),
        total: data?.total ?? 0,
      };
    case 'ai-summary':
      return { summary: data?.summary || null };
    case 'ai-insights':
      return {
        headline: data?.headline ?? null,
        trends: data?.trends ?? null,
        insights: data?.insights ?? null,
        recommendations: data?.recommendations ?? null,
      };
    default:
      return data;
  }
}
