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
 * Client for the ABV text embedder side Lambda (`src/abv-text-embedder/`).
 *
 * Every call has a hard timeout. A cold embedder container needs about 2-3 s to load its model,
 * so a search gives up after {@link SEARCH_TIMEOUT_MS} and the caller shows no suggestion
 * instead of delaying the chat; saving uses the longer {@link INDEX_TIMEOUT_MS} and leaves a
 * missing vector to the re-embed job (design doc `products/abv/abv-customer-recipes.md`, 3.3).
 * An aborted call still finishes inside the Lambda, so the container is warm for the next one.
 *
 * Every failure is an {@link EmbedderError} with a `code`; callers treat any of them as
 * "no vector". The texts are never logged or put into an error message.
 */

import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

/** Env var that overrides the function to invoke (name, name:alias or ARN). */
export const EMBEDDER_FUNCTION_ENV = 'ABV_TEXT_EMBEDDER_FUNCTION';
export const DEFAULT_EMBEDDER_FUNCTION = 'spacecat-services--abv-text-embedder:latest';

/** Timeout for embedding a search query: the chat must not wait for a cold start. */
export const SEARCH_TIMEOUT_MS = 1500;

/** Timeout for embedding texts that are saved: enough for a cold start, a job repairs the rest. */
export const INDEX_TIMEOUT_MS = 10000;

export const EXPECTED_DIMENSIONS = 384;

export class EmbedderError extends Error {
  /**
   * @param {'timeout' | 'invoke-failed' | 'invalid-input' | 'embedder-unavailable'
   *   | 'self-test-failed' | 'bad-response'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'EmbedderError';
    this.code = code;
  }
}

/**
 * Decodes the invoke payload. The Lambda adapter returns the body either as JSON or, when the
 * content type carries a charset, as a JSON-encoded string of that JSON.
 * @param {Uint8Array | undefined} payload
 * @returns {any}
 */
export function decodePayload(payload) {
  const raw = payload ? Buffer.from(payload).toString('utf8') : '';
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
  } catch {
    throw new EmbedderError('bad-response', 'the embedder returned a payload that is not JSON');
  }
}

/**
 * @typedef {object} EmbedResult
 * @property {number[][]} vectors one vector per input text, in order
 * @property {string} model the model tag of the vector space
 * @property {number} durationMs round trip of the invoke
 */

/**
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   lambdaClient?: { send: (command: any, options?: any) => Promise<any> },
 * }} [options]
 */
export function createEmbedderClient({ env = {}, lambdaClient } = {}) {
  const functionName = env[EMBEDDER_FUNCTION_ENV] || DEFAULT_EMBEDDER_FUNCTION;
  /** @type {{ send: (command: any, options?: any) => Promise<any> } | undefined} */
  let client = lambdaClient;
  const getClient = () => {
    if (!client) {
      client = new LambdaClient({ region: env.AWS_REGION || 'us-east-1' });
    }
    return client;
  };

  /**
   * Embeds texts into vectors.
   * @param {string[]} texts
   * @param {{ timeoutMs?: number }} [options]
   * @returns {Promise<EmbedResult>}
   */
  async function embed(texts, { timeoutMs = SEARCH_TIMEOUT_MS } = {}) {
    const started = Date.now();
    const abortSignal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await getClient().send(new InvokeCommand({
        FunctionName: functionName,
        Payload: Buffer.from(JSON.stringify({ texts })),
      }), { abortSignal });
    } catch (e) {
      const name = /** @type {{ name?: string }} */ (e)?.name;
      if (abortSignal.aborted) {
        throw new EmbedderError('timeout', `the embedder did not answer within ${timeoutMs} ms`);
      }
      throw new EmbedderError('invoke-failed', `invoking the embedder failed: ${name || 'unknown error'}`);
    }
    if (response.FunctionError) {
      throw new EmbedderError('invoke-failed', `the embedder failed: ${response.FunctionError}`);
    }

    const body = decodePayload(response.Payload);
    if (body?.ok !== true) {
      const code = body?.error === 'invalid-input' ? 'invalid-input' : 'embedder-unavailable';
      throw new EmbedderError(code, String(body?.message || 'the embedder refused the request'));
    }
    if (body.selfTest?.ok !== true) {
      throw new EmbedderError('self-test-failed', 'the embedder self-test failed: its vectors are not comparable');
    }
    const { vectors } = body;
    if (!Array.isArray(vectors) || vectors.length !== texts.length
      || vectors.some((v) => !Array.isArray(v) || v.length !== EXPECTED_DIMENSIONS)) {
      throw new EmbedderError('bad-response', 'the embedder returned vectors of the wrong number or size');
    }
    return { vectors, model: String(body.model), durationMs: Date.now() - started };
  }

  return { embed, functionName };
}
