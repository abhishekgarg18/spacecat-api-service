/*
 * Copyright 2025 Adobe. All rights reserved.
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
 * Immutable baseline suggestions for IT tests.
 * All under OPPTY_1 (SITE_1, accessible), except SUGG_4.
 *
 * - SUGG_1: CODE_CHANGE, NEW — base suggestion, linked to FIX_1
 * - SUGG_2: REDIRECT_UPDATE, APPROVED — different status for by-status filter
 * - SUGG_3: CODE_CHANGE, NEW — extra for list count assertions
 * - SUGG_4: under OPPTY_3 (SITE_3, denied to the `user` persona) — used by the
 *   OAE validation IT to assert cross-tenant job reads 404 (no existence disclosure).
 * - SUGG_5..SUGG_8: under OPPTY_5, content suggestions for edge deployment timeline.
 * - SUGG_9: under OPPTY_6 (SITE_2, AEM CS), linked to dispatcher revert fix.
 *
 * Format: snake_case (v3 / PostgreSQL / PostgREST)
 */
export const suggestions = [
  {
    id: 'bb111111-1111-4111-b111-111111111111',
    opportunity_id: 'aa111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 1,
    status: 'NEW',
    data: {
      title: 'Update hero image',
      from: '/old-hero.png',
      to: '/new-hero.webp',
      i18n: {
        fr_fr: { title: 'Mettre à jour l\'image hero' },
      },
    },
    kpi_deltas: { estimatedKPILift: 0.15 },
  },
  {
    id: 'bb222222-2222-4222-a222-222222222222',
    opportunity_id: 'aa111111-1111-4111-b111-111111111111',
    type: 'REDIRECT_UPDATE',
    rank: 2,
    status: 'APPROVED',
    data: { title: 'Fix redirect chain', from: '/old-page', to: '/new-page' },
  },
  {
    id: 'bb333333-3333-4333-b333-333333333333',
    opportunity_id: 'aa111111-1111-4111-b111-111111111111',
    type: 'CODE_CHANGE',
    rank: 3,
    status: 'NEW',
    data: { title: 'Lazy load images', from: 'eager', to: 'lazy' },
  },
  {
    id: 'bb444444-4444-4444-a444-444444444444',
    opportunity_id: 'aa333333-3333-4333-b333-333333333333',
    type: 'REDIRECT_UPDATE',
    rank: 1,
    status: 'NEW',
    data: { title: 'Denied-tenant suggestion', from: '/old', to: '/new' },
  },
  ...[
    ['bb555555-5555-4555-9555-555555555555', 'a'],
    ['bb666666-6666-4666-a666-666666666666', 'b'],
    ['bb777777-7777-4777-b777-777777777777', 'c'],
    ['bb888888-8888-4888-8888-888888888888', 'd'],
  ].map(([id, path], index) => ({
    id,
    opportunity_id: 'aa555555-5555-4555-9555-555555555555',
    type: 'CONTENT_UPDATE',
    rank: index + 1,
    status: 'NEW',
    data: {
      url: `https://site1.example.com/${path}`,
      edgeDeployed: 1789740000000,
      item: {
        question: `Question ${path.toUpperCase()}?`,
        answer: `Answer ${path.toUpperCase()}.`,
      },
    },
  })),
  {
    id: 'bb999999-9999-4999-b999-999999999999',
    opportunity_id: 'aa666666-6666-4666-a666-666666666666',
    type: 'REDIRECT_UPDATE',
    rank: 1,
    status: 'FIXED',
    data: { title: 'Fix dispatcher redirect', from: '/old', to: '/new' },
  },
  {
    // SUGG_10: under OPPTY_4 (SITE_1), carrying content the write-path content
    // check rejects. It cannot be created through the API — that is the point:
    // it stands in for a row a worker or the DAL wrote before VULN-37518 was
    // fixed, and proves such a row is still editable.
    id: 'bbaaaaaa-aaaa-4aaa-baaa-aaaaaaaaaaaa',
    opportunity_id: 'aa444444-4444-4444-a444-444444444444',
    type: 'CODE_CHANGE',
    rank: 1,
    status: 'NEW',
    data: {
      title: 'Legacy row written before content validation',
      markup: '<iframe src="https://legacy.example/widget"></iframe>',
      note: 'old',
    },
  },
];
