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
 * Immutable baseline `semantic_query_embedding` rows for IT tests (Lookup Service, POST
 * .../opportunities/by-topics). Seeding makes every query a cache hit, so the IT never calls
 * Azure. `text_hash` is computed exactly as the reader does, and each vector is on the same axis
 * as the opportunity rows it should match (see opportunity-semantic-embedding.js).
 *
 * - "online banking security" -> e0 (matches OPPTY_1 + the OPPTY_3 drift row)
 * - "broken backlinks"        -> e1 (matches OPPTY_2)
 * - "status probe"            -> e2 (OPPTY_2 at 1.0, OPPTY_4 at 0.8; the status-before-k probe)
 * - "SecurBank login is secure" -> e4 (SUGG_1's claim title, suggestion-semantic-embedding.js)
 *
 * Format: snake_case (v3 / PostgreSQL / PostgREST)
 */

const DIMS = 1536;
const MODEL = 'azure/text-embedding-3-small';

const sparse = (entries) => `[${Array.from({ length: DIMS }, (_, j) => entries[j] ?? 0).join(',')}]`;
const unit = (i) => sparse({ [i]: 1 });
const normalize = (t) => t.replace(/\s+/g, ' ').trim().toLowerCase();
const textHash = (t) => createHash('sha256').update(normalize(t)).digest('hex');

const row = (text, axis, embedding = unit(axis)) => ({
  text: normalize(text),
  text_hash: textHash(text),
  embedding,
  model: MODEL,
  dims: DIMS,
});

export const BANKING_QUERY = 'online banking security';
export const BACKLINKS_QUERY = 'broken backlinks';
export const STATUS_PROBE_QUERY = 'status probe';
export const LOGIN_CLAIM_QUERY = 'SecurBank login is secure';
// 0.6*e0 + 0.8*e4: near both of SUGG_1's claim rows (0.6 topic, 0.8 title).
export const BANKING_LOGIN_CLAIM_QUERY = 'secure online banking login';

export const semanticQueryEmbedding = [
  row(BANKING_QUERY, 0),
  row(BACKLINKS_QUERY, 1),
  row(STATUS_PROBE_QUERY, 2),
  row(LOGIN_CLAIM_QUERY, 4),
  row(BANKING_LOGIN_CLAIM_QUERY, null, sparse({ 0: 0.6, 4: 0.8 })),
];
