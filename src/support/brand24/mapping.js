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

/** Vendor wraps salient phrases in `<b>...</b>`; strip before display. */
function stripHtmlTags(value) {
  return value.replace(/<[^>]*>/g, '');
}

/** Maps a raw Brand24 mention to the Market Discovery `Mention` shape. */
function normalizeMention(raw) {
  return {
    date: raw.date,
    time: raw.time,
    title: raw.title,
    content: raw.content,
    // Always linkable: `filterUsableMentions` has already dropped any mention whose `source`
    // isn't an http(s) URL (e.g. X/Twitter's own "Tweet-ID: <id>" value).
    url: raw.source,
    host: raw.host,
    category: raw.category,
    tags: raw.tags ?? [],
    sentiment: SENTIMENT_BY_CODE[raw.sentiment ?? 0] ?? 'neutral',
  };
}

/** Maps a raw Brand24 daily-metrics day to the Market Discovery `DailyMetricDay` shape. */
function normalizeDailyMetricDay(raw) {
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
function normalizeEvent(raw) {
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
