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

/**
 * Brand knowledge base (LLMO-10196, epic LLMO-10080): one list of third-party domains that ABV
 * Brand Claims Evidence Leg B (Mystique) uses for fact-checking. The pipeline adds its
 * suggestions; customers then add and remove domains through wrpc_set_knowledge_base_domain
 * (mysticat-data-service). A removed domain stays as a deleted row, so Leg B does not use it and
 * the pipeline does not add it back. A later phase (LLMO-10112) adds customer documents under
 * the same knowledge base.
 */

import { readFeatureFlagScopes, resolveFlagRowForBrand } from './feature-flags-storage.js';
import { ErrorWithStatusCode } from './utils.js';

export const KNOWLEDGE_BASE_FLAG = { product: 'LLMO', flagName: 'abv_claims_knowledge_base' };
// Active customer domains per brand. Pipeline suggestions do not count.
export const MAX_KNOWLEDGE_BASE_DOMAINS_PER_BRAND = 100;
const MAX_DOMAIN_INPUT_LENGTH = 2048;
const MAX_DOMAIN_LENGTH = 253;
// Same rule as the CHECK constraint on brand_context_knowledge_base_domains.domain.
const DOMAIN_PATTERN = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;
const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

export const KNOWLEDGE_BASE_DISABLED_CODE = 'knowledge_base_disabled';
export const KNOWLEDGE_BASE_NOT_READY_CODE = 'knowledge_base_not_ready';
export const KNOWLEDGE_BASE_DOMAIN_INVALID_CODE = 'knowledge_base_domain_invalid';
export const KNOWLEDGE_BASE_LIMIT_CODE = 'knowledge_base_domain_limit_reached';
export const KNOWLEDGE_BASE_DOMAIN_NOT_FOUND_CODE = 'knowledge_base_domain_not_found';
export const KNOWLEDGE_BASE_BUSY_CODE = 'knowledge_base_busy';
export const KNOWLEDGE_BASE_UNAVAILABLE_CODE = 'knowledge_base_unavailable';

// Retryable: lock wait timeout, serialization failure, deadlock.
const BUSY_SQLSTATES = new Set(['55P03', '40001', '40P01']);

const DOMAIN_COLUMNS = 'id,domain,source,urls,urls_updated_at,reasoning,created_at,created_by,updated_at,updated_by';
// Same rule as the database: remove repeated leading `www.` while at least two labels stay.
const LEADING_WWW_PATTERN = /^(www\.)+(?=[^.]+\.)/;

/**
 * Normalizes a customer domain (or a URL) to the form the knowledge base stores: the ASCII
 * (punycode) host name in lower case, without scheme, port, path, trailing dot or a leading
 * `www.`. Subdomains stay; Mystique matches them against the stored domain.
 *
 * @param {unknown} input
 * @returns {{domain?: string, error?: string}}
 */
export function normalizeKnowledgeBaseDomain(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    return { error: 'domain must be a non-empty string' };
  }
  const raw = input.trim();
  if (raw.length > MAX_DOMAIN_INPUT_LENGTH) {
    return { error: `domain may hold at most ${MAX_DOMAIN_INPUT_LENGTH} characters` };
  }
  let url;
  try {
    url = new URL(SCHEME_PATTERN.test(raw) ? raw : `http://${raw}`);
  } catch {
    return { error: `${raw} is not a valid domain` };
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return { error: `${raw} is not a valid domain` };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(LEADING_WWW_PATTERN, '');
  // An IPv4 address passes the label rule but is not a domain; the last label must be a letter.
  if (host.length > MAX_DOMAIN_LENGTH || !DOMAIN_PATTERN.test(host)) {
    return { error: `${raw} is not a valid domain` };
  }
  return { domain: host };
}

/**
 * @param {{organizationId: string, brandId: string, postgrestClient: object}} params
 * @returns {Promise<boolean>} true when abv_claims_knowledge_base is on for the brand (the
 *   brand override first, then the organization row).
 */
export async function isKnowledgeBaseEnabled({ organizationId, brandId, postgrestClient }) {
  const scopes = await readFeatureFlagScopes({
    organizationId,
    ...KNOWLEDGE_BASE_FLAG,
    postgrestClient,
  });
  return resolveFlagRowForBrand(scopes, brandId)?.flag_value === true;
}

const toDomain = (row) => ({
  id: row.id,
  domain: row.domain,
  source: row.source,
  urls: Array.isArray(row.urls) ? row.urls : [],
  urlsUpdatedAt: row.urls_updated_at ?? null,
  reasoning: row.reasoning ?? null,
  createdAt: row.created_at,
  createdBy: row.created_by ?? null,
  updatedAt: row.updated_at,
  updatedBy: row.updated_by ?? null,
});

const kbError = (message, status, code, cause, retryable) => Object.assign(
  new ErrorWithStatusCode(message, status),
  { code, cause, ...(retryable === undefined ? {} : { retryable }) },
);

/**
 * The error for a knowledge base read or write that has no writer client (503).
 * @param {unknown} [cause]
 */
export const knowledgeBaseUnavailableError = (cause) => kbError('The knowledge base is not available', 503, KNOWLEDGE_BASE_UNAVAILABLE_CODE, cause, false);

