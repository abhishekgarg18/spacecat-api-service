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

import { createHash } from 'crypto';

/**
 * Immutable baseline `suggestion_semantic_embedding` rows for IT tests (Lookup Service, POST
 * .../suggestions/by-topics and by-claims). Same unit-vector scheme as
 * opportunity-semantic-embedding.js; the query rows live in semantic-query-embedding.js.
 *
 * entity_type is the parent opportunity's type, as the writer stores it; `entityTypes` filters on
 * it (OPPTY_1 and OPPTY_3: code-suggestions, OPPTY_5: faq). No row's text equals a query text,
 * so query vectors come from semantic-query-embedding, never from in-table reuse.
 *
 * - SUGG_1 (OPPTY_1, NEW): topic row <- 0.8*e0 + 0.6*e5 (score 0.8 on the "banking" axis);
 *   claim rows: title <- e4 ("login" claim axis) and topic <- e0, as the offsite writer stores
 *   them.
 * - SUGG_4 drift row: site_id says SITE_1, but SUGG_4's opportunity (OPPTY_3) belongs to
 *   SITE_3 <- e0 (score 1.0, above SUGG_1). The search RPC drops it via the parent-opportunity
 *   site join, so with k=1 SUGG_1 still gets the slot.
 * - Visibility-before-k probes (e2): SUGG_2 (OPPTY_1, APPROVED) <- e2 (score 1.0), SUGG_3
 *   (OPPTY_1, NEW) <- 0.8*e2 + 0.6*e3 (score 0.8), SUGG_5 (OPPTY_5, NEW) <- 0.6*e2 + 0.8*e3
 *   (score 0.6). With k=1, a status filter or a hidden parent applied before k still fills
 *   the slot with the best visible match.
 *
 * Inserted after `suggestions` (entity_id FK). Format: snake_case (PostgREST).
 */

const DIMS = 1536;
const MODEL = 'azure/text-embedding-3-small';

const sparse = (entries) => `[${Array.from({ length: DIMS }, (_, j) => entries[j] ?? 0).join(',')}]`;
const unit = (i) => sparse({ [i]: 1 });

// Mirror the shared writer: it stores the normalized text and its sha256.
const normalize = (t) => t.replace(/\s+/g, ' ').trim().toLowerCase();
const textHash = (t) => createHash('sha256').update(normalize(t)).digest('hex');

const row = ({
  entityId, entityType = 'code-suggestions', matchType = 'topic', matchFieldType = 'topic',
  sourceText, axis, embedding = unit(axis),
}) => ({
  site_id: '33333333-3333-4333-b333-333333333333', // SITE_1
  entity_id: entityId,
  entity_type: entityType,
  match_type: matchType,
  match_field_type: matchFieldType,
  text: normalize(sourceText),
  text_hash: textHash(sourceText),
  embedding,
  model: MODEL,
  dims: DIMS,
  updated_by: 'it-seed',
});

const SUGG_1 = 'bb111111-1111-4111-b111-111111111111';
const SUGG_2 = 'bb222222-2222-4222-a222-222222222222';
const SUGG_3 = 'bb333333-3333-4333-b333-333333333333';
const SUGG_4 = 'bb444444-4444-4444-a444-444444444444';
const SUGG_5 = 'bb555555-5555-4555-9555-555555555555';

export const suggestionSemanticEmbedding = [
  row({
    entityId: SUGG_1, sourceText: 'banking security topic', embedding: sparse({ 0: 0.8, 5: 0.6 }),
  }),
  row({
    entityId: SUGG_1, matchType: 'claim', matchFieldType: 'title', sourceText: 'SecurBank has the safest login', axis: 4,
  }),
  row({
    entityId: SUGG_1, matchType: 'claim', sourceText: 'banking security claim', axis: 0,
  }),
  // Cross-site drift: SUGG_4's opportunity belongs to SITE_3.
  row({ entityId: SUGG_4, sourceText: 'drifted banking topic', axis: 0 }),
  row({ entityId: SUGG_2, sourceText: 'status probe exact', axis: 2 }),
  row({ entityId: SUGG_3, sourceText: 'status probe near', embedding: sparse({ 2: 0.8, 3: 0.6 }) }),
  row({
    entityId: SUGG_5, entityType: 'faq', sourceText: 'status probe far', embedding: sparse({ 2: 0.6, 3: 0.8 }),
  }),
];
