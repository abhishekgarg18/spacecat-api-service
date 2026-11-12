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

/**
 * ABV text embedder: a side Lambda of this repository that turns texts into
 * 384-dim vectors (design: mysticat-architecture `products/abv/abv-customer-recipes.md`, 3.3).
 *
 * Invoked directly by the API (AWS Lambda Invoke, IAM only, no HTTP route):
 *   request  `{ "texts": ["...", ...] }`
 *   response `{ "ok": true, "model": "...", "dims": 384,
 *              "selfTest": { "ok": true, "similarity": 1 },
 *              "vectors": [[...384 numbers], ...] }`
 *   error    `{ "ok": false, "error": "invalid-input" | "embedder-unavailable", "message": "..." }`
 * A direct invoke gets the body only, without a status code, so `ok` and `error` are in the body.
 *
 * Warm-up: `{ "warmup": true }` or an EventBridge scheduled event loads the model (if this
 * container has not yet) and answers `{ "ok": true, "warmup": true, "model", "selfTest" }`
 * without embedding anything. A cold container needs about 2-3 s to load the model, so a
 * schedule keeps one container warm and callers time out instead of waiting (design doc, 3.3).
 *
 * It has no state, stores nothing, holds no tokens and never calls SpaceCat. It never logs the
 * texts, only counts, lengths and timings.
 */

import * as helixWrapPkg from '@adobe/helix-shared-wrap';
import { helixStatus } from '@adobe/helix-status';
import { logWrapper } from '@adobe-aem-sites/spacecat-shared-utils';
import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';

import { cosine, createEmbedder } from './embedder.js';
import { DIMENSIONS, MODEL_TAG } from './model.js';
import { SELF_TEST_TEXT, SELF_TEST_VECTOR_B64 } from './self-test.js';

// Same declaration-gap workaround as `src/serenity-market-probe/index.js`.
const { default: wrap } = /** @type {{ default: (fn: Function) => { with: Function } }} */ (
  /** @type {unknown} */ (helixWrapPkg)
);

const LOG_PREFIX = '[abv-text-embedder]';

/** At most this many texts per call (the re-embed job works in batches of 50). */
export const MAX_TEXTS = 50;

/** At most this many characters per text. The model reads at most 512 tokens anyway. */
export const MAX_TEXT_CHARS = 8000;

/** A self-test similarity below this marks the runtime as producing different numbers. */
export const SELF_TEST_MIN_SIMILARITY = 0.99;

/**
 * Decodes a little-endian float32 vector from base64.
 * @param {string} b64
 * @returns {Float32Array}
 */
export function decodeVector(b64) {
  const bytes = Buffer.from(b64, 'base64');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = bytes.byteLength / 4;
  return Float32Array.from({ length }, (_, i) => view.getFloat32(i * 4, true));
}

/**
 * Checks the request payload.
 * @param {unknown} payload
 * @returns {{ texts: string[] } | { error: string }}
 */
export function validatePayload(payload) {
  const texts = /** @type {{ texts?: unknown } | null} */ (payload)?.texts;
  if (!Array.isArray(texts) || texts.length === 0) {
    return { error: 'texts must be a non-empty array' };
  }
  if (texts.length > MAX_TEXTS) {
    return { error: `at most ${MAX_TEXTS} texts per call` };
  }
  for (const [i, text] of texts.entries()) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      return { error: `texts[${i}] must be a non-empty string` };
    }
    if (text.length > MAX_TEXT_CHARS) {
      return { error: `texts[${i}] is longer than ${MAX_TEXT_CHARS} characters` };
    }
  }
  return { texts: /** @type {string[]} */ (texts) };
}

/**
 * Whether the payload is a warm-up ping: an explicit `{ warmup: true }` or an EventBridge
 * scheduled event.
 * @param {unknown} payload
 * @returns {boolean}
 */
export function isWarmup(payload) {
  const p = /** @type {Record<string, unknown> | null} */ (payload);
  return p?.warmup === true
    || (p?.source === 'aws.events' && p?.['detail-type'] === 'Scheduled Event');
}

