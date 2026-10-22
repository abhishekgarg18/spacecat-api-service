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
 * Brand semantic index fixture for the `POST .../semantic-index/search` IT (not part of the
 * baseline seed). Vectors are sparse 1536-dim vectors on their own axes (e10-e13), away from the
 * by-topics fixtures (e0-e4), so cosine scores are exact:
 *
 * - BRAND_1 topic "Retail store locations"  <- e10        ("store opening" query: 1.0)
 * - BRAND_1 topic "Mobile banking app"      <- e11        (orthogonal to every query: 0)
 * - BRAND_1 claim "The brand is opening ..." <- 0.8*e10 + 0.6*e12 ("store opening": 0.8)
 *
 * Query vectors are seeded into `semantic_query_embedding`, so the read path makes no Azure call:
 * "store opening event" -> e10, "quarterly earnings" -> e13 (matches nothing).
 *
 * Format: snake_case (v3 / PostgreSQL / PostgREST)
 */

const DIMS = 1536;
const MODEL = 'azure/text-embedding-3-small';

const sparse = (entries) => `[${Array.from({ length: DIMS }, (_, j) => entries[j] ?? 0).join(',')}]`;
const normalize = (t) => t.replace(/\s+/g, ' ').trim().toLowerCase();
const textHash = (t) => createHash('sha256').update(normalize(t)).digest('hex');

// Cached query vectors, so the IT makes no Azure call: e10 scores the store topic 1, the banking
// topic 0 and the claim 0.8; e13 matches nothing.
export const STORE_OPENING_QUERY = 'store opening event';
export const EARNINGS_QUERY = 'quarterly earnings';

const indexRow = ({
  brandId, entityType, source, sourceId, text, metadata, embedding,
}) => ({
  brand_id: brandId,
  entity_type: entityType,
  source,
  source_id: sourceId,
  text: normalize(text),
  text_hash: textHash(text),
  metadata: { displayText: text, ...metadata },
  embedding,
  model: MODEL,
  dims: DIMS,
  updated_by: 'it-seed',
});

/** `brand_semantic_embedding` rows for `brandId` (organization_id is set by the DB from it). */
export const brandSemanticEmbedding = (brandId) => [
  indexRow({
    brandId,
    entityType: 'topic',
    source: 'semrush',
    sourceId: null,
    text: 'Retail store locations',
    metadata: { promptCount: 14 },
    embedding: sparse({ 10: 1 }),
  }),
  indexRow({
    brandId,
    entityType: 'topic',
    source: 'postgres',
    sourceId: 'topic-uuid-mobile-banking',
    text: 'Mobile banking app',
    metadata: { promptCount: 3 },
    embedding: sparse({ 11: 1 }),
  }),
  indexRow({
    brandId,
    entityType: 'claim',
    source: 's3',
    sourceId: 'cluster-17',
    text: 'The brand is opening new stores in Europe',
    metadata: { week: '2026-W41', numClaims: 6 },
    embedding: sparse({ 10: 0.8, 12: 0.6 }),
  }),
];

const queryRow = (text, embedding) => ({
  text: normalize(text),
  text_hash: textHash(text),
  embedding,
  model: MODEL,
  dims: DIMS,
});

export const brandSemanticQueryEmbedding = [
  queryRow(STORE_OPENING_QUERY, sparse({ 10: 1 })),
  queryRow(EARNINGS_QUERY, sparse({ 13: 1 })),
];
