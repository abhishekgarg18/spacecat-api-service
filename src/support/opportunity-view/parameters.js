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

import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { isValidLocale } from '../../utils/validations.js';
import { pageKey } from './page-key.js';

const AGENTIC = ['period', 'agentType', 'userAgent', 'category', 'country'];
const CITATIONS = ['platform', 'category', 'region', 'channel', 'citationWindow'];
/*
 * Prerender only. `excludeAiSummary` opts out of the one heavy row field: the largest prerender
 * views exceed the 6 MB Lambda response limit with it (LLMO-8459). `mode` selects a lighter body
 * (LLMO-8464): `summary` for the list cards, `ai-summary-matches` (with `aiSummaryContains`) for
 * the page's free-text search over the summaries the lean view leaves out. See "Prerender: modes"
 * in CONTRACT.md.
 */
const PRERENDER = ['excludeAiSummary', 'mode', 'aiSummaryContains'];
const PARAMETERS = new Set(['locale', 'storeView', ...AGENTIC, ...CITATIONS, ...PRERENDER]);

/** `mode`: the complete view (the default), its summary only, or the summary-search matches. */
export const VIEW_MODES = Object.freeze(['full', 'summary', 'ai-summary-matches']);

/** The longest `aiSummaryContains` accepted (the longest stored summary in prod: 2,804). */
export const AI_SUMMARY_CONTAINS_MAX_LENGTH = 512;
const PLATFORMS = new Set([
  'all', 'openai', 'chatgpt', 'google-ai-overview', 'google-ai-mode',
  'gemini', 'perplexity', 'copilot',
]);
/** Parameters that are a single selection for every family that accepts them. */
const SCALARS = new Set([
  'locale', 'storeView', 'platform', 'channel', 'citationWindow', 'excludeAiSummary',
  'mode', 'aiSummaryContains',
]);
const CITATION_WINDOW = 'last-4-weeks';
/** The two literal values a boolean flag accepts; anything else is a 400, not a guess. */
const BOOLEANS = new Set(['true', 'false']);

function invalid(parameter, subject = 'view') {
  const error = new Error(`Invalid opportunity ${subject} parameter: ${parameter}`);
  error.status = 400;
  // The marker the handler requires before echoing a message: a `status` alone is not proof the
  // error came from this module, and an upstream client's 400 must not reach the caller verbatim.
  error.parameter = parameter;
  return error;
}

export function readViewQuery(data) {
  if (data === null || data === undefined) {
    return {};
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw invalid('query');
  }
  const query = {};
  Object.entries(data).forEach(([key, value]) => {
    if (!PARAMETERS.has(key)) {
      throw invalid(key);
    }
    const values = Array.isArray(value) ? value : [value];
    if (!values.length || !Array.from(values).every((item) => (
      typeof item === 'string' && item.trim().length > 0
    ))) {
      throw invalid(key);
    }
    if (key === 'locale' && (typeof value !== 'string' || !isValidLocale(value))) {
      throw invalid(key);
    }
    // Value domains that do not depend on the opportunity type are checked here, before any read:
    // a parameter whose value could never be valid for any family is rejected without a lookup.
    if (SCALARS.has(key) && typeof value !== 'string') {
      throw invalid(key);
    }
    if (key === 'platform' && !PLATFORMS.has(value)) {
      throw invalid(key);
    }
    if (key === 'citationWindow' && value !== CITATION_WINDOW) {
      throw invalid(key);
    }
    if (key === 'excludeAiSummary' && !BOOLEANS.has(value)) {
      throw invalid(key);
    }
    if (key === 'mode' && !VIEW_MODES.includes(value)) {
      throw invalid(key);
    }
    // Counted in code points, as the OpenAPI `maxLength` counts them, not UTF-16 code units.
    if (key === 'aiSummaryContains' && [...value].length > AI_SUMMARY_CONTAINS_MAX_LENGTH) {
      throw invalid(key);
    }
    query[key] = Array.isArray(value) ? [...value] : value;
  });
  // The search text and its mode come together: a text without the mode would be ignored, and the
  // mode without a text has nothing to match.
  if ((query.aiSummaryContains !== undefined) !== (query.mode === 'ai-summary-matches')) {
    throw invalid('aiSummaryContains');
  }
  return query;
}

