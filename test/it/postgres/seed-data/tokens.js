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

import { getTokenGrantConfigByOpportunity } from '@adobe-aem-sites/spacecat-shared-utils';

import {
  SITE_1_ID,
  SITE_2_ID,
  TOKEN_BACKLINKS_ID,
  TOKEN_BACKLINKS_OPPTY_ID,
  TOKEN_BACKLINKS_SUGG_1_ID,
  TOKEN_BACKLINKS_SUGG_2_ID,
  TOKEN_BACKLINKS_SUGG_3_ID,
  TOKEN_BACKLINKS_SUGG_4_ID,
  TOKEN_CWV_FIX_1_ID,
  TOKEN_CWV_FIX_2_ID,
  TOKEN_CWV_FIX_3_ID,
  TOKEN_CWV_HIDDEN_SUGG_ID,
  TOKEN_CWV_ID,
  TOKEN_CWV_OPPTY_ID,
  TOKEN_CWV_SITE2_ID,
  TOKEN_CWV_SITE2_OPPTY_ID,
  TOKEN_CWV_SITE2_SUGG_ID,
  TOKEN_CWV_SUGG_1_ID,
  TOKEN_CWV_SUGG_2_ID,
  TOKEN_CWV_SUGG_3_ID,
} from '../../shared/seed-ids.js';

const { currentCycle, tokenType } = getTokenGrantConfigByOpportunity('cwv');
const backlinksTokenType = getTokenGrantConfigByOpportunity('broken-backlinks').tokenType;

const cwvIssue = (id, type, status = 'NEW') => ({ id, type, status });
const cwvSuggestionData = (path, issues, pageviews) => ({
  url: `https://site1.example.com/${path}`,
  pageviews,
  issues,
});

export const tokenOpportunitySummaryTokens = [
  {
    id: TOKEN_CWV_ID,
    site_id: SITE_1_ID,
    token_type: tokenType,
    cycle: currentCycle,
    total: 3,
    // Seeded unused: seedTokenOpportunitySummaryFixture consumes all three
    // through wrpc_grant_suggestions, the only write path for suggestion_grants.
    used: 0,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
  },
  {
    id: TOKEN_CWV_SITE2_ID,
    site_id: SITE_2_ID,
    token_type: tokenType,
    cycle: currentCycle,
    total: 3,
    used: 0,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
  },
  {
    id: TOKEN_BACKLINKS_ID,
    site_id: SITE_1_ID,
    token_type: backlinksTokenType,
    cycle: currentCycle,
    total: 3,
    // One grant group is consumed by seedTokenOpportunitySummaryFixture.
    used: 0,
    created_at: '2026-10-01T00:00:00.000Z',
    updated_at: '2026-10-01T00:00:00.000Z',
  },
];

export const tokenOpportunitySummaryOpportunities = [
  {
    id: TOKEN_CWV_OPPTY_ID,
    site_id: SITE_1_ID,
    type: 'cwv',
    origin: 'AI',
    title: 'Token summary CWV opportunity',
    description: 'CWV opportunity for token quota summary integration tests',
    status: 'NEW',
    data: { source: 'tokens-it' },
    tags: ['performance', 'cwv', 'tokens-it'],
  },
  {
    id: TOKEN_CWV_SITE2_OPPTY_ID,
    site_id: SITE_2_ID,
    type: 'cwv',
    origin: 'AI',
    title: 'Token summary no current CWV opportunity',
    description: 'CWV opportunity with no current issues for token summary tests',
    status: 'NEW',
    data: { source: 'tokens-it' },
    tags: ['performance', 'cwv', 'tokens-it'],
  },
  {
    id: TOKEN_BACKLINKS_OPPTY_ID,
    site_id: SITE_1_ID,
    type: 'broken-backlinks',
    origin: 'AI',
    title: 'Token summary broken backlinks opportunity',
    description: 'Broken backlinks opportunity with a granted current group for token summary tests',
    status: 'NEW',
    data: { source: 'tokens-it' },
    tags: ['seo', 'backlinks', 'tokens-it'],
  },
];

const backlinkSuggestion = (id, rank, status, urlTo) => ({
  id,
  opportunity_id: TOKEN_BACKLINKS_OPPTY_ID,
  type: 'REDIRECT_UPDATE',
  rank,
  status,
  data: { url_from: `https://referrer.example.com/${rank}`, url_to: urlTo },
});

