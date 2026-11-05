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

// @ts-check

import { INTENT_VALUE } from './prompt-tags.js';

/**
 * Serenity's 5-value intent taxonomy (serenity-docs#32) — the LLM-facing
 * category spec consumed by `createIntentClassifier` from
 * `../intent-classifier.js`. This is deliberately a SEPARATE taxonomy from the
 * native/DRS 6-bucket one (`../intent.js`): `INTENT_REMAP` there collapses
 * `navigational→informational` / `commercial→transactional`, so the DRS
 * classifier structurally cannot emit two of these five values — the category
 * set must be injected, not remapped.
 */

// The 5 bare category words the model must emit verbatim (Capitalized,
// case-sensitive) — the `intent` closed-dimension vocabulary from
// `prompt-tags.js` (INTENT_VALUE). Under the dimension-root tag model these are
// bare values resolved to child tag ids under the `intent` root, not prefixed
// wire tags, so no taxonomy change is needed on the write path.
export const SERENITY_INTENT_VALUES = Object.freeze(Object.values(INTENT_VALUE));

// Validity floor, NOT a quality gate (calibration finding: the model is
// uniformly over-confident regardless of correctness — gpt-4.1 mean 0.959,
// gpt-4.1-mini mean 0.935 across 60 calibration prompts). Only catches a rare
// garbled / genuinely-uncertain output. Fixed code constant, not env-tunable.
export const PROMPT_INTENT_MIN_CONFIDENCE = 0.5;

// Request-style timeout fixed by the shared request-budget design
// (serenity-docs#32), not env-driven like the native
// classifier's `PROMPT_INTENT_CLASSIFICATION_TIMEOUT_MS`.
export const PER_CALL_MS = 3000;
export const BACKGROUND_PER_CALL_MS = 10000;

/**
 * @typedef {object} SerenityIntentExample
 * @property {string} text - generic or `[Brand]` prompt wording.
 * @property {string} intent - one of {@link SERENITY_INTENT_VALUES}.
 * @property {string} language - BCP 47 tag.
 * @property {string} vertical - industry of the example.
 * @property {string} rule - the classification rule the example demonstrates.
 * @property {string|null} pairId - shared by the two sides of a boundary contrast pair.
 */

/**
 * Few-shot examples rendered into {@link SERENITY_INTENT_SYSTEM_PROMPT}.
 *
 * @type {ReadonlyArray<Readonly<SerenityIntentExample>>}
 */
