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

import { createElementsTransport } from '../elements/elements-transport.js';
import { createSeoMetadataClient } from './metadata-client.js';
import { SeoError, asUpstreamFailure } from './errors.js';
import { SEO_CONTAINER_ELEMENT_IDS } from './element-ids.js';
import {
  ELEMENT_MAX_RESPONSE_BYTES, HANDLER_BUDGET_MS, LEG_TIMEOUT_MS, SEO_PRODUCT,
} from './constants.js';

/**
 * @fileoverview The per-request session of the SEO surface: the two upstream clients (Users API
 * metadata, Semrush Elements) bound to one workspace and one IMS token, sharing one time budget.
 *
 * Time budget: the handler as a whole must answer before the API Gateway ceiling, so every
 * upstream call gets `min(20 s, 22 s - elapsedSinceHandlerStart)` and none is retried - a 429
 * included, which maps to `upstreamError`. A call that would start with no budget left fails as
 * a timeout without touching the network. Legs run in parallel, so the whole operation costs
 * about one leg.
 */

/**
 * @param {object} args
 * @param {object} args.env
 * @param {string} args.imsToken - IMS user bearer token (exchanged from the promise token).
 * @param {string} args.workspaceId - never exposed in a response.
 * @param {number} [args.startedAt] - handler start (epoch ms), the origin of the time budget.
 * @returns {{
 *   metadata: ReturnType<typeof createSeoMetadataClient>,
 *   elements: { fetch: (elementId: string, payload: object, options?: {
 *     maxResponseBytes?: number }) => Promise<any> },
 *   remainingMs: () => number,
 * }}
 */
export function createSeoSession({
  env, imsToken, workspaceId, startedAt = Date.now(),
}) {
  const remainingMs = () => HANDLER_BUDGET_MS - (Date.now() - startedAt);
  const callBudgetMs = () => {
    const budget = Math.min(LEG_TIMEOUT_MS, remainingMs());
    if (budget <= 0) {
      throw new SeoError(504, 'upstreamTimeout');
    }
    return budget;
  };

  const transport = createElementsTransport({
    env, imsToken, product: SEO_PRODUCT, maxRetries: 0,
  });
  const metadata = createSeoMetadataClient({
    env, imsToken, workspaceId, timeoutMs: callBudgetMs,
  });

  const elements = {
    /**
     * POSTs one element's payload. Never retried, never a container (a programming error: 500
     * `internalServerError`), the response body is bounded (`maxResponseBytes`, default
     * {@link ELEMENT_MAX_RESPONSE_BYTES}; the row tables pass their own larger bound) and the
     * workspace id is redacted from any error the transport raises. A call that gets no answer
     * at all (a network failure) is raised as a `SeoNetworkError`; a local fault is not.
     */
    async fetch(elementId, payload, { maxResponseBytes = ELEMENT_MAX_RESPONSE_BYTES } = {}) {
      if (SEO_CONTAINER_ELEMENT_IDS.has(elementId)) {
        throw new SeoError(500, 'internalServerError', undefined, {
          detail: `Element ${elementId} is a multiChart/multiTable container and cannot be called`,
        });
      }
      const timeoutMs = callBudgetMs();
      try {
        return await transport.fetchElement(workspaceId, elementId, payload, {
          timeoutMs,
          maxRetries: 0,
          maxResponseBytes,
          redactWorkspaceInErrors: true,
        });
      } catch (e) {
        // The transport raises typed errors for every HTTP answer; of what else rejects, only
        // the network failing (a rejected fetch, a body cut off) is an upstream failure like the
        // rest. Anything else is a bug of this service and stays what it is (a 500).
        throw asUpstreamFailure(e, { method: 'POST', elementId });
      }
    },
  };

  return { metadata, elements, remainingMs };
}