export const tokenOpportunitySummarySuggestions = [
  {
    id: TOKEN_CWV_SUGG_1_ID,
    opportunity_id: TOKEN_CWV_OPPTY_ID,
    type: 'CODE_CHANGE',
    rank: 1,
    status: 'NEW',
    data: cwvSuggestionData('quota-page-1', [cwvIssue('quota-lcp-1', 'LCP')], 300),
  },
  {
    id: TOKEN_CWV_SUGG_2_ID,
    opportunity_id: TOKEN_CWV_OPPTY_ID,
    type: 'CODE_CHANGE',
    rank: 2,
    status: 'NEW',
    data: cwvSuggestionData('quota-page-2', [cwvIssue('quota-lcp-2', 'LCP')], 200),
  },
  {
    id: TOKEN_CWV_SUGG_3_ID,
    opportunity_id: TOKEN_CWV_OPPTY_ID,
    type: 'CODE_CHANGE',
    rank: 3,
    status: 'NEW',
    data: cwvSuggestionData('quota-page-3', [cwvIssue('quota-lcp-3', 'LCP')], 100),
  },
  {
    id: TOKEN_CWV_HIDDEN_SUGG_ID,
    opportunity_id: TOKEN_CWV_OPPTY_ID,
    type: 'CODE_CHANGE',
    rank: 4,
    status: 'NEW',
    data: cwvSuggestionData('quota-page-4', [cwvIssue('quota-lcp-4', 'LCP')], 50),
  },
  {
    id: TOKEN_CWV_SITE2_SUGG_ID,
    opportunity_id: TOKEN_CWV_SITE2_OPPTY_ID,
    type: 'CODE_CHANGE',
    rank: 1,
    status: 'NEW',
    data: cwvSuggestionData('site2-fixed-page', [cwvIssue('site2-lcp-1', 'LCP', 'FIXED')], 100),
  },
  // SUGG_1 and SUGG_2 share url_to, so they form one backlink group.
  backlinkSuggestion(TOKEN_BACKLINKS_SUGG_1_ID, 1, 'NEW', 'https://site1.example.com/target-a'),
  backlinkSuggestion(TOKEN_BACKLINKS_SUGG_2_ID, 2, 'APPROVED', 'https://site1.example.com/target-a'),
  backlinkSuggestion(TOKEN_BACKLINKS_SUGG_3_ID, 3, 'NEW', 'https://site1.example.com/target-b'),
  backlinkSuggestion(TOKEN_BACKLINKS_SUGG_4_ID, 4, 'FIXED', 'https://site1.example.com/target-c'),
];

export const tokenOpportunitySummaryFixes = [
  {
    id: TOKEN_CWV_FIX_1_ID,
    opportunity_id: TOKEN_CWV_OPPTY_ID,
    type: 'CODE_CHANGE',
    status: 'DEPLOYED',
    change_details: {
      suggestionId: TOKEN_CWV_SUGG_1_ID,
      issueId: 'quota-lcp-1',
      patchType: 'lcp',
    },
    origin: 'spacecat',
    deployed_at: '2026-10-02T10:00:00.000Z',
  },
  {
    id: TOKEN_CWV_FIX_2_ID,
    opportunity_id: TOKEN_CWV_OPPTY_ID,
    type: 'CODE_CHANGE',
    status: 'DEPLOYED',
    change_details: {
      suggestionId: TOKEN_CWV_SUGG_2_ID,
      issueId: 'quota-lcp-2',
      patchType: 'lcp',
    },
    origin: 'spacecat',
    deployed_at: '2026-10-02T10:05:00.000Z',
  },
  {
    id: TOKEN_CWV_FIX_3_ID,
    opportunity_id: TOKEN_CWV_OPPTY_ID,
    type: 'CODE_CHANGE',
    status: 'PUBLISHED',
    change_details: {
      suggestionId: TOKEN_CWV_SUGG_3_ID,
      issueId: 'quota-lcp-3',
      patchType: 'lcp',
    },
    origin: 'spacecat',
    deployed_at: '2026-10-02T10:10:00.000Z',
    published_at: '2026-10-03T10:10:00.000Z',
  },
];

// One wrpc_grant_suggestions call per group: each call consumes one token and
// creates one grant group. The three CWV groups exhaust the CWV token; the one
// backlink group (still Current) leaves two backlink tokens unused.
export const tokenOpportunitySummaryGrantGroups = [
  { tokenId: TOKEN_CWV_ID, suggestionIds: [TOKEN_CWV_SUGG_1_ID] },
  { tokenId: TOKEN_CWV_ID, suggestionIds: [TOKEN_CWV_SUGG_2_ID] },
  { tokenId: TOKEN_CWV_ID, suggestionIds: [TOKEN_CWV_SUGG_3_ID] },
  {
    tokenId: TOKEN_BACKLINKS_ID,
    suggestionIds: [TOKEN_BACKLINKS_SUGG_1_ID, TOKEN_BACKLINKS_SUGG_2_ID],
  },
];