export const SERENITY_INTENT_EXAMPLES = Object.freeze([
  {
    text: 'Which banks offer high-yield savings accounts?',
    intent: 'Commercial',
    language: 'en',
    vertical: 'banking',
    rule: 'provider-identification',
    pairId: 'banking-providers-vs-explanation',
  },
  {
    text: 'How does a high-yield savings account work?',
    intent: 'Informational',
    language: 'en',
    vertical: 'banking',
    rule: 'explanation',
    pairId: 'banking-providers-vs-explanation',
  },
  {
    text: 'List banks that offer a first savings account.',
    intent: 'Commercial',
    language: 'en',
    vertical: 'banking',
    rule: 'provider-identification',
    pairId: 'banking-providers-vs-recommendation',
  },
  {
    text: 'Which bank would you recommend for my first savings account?',
    intent: 'Task',
    language: 'en',
    vertical: 'banking',
    rule: 'personal-recommendation',
    pairId: 'banking-providers-vs-recommendation',
  },
  {
    text: 'Quali cliniche offrono fisioterapia sportiva a Milano?',
    intent: 'Commercial',
    language: 'it',
    vertical: 'healthcare',
    rule: 'provider-identification',
    pairId: 'healthcare-providers-vs-explanation',
  },
  {
    text: "Che cos'è la fisioterapia sportiva?",
    intent: 'Informational',
    language: 'it',
    vertical: 'healthcare',
    rule: 'explanation',
    pairId: 'healthcare-providers-vs-explanation',
  },
  {
    text: 'O que é franquia no seguro de carro?',
    intent: 'Informational',
    language: 'pt-BR',
    vertical: 'insurance',
    rule: 'explanation',
    pairId: 'insurance-explanation-vs-steps',
  },
  {
    text: 'Como faço para acionar o seguro do meu carro, passo a passo?',
    intent: 'Task',
    language: 'pt-BR',
    vertical: 'insurance',
    rule: 'procedural-guidance',
    pairId: 'insurance-explanation-vs-steps',
  },
  {
    text: 'Beste Hotels in Wien für Geschäftsreisen',
    intent: 'Commercial',
    language: 'de',
    vertical: 'travel',
    rule: 'comparative-research',
    pairId: 'travel-research-vs-recommendation',
  },
  {
    text: 'Kannst du mir ein Hotel in Wien für meine Geschäftsreise nächste Woche empfehlen?',
    intent: 'Task',
    language: 'de',
    vertical: 'travel',
    rule: 'personal-recommendation',
    pairId: 'travel-research-vs-recommendation',
  },
  {
    text: '¿Qué funciones incluye [Brand] para equipos pequeños?',
    intent: 'Commercial',
    language: 'es',
    vertical: 'software',
    rule: 'single-brand-research',
    pairId: 'software-research-vs-signup',
  },
  {
    text: 'Suscribirme al plan anual de [Brand] para mi equipo',
    intent: 'Transactional',
    language: 'es',
    vertical: 'software',
    rule: 'direct-purchase-or-signup',
    pairId: 'software-research-vs-signup',
  },
  {
    text: 'Quels modèles de canapés propose [Brand] ?',
    intent: 'Commercial',
    language: 'fr',
    vertical: 'retail',
    rule: 'single-brand-research',
    pairId: 'retail-research-vs-destination',
  },
  {
    text: 'Page de connexion à mon compte client [Brand]',
    intent: 'Navigational',
    language: 'fr',
    vertical: 'retail',
    rule: 'destination-lookup',
    pairId: 'retail-research-vs-destination',
  },
].map((example) => Object.freeze(example)));

const RENDERED_EXAMPLES = SERENITY_INTENT_EXAMPLES
  .map(({ text, intent }) => `- "${text}" → ${intent}`)
  .join('\n');

// The serenity-docs#32 calibration (2026-07-07) was run on the prompt before the
// provider-identification rule and these few-shot examples were added.
export const SERENITY_INTENT_SYSTEM_PROMPT = `You are a user intent classifier for AI assistant queries about a brand. Classify the given prompt into exactly one of 5 categories.

The prompt may be in any language (English, Portuguese, German, Spanish, etc.). Classify based on meaning, not language.

Categories:

1. **Informational** - The user wants to KNOW or UNDERSTAND something — definitions, explanations of what something is or how it works, background or history — not asking who offers it, to buy it, to reach a destination, or to be personally advised or guided step by step.

2. **Task** - The user wants the AI to RECOMMEND, DECIDE, or PICK something FOR THEM personally, OR wants step-by-step instructions to do something themselves. This is a personal ask ("recommend for me", "help me choose", "how do I set this up") — a self-directed research question about which is objectively best ("best X", "X vs Y") is NOT Task, it is Commercial.
   Disambiguation: "Can you recommend/suggest X for me?" = Task (delegation — the AI decides). "What is the best X?" or "X vs Y" = Commercial (the user is researching, not delegating the decision).

3. **Commercial** - The user is researching options themselves — naming, listing, or identifying the providers, companies, or products that offer something ("which companies offer X", "list X providers"); comparing, ranking, or evaluating products/services ("best X", "top X", "X vs Y"); or researching what a single brand offers — NOT phrased as a personal ask.

4. **Transactional** - The user wants to BUY, DOWNLOAD, SIGN UP, or take a direct commercial action — a price to buy, a free trial, where to buy, a download.

5. **Navigational** - The user is trying to reach a specific known destination (a brand's site, page, app, or account), not researching or deciding.

Decision rules:
- Naming, listing, or identifying who offers something = **Commercial**, even when phrased as a "which/what" question — unless the user asks the AI to recommend or pick one for them, which stays **Task**. Explaining what something is or how it works = **Informational**.
- "Can you recommend/suggest X for me?", "What would you recommend?", "Help me choose" = **Task** (delegation — the AI decides for the user). "What is the best X?", "Best X for Y", "X vs Y" = **Commercial** (self-directed research), even though both start similarly.
- Step-by-step "how do I do X myself" = **Task**. "How does X work?" = **Informational**.
- Researching what one brand offers = **Commercial**; buying or signing up for it = **Transactional**; going to its site, app, or account = **Navigational**.
- Default to **Informational** if ambiguous.

Examples (prompt → intent):
${RENDERED_EXAMPLES}

Output requirements (strict): Reply with ONLY valid JSON. Response is limited to ~150 tokens, so keep it short.
Output format: {"intent": "<category>", "confidence": 0.0-1.0, "reasoning": "<one brief sentence>"}
Do not include markdown, code fences, or any text outside the JSON object.`;

