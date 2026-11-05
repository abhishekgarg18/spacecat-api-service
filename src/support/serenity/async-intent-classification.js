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

import { createIntentClassifier, classifyIntents } from '../intent-classifier.js';
import {
  BACKGROUND_PER_CALL_MS,
  SERENITY_BACKGROUND_INTENT_CATEGORY_SPEC,
} from './intent-taxonomy.js';

// Classify concurrency, matching the sync write-path's `CLASSIFY_CONCURRENCY`
// (a local constant here too, for the same reason: importing it would create a
// circular import back through `./intent-classification.js` -> `./handlers/prompts.js`).
const CLASSIFY_CONCURRENCY = 8;

// Bounded LLM-level retry ("retrying with backoff" per serenity-docs#33) —
// distinct from the job-level "one re-enqueue" the handler does for whatever is
// still unresolved after this exhausts. 5 rounds keeps a genuinely-down LLM from
// looping the worker indefinitely inside a single invocation.
const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 500;
const BACKOFF_CAP_MS = 8000;

/**
 * Exponential backoff delay (ms) for retry attempt `attempt` (1-indexed),
 * capped so a long run of failures does not stall the worker indefinitely
 * between rounds.
 *
 * @param {number} attempt - 1-indexed attempt number just completed.
 * @returns {number}
 */
function backoffDelayMs(attempt) {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * (2 ** (attempt - 1)));
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Retries background classification within the caller's finite absolute deadline.
 * Admitted classifier wrappers are drained; underlying Azure requests are not aborted.
 *
 * @param {string[]} texts - prompt texts to classify (deduplicated internally).
 * @param {object} [options]
 * @param {object} [options.env] - environment (Azure OpenAI creds).
 * @param {object} [options.log] - logger.
 * @param {number} [options.deadline] - required absolute epoch deadline in milliseconds.
 * @param {number} [options.maxAttempts] - positive integer rounds, capped at five.
 * @returns {Promise<Map<string, string|null>>} completed outcomes: an intent on success,
 *   null after an unsuccessful attempt (or unavailable configuration). Valid texts
 *   deferred solely for lack of time have no entry. The returned snapshot never changes.
 * @throws {TypeError} if deadline is missing/non-finite or maxAttempts is invalid.
 */
export async function classifyPromptIntentsUnbounded(texts, {
  env, log = console, deadline, maxAttempts = MAX_ATTEMPTS,
} = {}) {
  if (typeof deadline !== 'number' || !Number.isFinite(deadline)) {
    throw new TypeError('a finite absolute deadline is required for background intent classification');
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts <= 0) {
    throw new TypeError('maxAttempts must be a positive integer');
  }
  const safeEnv = env || {};
  const safeLog = log || console;
  const unique = [...new Set((texts || []).filter((t) => typeof t === 'string' && t.trim().length > 0))];
  const result = new Map();
  const admissionDeadline = deadline - BACKGROUND_PER_CALL_MS;
  if (unique.length === 0 || Date.now() >= admissionDeadline) {
    return result;
  }

  const classify = createIntentClassifier(
    { env: safeEnv, log: safeLog },
    SERENITY_BACKGROUND_INTENT_CATEGORY_SPEC,
  );
  if (typeof classify !== 'function') {
    unique.forEach((t) => result.set(t, null));
    safeLog?.warn?.('serenity async intent classification: Azure OpenAI is not configured; leaving prompts unclassified for a later retry');
    return result;
  }

  const attemptLimit = Math.min(maxAttempts, MAX_ATTEMPTS);
  const unexpectedFailures = { count: 0 };
  let pending = unique;
  for (let attempt = 1; attempt <= attemptLimit && pending.length > 0; attempt += 1) {
    const timeoutMs = admissionDeadline - Date.now();
    if (timeoutMs <= 0) {
      break;
    }

    /** @type {Promise<string|null>[]} */
    const admitted = [];
    /** @type {(text: string) => Promise<string|null>} */
    const classifyAdmitted = async (text) => {
      if (Date.now() >= admissionDeadline) {
        return null;
      }
      const work = (async () => {
        let value;
        try {
          value = await classify(text);
        } catch {
          unexpectedFailures.count += 1;
          value = null;
        }
        result.set(text, value);
        return value;
      })();
      admitted.push(work);
      return work;
    };
    // The shared batch map can contain unadmitted nulls and mutate after its cap expires.
    // eslint-disable-next-line no-await-in-loop
    await classifyIntents(classifyAdmitted, pending, {
      maxConcurrency: CLASSIFY_CONCURRENCY,
      timeoutMs,
    });
    // eslint-disable-next-line no-await-in-loop
    await Promise.all(admitted);
    pending = pending.filter((text) => !result.get(text));
    if (pending.length > 0 && attempt < attemptLimit) {
      const delayMs = backoffDelayMs(attempt);
      if (Date.now() + delayMs >= admissionDeadline) {
        break;
      }
      safeLog?.info?.('serenity async intent classification: retrying still-unresolved prompts', {
        attempt, remaining: pending.length,
      });
      // eslint-disable-next-line no-await-in-loop
      await sleep(delayMs);
    }
  }

  if (unexpectedFailures.count > 0) {
    safeLog?.warn?.(
      'serenity async intent classification: unexpected classifier failures',
      unexpectedFailures,
    );
  }
  if (pending.length > 0) {
    safeLog?.info?.('serenity async intent classification: leaving unresolved prompts for a follow-up job', {
      count: pending.length,
      deferred: pending.filter((text) => !result.has(text)).length,
    });
  }

  return new Map(result);
}