/*
 * The opportunity index takes three query keys. The grammar is closed on purpose: `locale` (the
 * index does not localize), the raw routes' `site_id` alias and every unknown key are rejected, and
 * so is a repeated or blank value, so a typo is a 400 instead of an unfiltered answer.
 */
const INDEX_PARAMETERS = new Set(['siteId', 'mode', 'pageUrl']);

/** `mode`: `records` (the default, unchanged) or `cards` (the Opportunities page's cards). */
export const INDEX_MODES = Object.freeze(['records', 'cards']);

/** The longest `pageUrl` accepted, as for the URL lookup routes (`MAX_URL_LENGTH`). */
export const PAGE_URL_MAX_LENGTH = 2048;

// A control character is never part of a URL; a value carrying one is rejected, not cleaned.
// eslint-disable-next-line no-control-regex -- control-character range is intentional here
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * An absolute http(s) URL of at most PAGE_URL_MAX_LENGTH characters, without control codes and
 * without a user name or password (credentials do not belong in a query string or an access log).
 */
function isPageUrl(value) {
  if (value.length > PAGE_URL_MAX_LENGTH || CONTROL_CHARACTERS.test(value)
    || !/^https?:\/\//i.test(value)) {
    return false;
  }
  try {
    const url = new URL(value);
    // A guard, not a separate rule: with today's `pageKey` every URL that passes the checks above
    // has a key. It keeps the two from drifting apart, so the filter never answers a confirmed
    // empty list for a URL it cannot match.
    return ['http:', 'https:'].includes(url.protocol) && url.username === '' && url.password === ''
      && pageKey(value, null) !== null;
  } catch {
    return false;
  }
}

/**
 * Validates the query of `GET /org/:spaceCatId/brands/:brandId/opportunity-views`.
 *
 * Throws the same error shape as {@link readViewQuery} (`status` 400 and `parameter` set), so the
 * handler echoes only rejections this module produced.
 *
 * `pageUrl` (the page filter) is card mode on one site only: it needs `mode=cards` and `siteId`,
 * because a page belongs to one site and only the cards say which list an opportunity is in.
 *
 * @param {object|null|undefined} data The request's query data.
 * @returns {{ siteId?: string, mode: 'records'|'cards', pageUrl?: string }} The accepted query.
 */
export function readIndexQuery(data) {
  if (data === null || data === undefined) {
    return { mode: 'records' };
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw invalid('query', 'index');
  }
  const query = { mode: 'records' };
  Object.entries(data).forEach(([key, value]) => {
    if (!INDEX_PARAMETERS.has(key) || typeof value !== 'string') {
      throw invalid(key, 'index');
    }
    let valid;
    if (key === 'siteId') {
      valid = isValidUUID(value);
    } else if (key === 'mode') {
      valid = INDEX_MODES.includes(value);
    } else {
      valid = isPageUrl(value);
    }
    if (!valid) {
      throw invalid(key, 'index');
    }
    query[key] = value;
  });
  if (query.pageUrl !== undefined && (query.mode !== 'cards' || query.siteId === undefined)) {
    throw invalid('pageUrl', 'index');
  }
  return query;
}

export function queryForType(type, query) {
  let parameters = [];
  // A flag, not `parameters === AGENTIC`: the agentic families are the only ones whose parameters
  // are repeatable, and testing that by the identity of the array made a correctness rule depend
  // on nobody ever copying it. A `[...AGENTIC]` anywhere above would have turned every agentic
  // multi-value query into a 400, silently.
  let repeatable = false;
  if (['llm-error-pages-404', 'llm-error-pages-403', 'llm-error-pages-5xx'].includes(type)) {
    parameters = AGENTIC;
    repeatable = true;
  } else if (['commerce-product-page-enrichment', 'commerce-product-catalog-enrichment'].includes(type)) {
    parameters = ['storeView'];
  } else if (type === 'summarization') {
    parameters = CITATIONS;
  } else if (type === 'prerender') {
    parameters = PRERENDER;
  }
  const selected = {};
  Object.entries(query).forEach(([key, value]) => {
    if (key !== 'locale' && !parameters.includes(key)) {
      throw invalid(key);
    }
    if (key !== 'locale' && !repeatable && typeof value !== 'string') {
      throw invalid(key);
    }
    selected[key] = repeatable && key !== 'locale'
      ? [...new Set(Array.isArray(value) ? value : [value])] : value;
  });
  return selected;
}
