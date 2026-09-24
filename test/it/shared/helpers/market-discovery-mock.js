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
 * Brand24 vendor mock for the Market Discovery IT suite.
 *
 * A real HTTP server on localhost rather than an in-process stub, so the suite exercises the
 * actual request the service builds — path, query-param translation and the `X-Api-Key` header —
 * the same way the Serenity suite points the Semrush transports at mock containers. Plain HTTP
 * (not HTTPS): nothing here needs TLS, and the service reads the origin from `BRAND24_BASE_URL`.
 *
 * Responses are the raw vendor shapes (snake_case, numeric sentiment codes, `<b>` markup) so the
 * suite asserts the service's own mapping rather than a pre-mapped fixture. Every request is
 * recorded for assertions, and `failWith` lets a test drive the upstream-error paths.
 */

import http from 'node:http';

/** Raw vendor mentions payload. The third entry is deliberately unusable. */
export const MOCK_MENTIONS = {
  results: [
    {
      date: '2026-01-14',
      time: '09:12:44',
      title: 'Hands-on with the new lineup',
      content: 'The new lineup is <b>comfortable</b> and easy to reconfigure.',
      source: 'https://example-review.com/hands-on',
      host: 'example-review.com',
      category: 'news',
      tags: ['review'],
      sentiment: 1,
    },
    {
      date: '2026-01-13',
      time: '17:40:02',
      title: 'Anyone else tried these?',
      content: 'Ordered last week.',
      source: 'https://forum.example.net/threads/anyone-else',
      host: 'forum.example.net',
      category: 'forum',
      tags: [],
      sentiment: 0,
    },
    // Unusable: X/Twitter returns an internal id where a URL belongs, so this one must be
    // dropped before the response is mapped.
    {
      date: '2026-01-12',
      time: '11:00:00',
      title: 'Tweet',
      content: 'no link here',
      source: 'Tweet-ID: 1234567890',
      host: 'twitter.com',
      category: 'twitter',
      tags: [],
      sentiment: -1,
    },
  ],
  has_more_mentions: true,
  cursor: 'next-page-cursor',
};

export const MOCK_DAILY_METRICS = {
  days: [
    {
      date: '2026-01-13',
      mentions_count: 42,
      reach_total: 128400,
      positive_mentions: 25,
      neutral_mentions: 14,
      negative_mentions: 3,
      likes_count: 310,
      comments_count: 48,
      shares_count: 17,
    },
  ],
};

export const MOCK_PROJECT_EVENTS = {
  anomalies: [
    {
      anomaly_date: '2026-01-14',
      description: 'Mention volume rose after <b>major</b> coverage.',
      peak_mentions: 57,
      peak_reach: 201750,
      is_hashtag_anomaly: false,
      is_user_discussion_anomaly: false,
      is_emotional_anomaly: false,
      is_news_anomaly: true,
      is_social_media_anomaly: false,
      is_non_social_media_anomaly: true,
    },
  ],
  total: 1,
};

export const MOCK_AI_SUMMARY = { summary: 'Coverage was largely positive.' };

export const MOCK_AI_INSIGHTS = {
  headline: 'Positive review coverage led the period',
  trends: 'Volume grew 36% week over week.',
  insights: 'Comfort is the attribute reviewers name most often.',
  recommendations: 'Set delivery-time expectations post-purchase.',
};

const BODY_BY_TAIL = {
  mentions: MOCK_MENTIONS,
  'daily-metrics': MOCK_DAILY_METRICS,
  project_events: MOCK_PROJECT_EVENTS,
  'ai-summary': MOCK_AI_SUMMARY,
  'ai-insights': MOCK_AI_INSIGHTS,
};

/**
 * Starts the mock on `port`.
 *
 * @param {number|string} port
 * @param {object} [expected] - When given, the mock enforces them: a request for another project
 *   404s and a request with the wrong key 401s, so addressing and credentials are covered by every
 *   test rather than only the ones that inspect the recorded request.
 * @param {string|number} [expected.projectId]
 * @param {string} [expected.apiKey]
 * @returns {Promise<object>} Control surface: `requests` (recorded calls), `reset()`,
 *   `failWith(status, body)` to make the next responses fail, and `stop()`.
 */
export async function startBrand24Mock(port, { projectId, apiKey } = {}) {
  const state = { requests: [], failure: null };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    state.requests.push({
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      apiKey: req.headers['x-api-key'],
    });

    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (state.failure) {
      const { status, body } = state.failure;
      send(status, body ?? { status: 'error', message: 'upstream failure' });
      return;
    }

    // Strict on both credentials and addressing, so every test in the suite covers them rather
    // than only the one or two that assert the recorded request.
    if (apiKey && req.headers['x-api-key'] !== apiKey) {
      send(401, { status: 'error', message: 'invalid api key' });
      return;
    }

    // `/api-data/v1/project/{id}/{tail}` — the only shape the service ever requests.
    const segments = url.pathname.split('/').filter(Boolean);
    const tail = segments.pop();
    const requestedProject = segments.pop();
    if (projectId && requestedProject !== String(projectId)) {
      send(404, { status: 'error', message: `unknown project ${requestedProject}` });
      return;
    }

    const body = BODY_BY_TAIL[tail];
    if (!body) {
      send(404, { status: 'error', message: `unexpected path ${url.pathname}` });
      return;
    }
    send(200, { status: 'success', data: body });
  });

  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(Number(port), '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

  return {
    get requests() {
      return state.requests;
    },
    lastRequest() {
      return state.requests[state.requests.length - 1];
    },
    reset() {
      state.requests = [];
      state.failure = null;
    },
    failWith(status, body) {
      state.failure = { status, body };
    },
    stop() {
      return new Promise((resolve) => {
        server.close(resolve);
      });
    },
  };
}