/**
 * Reads a brand's knowledge base domains (active rows only) and its readiness. A deleted row
 * is a domain the customer excluded: Leg B does not use it and the API does not list it. The tables
 * grant SELECT to the writer role only, so the caller passes a writer client.
 * `ready` is true when the brand has any row, active or deleted (decision C): the first
 * fact-check run with evidence wrote it, and a deleted row keeps the brand ready.
 *
 * @param {{organizationId: string, brandId: string, postgrestClient: object}} params
 * @returns {Promise<{ready: boolean, limit: number, customerCount: number,
 *   domains: object[]}>}
 */
export async function getKnowledgeBaseDomains({ organizationId, brandId, postgrestClient }) {
  if (!postgrestClient?.from) {
    throw new Error('PostgREST client is required');
  }
  const [anyRow, domains] = await Promise.all([
    postgrestClient
      .from('brand_context_knowledge_base_domains')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('brand_id', brandId)
      .limit(1),
    postgrestClient
      .from('brand_context_knowledge_base_domains')
      .select(DOMAIN_COLUMNS)
      .eq('organization_id', organizationId)
      .eq('brand_id', brandId)
      .eq('status', 'active')
      .order('domain', { ascending: true }),
  ]);
  if (anyRow.error) {
    throw new Error(`Failed to read knowledge base readiness: ${anyRow.error.message}`, { cause: anyRow.error });
  }
  if (domains.error) {
    throw new Error(`Failed to read knowledge base domains: ${domains.error.message}`, { cause: domains.error });
  }
  const rows = (domains.data ?? []).map(toDomain);
  return {
    ready: (anyRow.data ?? []).length > 0,
    limit: MAX_KNOWLEDGE_BASE_DOMAINS_PER_BRAND,
    customerCount: rows.filter((row) => row.source === 'customer').length,
    domains: rows,
  };
}

/**
 * Maps a wrpc_set_knowledge_base_domain error to the API error. PostgREST answers 500 for
 * some of the RPC's SQLSTATEs (P0002, 54000, 55000), so the map reads `code`, never the
 * HTTP status. The database error stays as `cause` for the caller's log line.
 */
export function mapKnowledgeBaseError(error, domain) {
  const code = error?.code || '';
  if (code === '55000') {
    return kbError('The knowledge base is not ready: the brand has no fact-check domains yet', 409, KNOWLEDGE_BASE_NOT_READY_CODE, error);
  }
  if (code === '54000') {
    return kbError(`The knowledge base holds at most ${MAX_KNOWLEDGE_BASE_DOMAINS_PER_BRAND} customer domains`, 422, KNOWLEDGE_BASE_LIMIT_CODE, error);
  }
  if (code === 'P0002') {
    return kbError(`${domain} is not in the knowledge base`, 404, KNOWLEDGE_BASE_DOMAIN_NOT_FOUND_CODE, error);
  }
  if (code === '22023') {
    return kbError(`${domain} was rejected`, 422, KNOWLEDGE_BASE_DOMAIN_INVALID_CODE, error);
  }
  if (BUSY_SQLSTATES.has(code)) {
    return kbError('The knowledge base is being updated; retry shortly', 503, KNOWLEDGE_BASE_BUSY_CODE, error, true);
  }
  // PGRST202: the RPC is not deployed yet. PGRST203: an overload makes the call ambiguous.
  if (code === 'PGRST202' || code === 'PGRST203') {
    return kbError('Knowledge base editing is not available yet', 503, KNOWLEDGE_BASE_UNAVAILABLE_CODE, error, false);
  }
  return new Error(`Failed to update the knowledge base: ${error?.message}`, { cause: error });
}

/**
 * Adds or removes one domain through wrpc_set_knowledge_base_domain.
 *
 * @param {object} params
 * @param {string} params.organizationId
 * @param {string} params.brandId
 * @param {string} params.domain - normalized, see {@link normalizeKnowledgeBaseDomain}.
 * @param {'add'|'delete'} params.action
 * @param {string} params.updatedBy
 * @param {object} params.postgrestClient
 * @returns {Promise<object>} the row, camelCase, with `changed` (false when it was already
 *   in the requested state).
 */
export async function setKnowledgeBaseDomain({
  organizationId, brandId, domain, action, updatedBy, postgrestClient,
}) {
  if (!postgrestClient?.rpc) {
    throw new Error('PostgREST client is required');
  }
  const { data, error } = await postgrestClient.rpc('wrpc_set_knowledge_base_domain', {
    p_organization_id: organizationId,
    p_brand_id: brandId,
    p_domain: domain,
    p_action: action,
    p_max_customer_domains: MAX_KNOWLEDGE_BASE_DOMAINS_PER_BRAND,
    p_updated_by: updatedBy,
  });
  if (error) {
    throw mapKnowledgeBaseError(error, domain);
  }
  // The RPC returns one jsonb object; anything else is a contract break.
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new Error('wrpc_set_knowledge_base_domain returned no row');
  }
  return { ...toDomain(data), status: data.status, changed: data.changed !== false };
}
