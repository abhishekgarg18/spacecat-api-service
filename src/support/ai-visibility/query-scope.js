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

import { parse as parseDomain } from 'tldts';
import { AI_VISIBILITY_SCOPE, normalizeAiVisibilityTarget } from './grpc-utils.js';

export const SCOPED_ROUTES = new Set([
  '/brands/stats',
  '/brands/topics',
  '/brands/prompts',
  '/brands/cited-pages',
  '/brands/topic-opportunities',
  '/brands/top-brands',
  '/brands/source-opportunities',
  '/v1/brand/stats-by-llm',
  '/v1/brand/stats-by-country',
  '/v1/brand/top-brands',
  '/v1/topic/brand-topics',
  '/v1/topic/brand-topics-totals',
  '/v1/topic/brand-topics-export',
  '/v1/topic/gap-topics',
  '/v1/topic/gap-topics-totals',
  '/v1/topic/gap-topics-export',
  '/v1/prompt/brand-prompts',
  '/v1/prompt/brand-prompts-export',
  '/v1/prompt/gap-prompts',
  '/v1/prompt/gap-prompts-totals',
  '/v1/prompt/gap-prompts-export',
  '/v1/source/cited-pages',
  '/v1/source/cited-pages-totals',
  '/v1/source/cited-pages-export',
  '/v1/source/gap-source-domains',
  '/v1/source/gap-source-domains-totals',
  '/v1/source/gap-source-domains-export',
]);

export const UNSUPPORTED_SITE_ONLY_ROUTES = new Set([
  '/competitors/metrics',
  '/brands/competitors',
  '/v1/brand/competitors',
  '/v1/brand/competitors-stats',
  '/brands/cited-sources',
  '/v1/source/cited-sources',
  '/v1/source/cited-sources-totals',
  '/v1/source/cited-sources-export',
]);

function invalidRequest(message) {
  return { status: 400, body: { error: 'invalid_request', message } };
}

/**
 * Validate before initializing clients or dispatching a request. Missing scope
 * deliberately leaves historical handler validation untouched.
 * Unsupported handlers also guard direct invocation without the controller.
 */
export function validateAiVisibilityQuery(sp, route) {
  if (!sp.has('scope')) {
    return null;
  }
  if (sp.getAll('scope').length > 1) {
    return invalidRequest('scope must be supplied at most once');
  }
  if (!SCOPED_ROUTES.has(route) && !UNSUPPORTED_SITE_ONLY_ROUTES.has(route)) {
    return invalidRequest('scope is not supported on this endpoint.');
  }
  const scope = sp.get('scope');
  if (scope !== AI_VISIBILITY_SCOPE.DOMAIN && scope !== AI_VISIBILITY_SCOPE.SITE_ONLY) {
    return invalidRequest('scope must be one of: domain, site-only');
  }
  const domain = normalizeAiVisibilityTarget(sp.get('domain'));
  const parsed = parseDomain(domain);
  if (!domain || domain.includes('/') || domain.endsWith('.') || !parsed.isIcann
    || !parsed.domain || (parsed.subdomain && parsed.subdomain !== 'www')) {
    return invalidRequest('explicit scope requires an apex domain or its www alias without a path');
  }
  if (scope === AI_VISIBILITY_SCOPE.SITE_ONLY && UNSUPPORTED_SITE_ONLY_ROUTES.has(route)) {
    return {
      status: 400,
      body: {
        error: 'unsupported_target',
        message: 'This endpoint does not support scope=site-only.',
      },
    };
  }
  return null;
}