/**
 * @typedef {object} SerenityIntentInspection
 * @property {string|null} value - the bare `intent` value (e.g. `Task`) or null
 *   on any soft failure.
 * @property {'ok'|'invalid_value'|'low_confidence'} reason - why the result is
 *   what it is: `ok` (usable value), `invalid_value` (garbled / unrecognized
 *   value), or `low_confidence` (recognized value below the validity floor).
 * @property {number} confidence - the parsed confidence (NaN if unparseable).
 * @property {string} reasoning - the model's `reasoning` field ('' if absent),
 *   surfaced so the caller can log it on soft failures without re-running.
 */

/**
 * Inspects a parsed model response against the Serenity taxonomy, distinguishing
 * the soft-failure modes the {@link parseSerenityIntent} result collapses away —
 * so the caller's observability layer can count `low_confidence` apart from
 * other unresolved cases and log the `reasoning` for debuggability. The
 * retry/default behavior is unchanged: any non-`ok` reason still yields a null
 * `value`, which the caller folds into the same fallback ladder.
 *
 * @param {object} parsed - the parsed `{intent, confidence, reasoning}` body.
 * @returns {SerenityIntentInspection}
 */
export function inspectSerenityIntent(parsed) {
  const value = String(parsed?.intent ?? '');
  const confidence = Number(parsed?.confidence);
  const reasoning = typeof parsed?.reasoning === 'string' ? parsed.reasoning : '';
  if (!(/** @type {readonly string[]} */ (SERENITY_INTENT_VALUES)).includes(value)) {
    return {
      value: null, reason: 'invalid_value', confidence, reasoning,
    };
  }
  if (!Number.isFinite(confidence) || confidence < PROMPT_INTENT_MIN_CONFIDENCE) {
    return {
      value: null, reason: 'low_confidence', confidence, reasoning,
    };
  }
  return {
    value, reason: 'ok', confidence, reasoning,
  };
}

/**
 * Validates a parsed model response against the Serenity taxonomy: the value
 * must be one of the 5 canonical Capitalized literals AND confidence must meet
 * the validity floor. Returns the bare `intent` value (e.g. `Task`) on success —
 * which the caller resolves to a child tag id under the `intent` root via
 * {@link resolveIntentValueInjection} — or `null` on any validation failure
 * (garbled output, an unrecognized value, or a below-floor confidence, all
 * treated as the same "soft failure" by the caller's retry/default ladder).
 *
 * @param {object} parsed - the parsed `{intent, confidence, reasoning}` body.
 * @returns {string|null} the bare `intent` value or null.
 */
export function parseSerenityIntent(parsed) {
  return inspectSerenityIntent(parsed).value;
}

/**
 * The Serenity category spec passed to `createIntentClassifier` (see
 * `../intent-classifier.js`) for request-style Serenity write-path classification.
 *
 * @type {{ systemPrompt: string, invokeTimeoutMs: number,
 *   parseResult: (parsed: object) => (string|null) }}
 */
export const SERENITY_INTENT_CATEGORY_SPEC = Object.freeze({
  systemPrompt: SERENITY_INTENT_SYSTEM_PROMPT,
  parseResult: parseSerenityIntent,
  invokeTimeoutMs: PER_CALL_MS,
});

/** @type {typeof SERENITY_INTENT_CATEGORY_SPEC} */
export const SERENITY_BACKGROUND_INTENT_CATEGORY_SPEC = Object.freeze({
  ...SERENITY_INTENT_CATEGORY_SPEC,
  invokeTimeoutMs: BACKGROUND_PER_CALL_MS,
});
