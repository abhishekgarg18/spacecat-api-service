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

import { SITE_1_ID } from '../../shared/seed-ids.js';

// Dedicated to opportunity-view.test.js after resetPostgres, never the baseline seed.
//
// Captured from a real llm-error-pages-5xx opportunity (production, an internal test tenant) and
// trimmed to 25 of its 321 suggestions by a diversity rule, so the fixture stays reviewable while
// preserving every behaviour the suite asserts: all 17 stored categories, both country codes, the
// four producer period ids (raw `w{WW}-{YYYY}`, which the view must normalise to `YYYY-Www`),
// history depths 1 through 6 feeding multi-period hit aggregation, and 3 OUTDATED rows that the
// read loads and the view must then exclude.
//
// Customer URL paths are anonymised, keyed by their stored category so the shape and the
// category correlation survive. Suggestion ids are the real opaque UUIDs: they carry no customer
// content and keeping them makes the expected row-to-suggestion mapping stable. `privatePrompt`
// and `updated_by` are seeded markers, asserted never to reach the response.
export const agenticOpportunities = [
  {
    id: 'a7111111-1111-4111-b111-111111111111',
    site_id: SITE_1_ID,
    type: 'llm-error-pages-5xx',
    origin: 'AUTOMATION',
    status: 'NEW',
    title: 'LLM Agents Encountering Server Errors (5xx)',
    description: 'LLM agents are receiving server-side errors (5xx) on these URLs, indicating availability or backend issues that block content retrieval.',
    tags: ['isElmo', 'llm', 'Availability'],
    guidance: { steps: ['Investigate server logs for the affected URLs.', 'Check upstream dependencies, deployments, and capacity for the time of the errors.', 'Resolve the underlying failure and re-validate the URLs.'] },
    data: { statusCode: '5xx', totalErrors: 111, privatePrompt: 'not public' },
    runbook: 'https://internal.example/agentic-5xx',
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.211+00:00',
    updated_at: '2026-10-05T14:40:12.095424+00:00',
  },
];

