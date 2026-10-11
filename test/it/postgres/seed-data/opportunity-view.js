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
// Four opportunities and 33 suggestions; no traffic, tokens, grants, or other families.
export const narrativeOpportunities = [
  {
    id: 'a6111111-1111-4111-b111-111111111111',
    site_id: SITE_1_ID,
    type: 'generic-opportunity',
    origin: 'AI',
    status: 'NEW',
    title: 'Improve the synthetic content page',
    description: 'Stored content report',
    tags: ['content'],
    guidance: { recommendation: 'Original stored guidance', privatePrompt: 'not public' },
    data: {
      projectedTrafficLost: '12.5',
      projectedTrafficValue: 0,
      privatePrompt: 'not public',
      i18n: { fr_fr: { title: 'Améliorer le contenu', description: 'Rapport stocké' } },
    },
    runbook: 'https://internal.example/narrative',
    updated_by: 'private-seeder',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'a6222222-2222-4222-a222-222222222222',
    site_id: SITE_1_ID,
    type: 'backlinks-analysis',
    origin: 'AI',
    status: 'NEW',
    title: 'Partner - Synthetic coverage',
    description: 'Stored earned report',
    tags: ['earned'],
    guidance: { rationale: 'Original earned guidance' },
    data: {
      articleOutlet: 'Synthetic Publisher',
      keyObservations: 'Stored earned observations',
      rationale: 'Stored earned rationale',
      guidance: 'Stored earned recommendation',
      articleLink: 'https://publisher.example/story',
      articleDate: '2025-12-20',
      issueType: 'content-gap',
      topic: 'Synthetic topic',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'a6333333-3333-4333-b333-333333333333',
    site_id: SITE_1_ID,
    type: 'hreflang',
    origin: 'AI',
    status: 'NEW',
    title: 'Social - Synthetic discussion',
    description: 'Stored social report',
    tags: [],
    guidance: { recommendation: 'Original social guidance' },
    data: {
      i18n: { fr_fr: { title: 'Discussion française' } },
      source: 'Synthetic community',
      observations: 'Stored social observations',
      ai_rationale: 'Stored social rationale',
      recommendations_content_author: 'Stored author recommendation',
      recommendations_pr_manager: 'Stored PR recommendation',
      recommendations_product_manager: 'Stored product recommendation',
      articleUrl: 'https://community.example/post',
      date: '2025-12-21',
      issue_type: 'discussion-gap',
      privatePrompt: 'not public',
    },
    updated_by: 'private-seeder',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'a6444444-4444-4444-a444-444444444444',
    site_id: SITE_1_ID,
    type: 'canonical',
    origin: 'AI',
    status: 'NEW',
    title: 'Synthetic empty canonical report',
    description: 'No stored cards',
    tags: [],
    guidance: { recommendation: 'Stored empty-report guidance' },
    data: { projectedTrafficLost: '', projectedTrafficValue: 'not-a-number' },
    updated_by: 'private-seeder',
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-02T00:00:00.000Z',
  },
];

export const narrativeSuggestions = [
  ...Array.from({ length: 28 }, (_, i) => ({
    id: `b6111111-1111-4111-b111-${String(i + 1).padStart(12, '0')}`,
    opportunity_id: 'a6111111-1111-4111-b111-111111111111',
    type: 'CONTENT_UPDATE',
    status: 'NEW',
    rank: 28 - i,
    data: { suggestionValue: `Stored card ${i + 1}`, privatePrompt: 'not public' },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-03T00:00:00.000Z',
  })),
  {
    id: 'b6222222-2222-4222-a222-222222222222',
    opportunity_id: 'a6111111-1111-4111-b111-111111111111',
    type: 'CONTENT_UPDATE',
    status: 'SKIPPED',
    rank: 29,
    data: { suggestionValue: '' },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-04T00:00:00.000Z',
  },
  {
    id: 'b6333333-3333-4333-b333-333333333333',
    opportunity_id: 'a6111111-1111-4111-b111-111111111111',
    type: 'CONTENT_UPDATE',
    status: 'FIXED',
    rank: 30,
    data: {},
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-05T00:00:00.000Z',
  },
  {
    id: 'b6444444-4444-4444-a444-444444444444',
    opportunity_id: 'a6111111-1111-4111-b111-111111111111',
    type: 'CONTENT_UPDATE',
    status: 'APPROVED',
    rank: 31,
    data: { suggestionValue: 'Hidden off-status card' },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2099-01-01T00:00:00.000Z',
  },
  {
    id: 'b6555555-5555-4555-9555-555555555555',
    opportunity_id: 'a6222222-2222-4222-a222-222222222222',
    type: 'CONTENT_UPDATE',
    status: 'SKIPPED',
    rank: 1,
    data: { suggestionValue: 'Stored earned card' },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-03T00:00:00.000Z',
  },
  {
    id: 'b6666666-6666-4666-a666-666666666666',
    opportunity_id: 'a6333333-3333-4333-b333-333333333333',
    type: 'CONTENT_UPDATE',
    status: 'NEW',
    rank: 1,
    data: { suggestionValue: 'Stored social card' },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-03T00:00:00.000Z',
  },
];