/**
 * The payload: the raw Lambda event for a direct invoke, the JSON body otherwise (local runs).
 * @param {Request} request
 * @param {{ invocation?: { event?: Record<string, unknown> } }} context
 * @returns {Promise<unknown>}
 */
async function readPayload(request, context) {
  const event = context.invocation?.event;
  if (event && !event.requestContext) {
    return event;
  }
  try {
    return await request.json();
  } catch {
    return null;
  }
}

/**
 * @param {string} error
 * @param {string} message
 * @param {number} status
 */
const failure = (error, message, status) => createResponse({ ok: false, error, message }, status);

/**
 * Builds the request handler. The embedder and its self-test result are created once per
 * process (one Lambda container) and reused by later invocations.
 * @param {{ loadEmbedder?: () => Promise<import('./embedder.js').Embedder> }} [deps]
 */
export function createRun({ loadEmbedder = () => createEmbedder() } = {}) {
  /**
   * @type {Promise<{
   *   embedder: import('./embedder.js').Embedder,
   *   selfTest: { ok: boolean, similarity: number },
   *   loadMs: number,
   * }> | null}
   */
  let ready = null;

  const init = async () => {
    const started = Date.now();
    const embedder = await loadEmbedder();
    const actual = await embedder.embed(SELF_TEST_TEXT);
    const similarity = cosine(actual, decodeVector(SELF_TEST_VECTOR_B64));
    const selfTest = { ok: similarity >= SELF_TEST_MIN_SIMILARITY, similarity };
    return { embedder, selfTest, loadMs: Date.now() - started };
  };

  /**
   * The loaded embedder, or null when loading failed (logged; the next call tries again).
   * @param {any} log
   */
  const ensureReady = async (log) => {
    try {
      if (!ready) {
        ready = init().then((s) => {
          const level = s.selfTest.ok ? 'info' : 'error';
          log[level](`${LOG_PREFIX} loaded model=${MODEL_TAG} loadMs=${s.loadMs} selfTestOk=${s.selfTest.ok} similarity=${s.selfTest.similarity}`);
          return s;
        });
      }
      return await ready;
    } catch (e) {
      ready = null;
      log.error(`${LOG_PREFIX} model load failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  };

  const unavailable = () => failure('embedder-unavailable', 'the embedding model could not be loaded', 503);

  /**
   * @param {Request} request
   * @param {any} context
   */
  return async function run(request, context) {
    const { log } = context;
    const payload = await readPayload(request, context);

    if (isWarmup(payload)) {
      const wasWarm = ready !== null;
      const state = await ensureReady(log);
      if (!state) {
        return unavailable();
      }
      log.info(`${LOG_PREFIX} warmup wasWarm=${wasWarm}`);
      return createResponse({
        ok: true, warmup: true, model: MODEL_TAG, selfTest: state.selfTest,
      });
    }

    const checked = validatePayload(payload);
    if ('error' in checked) {
      log.warn(`${LOG_PREFIX} invalid input: ${checked.error}`);
      return failure('invalid-input', checked.error, 400);
    }

    const state = await ensureReady(log);
    if (!state) {
      return unavailable();
    }

    const started = Date.now();
    const vectors = [];
    try {
      for (const text of checked.texts) {
        // eslint-disable-next-line no-await-in-loop -- one WASM thread, texts run one after another
        vectors.push(Array.from(await state.embedder.embed(text)));
      }
    } catch (e) {
      // No partial result, and no text or text-derived detail in the log.
      log.error(`${LOG_PREFIX} embedding failed: ${e?.name || 'Error'}`);
      return unavailable();
    }
    const chars = checked.texts.reduce((sum, t) => sum + t.length, 0);
    log.info(`${LOG_PREFIX} embedded texts=${checked.texts.length} chars=${chars} ms=${Date.now() - started}`);

    return createResponse({
      ok: true,
      model: MODEL_TAG,
      dims: DIMENSIONS,
      selfTest: state.selfTest,
      vectors,
    });
  };
}

export const run = createRun();

export const main = wrap(run)
  .with(logWrapper)
  .with(helixStatus);