export const agenticSuggestions = [
  {
    id: '5e000027-0000-4000-8000-000000000027',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 6,
    status: 'OUTDATED',
    data: {
      url: '/product/item-01',
      avgTtfb: '6827.17',
      history: [{
        avgTtfb: '7620.0', hitCount: 8, agentTypes: ['Training bots', 'Chatbots', 'Web search crawlers'], httpStatus: '503', userAgents: ['ClaudeBot', 'ChatGPT-User', 'PerplexityBot'], periodIdentifier: 'w25-2026',
      }, {
        avgTtfb: '5290.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w27-2026',
      }, {
        avgTtfb: '0.0', hitCount: 44, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w28-2026',
      }, {
        avgTtfb: '10107.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w32-2026',
      }, {
        avgTtfb: '5085.25', hitCount: 4, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w36-2026',
      }, {
        avgTtfb: '6827.17', hitCount: 6, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w37-2026',
      }],
      category: 'product',
      hitCount: 6,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['PerplexityBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w37-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.228+00:00',
    updated_at: '2026-10-05T14:40:12.271387+00:00',
  },
  {
    id: '5e000028-0000-4000-8000-000000000028',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 2,
    status: 'NEW',
    data: {
      url: '/product/item-02',
      avgTtfb: '10124.5',
      history: [{
        avgTtfb: '10133.5', hitCount: 4, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w33-2026',
      }, {
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '5184.25', hitCount: 4, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w35-2026',
      }, {
        avgTtfb: '7692.25', hitCount: 4, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w36-2026',
      }, {
        avgTtfb: '6177.8', hitCount: 10, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w37-2026',
      }, {
        avgTtfb: '10124.5', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w38-2026',
      }],
      category: 'product',
      hitCount: 2,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['PerplexityBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.228+00:00',
    updated_at: '2026-09-21T13:46:59.153962+00:00',
  },
  {
    id: '5e000029-0000-4000-8000-000000000029',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 26,
    status: 'NEW',
    data: {
      url: '/product/item-03',
      avgTtfb: '7004.82',
      history: [{
        avgTtfb: '10130.5', hitCount: 8, agentTypes: ['Chatbots', 'Web search crawlers'], httpStatus: '503', userAgents: ['ChatGPT-User', 'PerplexityBot'], periodIdentifier: 'w27-2026',
      }, {
        avgTtfb: '5185.75', hitCount: 6, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User', 'Claude-User'], periodIdentifier: 'w28-2026',
      }, {
        avgTtfb: '10106.5', hitCount: 2, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w29-2026',
      }, {
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '5152.17', hitCount: 6, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w37-2026',
      }, {
        avgTtfb: '7004.82', hitCount: 26, agentTypes: ['Web search crawlers', 'Chatbots'], httpStatus: '503', userAgents: ['ShapBot', 'ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'product',
      hitCount: 26,
      agentTypes: ['Web search crawlers', 'Chatbots'],
      httpStatus: '503',
      userAgents: ['ShapBot', 'ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.228+00:00',
    updated_at: '2026-09-21T13:46:59.153962+00:00',
  },
  {
    id: '5e000030-0000-4000-8000-000000000030',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 10,
    status: 'OUTDATED',
    data: {
      url: '/product/item-04',
      avgTtfb: '5164.4',
      history: [{
        avgTtfb: '4428.5', hitCount: 18, agentTypes: ['Chatbots', 'Web search crawlers'], httpStatus: '503', userAgents: ['ChatGPT-User', 'PerplexityBot'], periodIdentifier: 'w28-2026',
      }, {
        avgTtfb: '5279.0', hitCount: 2, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w29-2026',
      }, {
        avgTtfb: '5091.5', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w31-2026',
      }, {
        avgTtfb: '10107.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w33-2026',
      }, {
        avgTtfb: '5077.5', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w35-2026',
      }, {
        avgTtfb: '5164.4', hitCount: 10, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w37-2026',
      }],
      category: 'product',
      hitCount: 10,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['PerplexityBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w37-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.228+00:00',
    updated_at: '2026-10-05T14:40:12.271387+00:00',
  },
  {
    id: '5e000031-0000-4000-8000-000000000031',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 16,
    status: 'NEW',
    data: {
      url: '/financial/item-01',
      avgTtfb: '8.5',
      history: [{
        avgTtfb: '0.0', hitCount: 24, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w28-2026',
      }, {
        avgTtfb: '6090.0', hitCount: 2, agentTypes: ['Training bots'], httpStatus: '503', userAgents: ['ClaudeBot'], periodIdentifier: 'w30-2026',
      }, {
        avgTtfb: '6231.0', hitCount: 1, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w33-2026',
      }, {
        avgTtfb: '74.5', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '5672.11', hitCount: 18, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['ShapBot'], periodIdentifier: 'w37-2026',
      }, {
        avgTtfb: '8.5', hitCount: 16, agentTypes: ['Web search crawlers', 'Chatbots'], httpStatus: '503', userAgents: ['ShapBot', 'ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'financial',
      hitCount: 16,
      agentTypes: ['Web search crawlers', 'Chatbots'],
      httpStatus: '503',
      userAgents: ['ShapBot', 'ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.228+00:00',
    updated_at: '2026-09-21T13:46:59.153962+00:00',
  },
  {
    id: '5e000032-0000-4000-8000-000000000032',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 24,
    status: 'NEW',
    data: {
      url: '/product/item-05',
      avgTtfb: '6376.38',
      history: [{
        avgTtfb: '7603.25', hitCount: 4, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w33-2026',
      }, {
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '10121.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w36-2026',
      }, {
        avgTtfb: '5094.5', hitCount: 6, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['ShapBot'], periodIdentifier: 'w37-2026',
      }, {
        avgTtfb: '6582.42', hitCount: 48, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['ShapBot'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '6376.38', hitCount: 24, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['ShapBot'], periodIdentifier: 'w39-2026',
      }],
      category: 'product',
      hitCount: 24,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['ShapBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.229+00:00',
    updated_at: '2026-09-28T14:14:37.603277+00:00',
  },
  {
    id: '5e000033-0000-4000-8000-000000000033',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 8,
    status: 'OUTDATED',
    data: {
      url: '/product/item-06',
      avgTtfb: '5186.13',
      history: [{
        avgTtfb: '10118.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w28-2026',
      }, {
        avgTtfb: '5282.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w31-2026',
      }, {
        avgTtfb: '5112.5', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w32-2026',
      }, {
        avgTtfb: '5087.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w33-2026',
      }, {
        avgTtfb: '5096.5', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '5186.13', hitCount: 8, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w37-2026',
      }],
      category: 'product',
      hitCount: 8,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['PerplexityBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w37-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.921+00:00',
    updated_at: '2026-10-05T14:40:12.271387+00:00',
  },
  {
    id: '5e000034-0000-4000-8000-000000000034',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 22,
    status: 'NEW',
    data: {
      url: '/product/item-07',
      avgTtfb: '5627.41',
      history: [{
        avgTtfb: '10101.5', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w29-2026',
      }, {
        avgTtfb: '5282.5', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w32-2026',
      }, {
        avgTtfb: '5081.0', hitCount: 2, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w37-2026',
      }, {
        avgTtfb: '6576.04', hitCount: 48, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['ShapBot'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '6815.42', hitCount: 24, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['ShapBot'], periodIdentifier: 'w39-2026',
      }, {
        avgTtfb: '5627.41', hitCount: 22, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['ShapBot'], periodIdentifier: 'w40-2026',
      }],
      category: 'product',
      hitCount: 22,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['ShapBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w40-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-06-20T12:57:12.921+00:00',
    updated_at: '2026-10-05T14:40:12.144938+00:00',
  },
  {
    id: '5e000077-0000-4000-8000-000000000077',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 24,
    status: 'NEW',
    data: {
      url: '/campaign/item-01',
      avgTtfb: '11.54',
      history: [{
        avgTtfb: '29.3', hitCount: 120, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '11.54', hitCount: 24, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'campaign',
      hitCount: 24,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-21T13:46:59.070074+00:00',
  },
  {
    id: '5e000078-0000-4000-8000-000000000078',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 7,
    status: 'NEW',
    data: {
      url: '/help/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '9.62', hitCount: 177, agentTypes: ['Chatbots', 'Web search crawlers'], httpStatus: '503', userAgents: ['ChatGPT-User', 'OAI-SearchBot'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '4.36', hitCount: 71, agentTypes: ['Chatbots', 'Web search crawlers', 'Coding agents'], httpStatus: '503', userAgents: ['ChatGPT-User', 'OAI-SearchBot', 'Claude Code'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '0.0', hitCount: 7, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot', 'OAI-SearchBot'], periodIdentifier: 'w39-2026',
      }],
      category: 'help',
      hitCount: 7,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['PerplexityBot', 'OAI-SearchBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-28T14:14:37.603277+00:00',
  },
  {
    id: '5e000079-0000-4000-8000-000000000079',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 8,
    status: 'NEW',
    data: {
      url: '/other/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '13.81', hitCount: 36, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '0.0', hitCount: 8, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'Other',
      hitCount: 8,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-21T13:46:59.070074+00:00',
  },
  {
    id: '5e000080-0000-4000-8000-000000000080',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 1,
    status: 'NEW',
    data: {
      url: '/guide/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.0', hitCount: 52, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '6.58', hitCount: 24, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '0.0', hitCount: 1, agentTypes: ['Training bots'], httpStatus: '503', userAgents: ['Meta-ExternalAgent'], periodIdentifier: 'w39-2026',
      }],
      category: 'guide',
      hitCount: 1,
      agentTypes: ['Training bots'],
      httpStatus: '503',
      userAgents: ['Meta-ExternalAgent'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-28T14:14:37.634541+00:00',
  },
  {
    id: '5e000081-0000-4000-8000-000000000081',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: {
      url: '/promotion/item-01',
      avgTtfb: '20.25',
      history: [{
        avgTtfb: '27.79', hitCount: 192, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '9.62', hitCount: 52, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '20.25', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w39-2026',
      }],
      category: 'promotion',
      hitCount: 4,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-28T14:14:37.603277+00:00',
  },
  {
    id: '5e000082-0000-4000-8000-000000000082',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: {
      url: '/contact/item-01',
      avgTtfb: '40.5',
      history: [{
        avgTtfb: '0.0', hitCount: 24, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '40.5', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'contact',
      hitCount: 4,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-21T13:46:59.070074+00:00',
  },
  {
    id: '5e000083-0000-4000-8000-000000000083',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 2,
    status: 'NEW',
    data: {
      url: '/',
      avgTtfb: '15118.0',
      history: [{
        avgTtfb: '17.33', hitCount: 312, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '15492.0', hitCount: 3, agentTypes: ['Chatbots', 'Web search crawlers'], httpStatus: '503', userAgents: ['Claude-User', 'OAI-SearchBot', 'Claude-SearchBot'], periodIdentifier: 'w36-2026',
      }, {
        avgTtfb: '33.59', hitCount: 154, agentTypes: ['Chatbots', 'Web search crawlers', 'Training bots'], httpStatus: '503', userAgents: ['ChatGPT-User', 'ShapBot', 'OAI-SearchBot', 'ClaudeBot'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '713.48', hitCount: 37, agentTypes: ['Chatbots', 'Training bots', 'Web search crawlers', 'Coding agents'], httpStatus: '503', userAgents: ['ChatGPT-User', 'Meta-ExternalAgent', 'GPTBot', 'ClaudeBot', 'OAI-SearchBot', 'PerplexityBot', 'GitHub Copilot', 'Claude-User'], periodIdentifier: 'w39-2026',
      }, {
        avgTtfb: '15118.0', hitCount: 2, agentTypes: ['Training bots', 'Web search crawlers'], httpStatus: '503', userAgents: ['GPTBot', 'OAI-SearchBot'], periodIdentifier: 'w40-2026',
      }],
      category: 'homepage',
      hitCount: 2,
      agentTypes: ['Training bots', 'Web search crawlers'],
      httpStatus: '503',
      userAgents: ['GPTBot', 'OAI-SearchBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w40-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-10-05T14:40:12.144938+00:00',
  },
  {
    id: '5e000084-0000-4000-8000-000000000084',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 8,
    status: 'NEW',
    data: {
      url: '/inspiration/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.01', hitCount: 72, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '20.35', hitCount: 40, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '0.0', hitCount: 8, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w39-2026',
      }],
      category: 'inspiration',
      hitCount: 8,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-28T14:14:37.603277+00:00',
  },
  {
    id: '5e000085-0000-4000-8000-000000000085',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: {
      url: '/legal/item-01',
      avgTtfb: '0.75',
      history: [{
        avgTtfb: '8.24', hitCount: 96, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '35.54', hitCount: 28, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '0.75', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w39-2026',
      }],
      category: 'legal',
      hitCount: 4,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-28T14:14:37.603277+00:00',
  },
  {
    id: '5e000086-0000-4000-8000-000000000086',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: {
      url: '/education/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.0', hitCount: 60, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'education',
      hitCount: 4,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.898+00:00',
    updated_at: '2026-09-21T13:46:59.070074+00:00',
  },
  {
    id: '5e000087-0000-4000-8000-000000000087',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: {
      url: '/category/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '17.31', hitCount: 16, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'category',
      hitCount: 4,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.899+00:00',
    updated_at: '2026-09-21T13:46:59.095894+00:00',
  },
  {
    id: '5e000088-0000-4000-8000-000000000088',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: {
      url: '/locations/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.0', hitCount: 12, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'locations',
      hitCount: 4,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.899+00:00',
    updated_at: '2026-09-21T13:46:59.095894+00:00',
  },
  {
    id: '5e000089-0000-4000-8000-000000000089',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: {
      url: '/other/item-02',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.0', hitCount: 12, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w34-2026',
      }, {
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'Other',
      hitCount: 4,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'IS',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-08-24T13:40:47.9+00:00',
    updated_at: '2026-09-21T13:46:59.095894+00:00',
  },
  {
    id: '5e000095-0000-4000-8000-000000000095',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 8,
    status: 'NEW',
    data: {
      url: '/other/item-03',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.0', hitCount: 8, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }],
      category: 'Other',
      hitCount: 8,
      agentTypes: ['Chatbots'],
      httpStatus: '503',
      userAgents: ['ChatGPT-User'],
      countryCode: 'IS',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-09-21T13:46:59.174+00:00',
    updated_at: '2026-09-21T13:46:59.174+00:00',
  },
  {
    id: '5e000096-0000-4000-8000-000000000096',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 1,
    status: 'NEW',
    data: {
      url: '/about/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '0.0', hitCount: 1, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w39-2026',
      }],
      category: 'about',
      hitCount: 1,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['PerplexityBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-09-21T13:46:59.175+00:00',
    updated_at: '2026-09-28T14:14:37.634541+00:00',
  },
  {
    id: '5e000097-0000-4000-8000-000000000097',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 3,
    status: 'NEW',
    data: {
      url: '/error-pages/item-01',
      avgTtfb: '0.33',
      history: [{
        avgTtfb: '0.33', hitCount: 3, agentTypes: ['Media fetchers'], httpStatus: '503', userAgents: ['Claude Clients'], periodIdentifier: 'w38-2026',
      }],
      category: 'error pages',
      hitCount: 3,
      agentTypes: ['Media fetchers'],
      httpStatus: '503',
      userAgents: ['Claude Clients'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w38-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-09-21T13:46:59.175+00:00',
    updated_at: '2026-09-21T13:46:59.175+00:00',
  },
  {
    id: '5e000098-0000-4000-8000-000000000098',
    opportunity_id: 'a7111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 1,
    status: 'NEW',
    data: {
      url: '/customization/item-01',
      avgTtfb: '0.0',
      history: [{
        avgTtfb: '0.0', hitCount: 4, agentTypes: ['Chatbots'], httpStatus: '503', userAgents: ['ChatGPT-User'], periodIdentifier: 'w38-2026',
      }, {
        avgTtfb: '0.0', hitCount: 1, agentTypes: ['Web search crawlers'], httpStatus: '503', userAgents: ['PerplexityBot'], periodIdentifier: 'w39-2026',
      }],
      category: 'customization',
      hitCount: 1,
      agentTypes: ['Web search crawlers'],
      httpStatus: '503',
      userAgents: ['PerplexityBot'],
      countryCode: 'GLOBAL',
      periodIdentifier: 'w39-2026',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-09-21T13:46:59.175+00:00',
    updated_at: '2026-09-28T14:14:37.634541+00:00',
  },
];
