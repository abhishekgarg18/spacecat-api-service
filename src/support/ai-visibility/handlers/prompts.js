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

/* eslint-disable max-statements-per-line -- AI Visibility handler surface */

import { PROMPTS_REQUEST_ORDER_BY_ENUM } from '@quazar/ai-seo-ts/v2/prompt/enums_pb.js';
import {
  num,
  brandTarget,
  parseLimitOffset,
  resolveCountryForFts,
  requiredLlmFromQuery,
  llmToEngine,
  promptMatchesResponsesQuery,
  mentionedBrandRestLabel,
  PROMPTS_RESPONSES_PROMPTS_SCAN_LIMIT,
  toIsoDate,
  hasRelationIdentity,
  relationStatusFor,
  deriveResponse,
  normalizeAiVisibilityTarget,
  resolveSearchType,
  resolveTopicIds,
} from '../grpc-utils.js';

export async function handlePromptsResponses(sp, clients) {
  const domain = normalizeAiVisibilityTarget(sp.get('domain'));
  if (!domain) { return { status: 400, body: { error: 'missing_domain', message: 'domain is required' } }; }
  const country = resolveCountryForFts(sp);
  const { limit, offset } = parseLimitOffset(sp);
  const promptQuery = (sp.get('prompt') ?? '').trim();
  // Restricts the scanned+returned set to one topic's prompts (same topicId family as the
  // brand-topic endpoints), so a caller doing a topic + date-window citation join isn't
  // stuck post-filtering the whole PROMPTS_RESPONSES_PROMPTS_SCAN_LIMIT scan by topicName
  // client-side for every request. Applied to the same raw prompts.topicId this file
  // already reads below (p.topicId) — no new upstream field. Reuses the shared digits-only
  // validation (`resolveTopicIds`) so a malformed value is rejected with a 400 instead of
  // silently matching nothing — the same contract the sibling topic-filtered endpoints
  // (e.g. handleTopicsResearchPrompts) already enforce.
  //
  // Deliberately singular-only: this endpoint's contract is one topicId, not a batch. A
  // bare `resolveTopicIds(sp)` would ALSO read repeated `topicIds` values (it's the shared
  // validator for both), silently turning on undocumented multi-topic filtering for any
  // caller who happened to send that param — so only `topicId` is forwarded into it here.
  const topicOnlySp = new URLSearchParams();
  const rawTopicId = sp.get('topicId');
  if (rawTopicId !== null) { topicOnlySp.set('topicId', rawTopicId); }
  const topicFilter = resolveTopicIds(topicOnlySp);
  if (!topicFilter.ok) { return { status: topicFilter.status, body: topicFilter.body }; }
  const topicIdStrs = new Set(topicFilter.topicIds.map(String));
  const llm = requiredLlmFromQuery(sp);
  const raw = await clients.promptClient.prompts({
    country,
    llm,
    target: brandTarget(domain),
    searchType: resolveSearchType(domain),
    range: { limit: PROMPTS_RESPONSES_PROMPTS_SCAN_LIMIT, offset: 0 },
    order: { by: PROMPTS_REQUEST_ORDER_BY_ENUM.TOPIC_VOLUME },
  });
  let prompts = raw.prompts || [];
  if (promptQuery) {
    prompts = prompts.filter((p) => promptMatchesResponsesQuery(p.prompt, promptQuery));
  }
  if (topicIdStrs.size > 0) {
    prompts = prompts.filter((p) => topicIdStrs.has(String(p.topicId ?? '')));
  }
  const total = prompts.length;
  const page = prompts.slice(offset, offset + limit);
  // Single identity predicate, reused by both the relation-call guard and
  // `attempted[i]`, so the two cannot drift. `attempted[i]` records whether we
  // actually issued the per-prompt relation call: without it a skipped prompt
  // (missing identity → Promise.resolve(null)) is indistinguishable from a
  // relation call that fulfilled with a null value, which hides why a row has no
  // full response.
  const attempted = page.map(hasRelationIdentity);
  const settled = await Promise.allSettled(
    page.map((p) => {
      if (!hasRelationIdentity(p)) { return Promise.resolve(null); }
      const { promptHash, topicId } = p;
      const serpId = String(p.serpId ?? '');
      return clients.prRelationsClient.prompt({
        country, llm: p.llm || llm, promptHash, serpId, topicId,
      });
    }),
  );
  const relations = settled.map((s) => (s.status === 'fulfilled' ? s.value : null));
  const data = page.map((p, i) => {
    const rel = relations[i]?.value ?? null;
    // Per-item relation status so callers (e.g. claims_extraction) can tell a real
    // full response from a degraded one. `error` was previously swallowed silently.
    const relationStatus = relationStatusFor({ attempted: attempted[i], settled: settled[i] });
    // Response provenance. Preserves the exact legacy `response` value (nullish-coalesce
    // chain) while exposing whether it came from the full relation response or the
    // brief excerpt. LLMO-6585: claims must never be extracted from an excerpt that is
    // mistaken for the full answer, so the excerpt fallback is now explicit, not silent.
    const { response, responseSource, responseComplete } = deriveResponse(rel, p.briefResponse);
    return {
      prompt: p.prompt,
      promptHash: String(p.promptHash ?? ''),
      serpId: String(p.serpId ?? ''),
      topic: p.topicName,
      topicId: String(p.topicId ?? ''),
      engine: llmToEngine(p.llm || llm),
      response,
      responseExcerpt: p.briefResponse ?? '',
      responseSource,
      responseComplete,
      relationStatus,
      date: toIsoDate(rel?.date),
      citedPages: Array.isArray(rel?.sources) ? rel.sources : [],
      mentionedBrands: (rel?.mentionedBrands ?? []).map(mentionedBrandRestLabel).filter(Boolean),
      mentionedBrandsCount: num(p.mentionedBrandsCount),
      sourcesCount: num(p.sourcesCount),
    };
  });
  return {
    status: 200,
    body: {
      data, total, offset, limit,
    },
  };
}

export async function handlePromptsResponsesLatest(sp, clients) {
  const promptHash = sp.get('promptHash')?.trim();
  const serpId = sp.get('serpId')?.trim();
  const topicId = sp.get('topicId')?.trim();
  if (!promptHash || !serpId || !topicId) {
    return {
      status: 400,
      body: { error: 'missing_params', message: 'promptHash, serpId, and topicId are required' },
    };
  }
  const country = resolveCountryForFts(sp);
  const llm = requiredLlmFromQuery(sp);
  const raw = await clients.prRelationsClient.prompt({
    country, llm, promptHash, serpId, topicId,
  });
  const v = raw.value ?? null;
  if (!v) { return { status: 200, body: { data: null } }; }
  return {
    status: 200,
    body: {
      data: {
        prompt: v.prompt,
        engine: llmToEngine(llm),
        topicId,
        response: v.response,
        citedPages: Array.isArray(v.sources) ? v.sources : [],
        mentionedBrands: (v.mentionedBrands ?? []).map(mentionedBrandRestLabel).filter(Boolean),
        date: toIsoDate(v.date),
      },
    },
  };
}
