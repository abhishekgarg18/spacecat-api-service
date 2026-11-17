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

import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

import { createClamClient } from './clam-client.js';
import { createAosClient } from './aos-client.js';

const REFRESH_SKEW_MS = 60_000;
const MAX_TOKEN_TTL_MS = 23 * 60 * 60 * 1000;
const DEFAULT_SCOPE = 'system,CLAM_READ';
const DEFAULT_TIMEOUT_MS = 3000;

/*
 * Per warm Lambda. ImsClient memoises its token for the instance lifetime without
 * checking expiry, so a fresh ImsClient is created for every token fetch.
 */
const tokenCache = new Map();

export function resetImsTokenCache() {
  tokenCache.clear();
}

/**
 * Strict positive integer from an env value; the fallback is used when the value is unset
 * and, with a warning, when it is not a positive integer.
 */
export function readPositiveInt(env, name, fallback, log) {
  const raw = env?.[name];
  if (raw === undefined || raw === null || raw === '') {
    return fallback;
  }
  const text = String(raw).trim();
  const value = Number(text);
  if (/^\d+$/.test(text) && Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  log?.warn?.(`[prompt-allowance] ${name}=${raw} is not a positive integer; using ${fallback}`);
  return fallback;
}

// The token response reports expires_in in seconds on both /ims/token/v3 and /ims/token/v4
// (stage v4 returns 86399). Only the expires_in claim inside the JWT is in milliseconds.
function toTtlMs(expiresIn) {
  const n = Number(expiresIn);
  if (!Number.isFinite(n) || n <= 0) {
    return 0;
  }
  return Math.min(n * 1000, MAX_TOKEN_TTL_MS);
}

/**
 * Grant selection: CLAM_IMS_CLIENT_CODE set -> authorization_code (IMSS service token,
 * /ims/token/v4); otherwise client_credentials with CLAM_IMS_SCOPE (/ims/token/v3).
 * @returns {null|{imsHost, clientId, clientSecret, clientCode, scope, baseUrl,
 *   grantType: 'authorization_code'|'client_credentials'}} null when not configured.
 */
export function getImsConfig(env = {}) {
  const config = {
    baseUrl: env.CLAM_BASE_URL,
    imsHost: env.CLAM_IMS_HOST || env.IMS_HOST,
    clientId: env.CLAM_IMS_CLIENT_ID,
    clientSecret: env.CLAM_IMS_CLIENT_SECRET,
    clientCode: env.CLAM_IMS_CLIENT_CODE,
    scope: env.CLAM_IMS_SCOPE || DEFAULT_SCOPE,
  };
  if (![config.baseUrl, config.imsHost, config.clientId, config.clientSecret].every(hasText)) {
    return null;
  }
  config.grantType = hasText(config.clientCode) ? 'authorization_code' : 'client_credentials';
  return config;
}

export function createImsTokenProvider(config, log, { now = () => Date.now() } = {}) {
  const key = `${config.imsHost}|${config.clientId}|${config.grantType}`;

  async function fetchToken() {
    const imsClient = new ImsClient({
      imsHost: config.imsHost,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      clientCode: config.clientCode,
      scope: config.scope,
    }, log);
    const payload = config.grantType === 'authorization_code'
      ? await imsClient.getServiceAccessToken()
      : await imsClient.getServiceAccessTokenV3();
    if (!hasText(payload?.access_token)) {
      throw new Error('IMS returned no access token');
    }
    const ttlMs = toTtlMs(payload.expires_in);
    return { token: payload.access_token, expiresAt: now() + ttlMs };
  }

  /*
   * An in-flight exchange is always reused, also for forceRefresh: it started after the
   * cached token was issued, so it already is the refresh the caller asks for.
   */
  return async function getToken({ forceRefresh = false } = {}) {
    const entry = tokenCache.get(key);
    if (entry?.inflight) {
      return entry.inflight;
    }
    if (!forceRefresh && entry?.value && entry.value.expiresAt - REFRESH_SKEW_MS > now()) {
      return entry.value.token;
    }
    const inflight = fetchToken()
      .then((value) => {
        tokenCache.set(key, { value });
        return value.token;
      })
      .catch((e) => {
        tokenCache.delete(key);
        throw e;
      });
    tokenCache.set(key, { inflight });
    return inflight;
  };
}

/**
 * Builds the CLAM and AOS clients. They share one IMS client (x-api-key allowlisted on both)
 * and its cached token. Throws on an invalid base URL, so call it only when a refresh is
 * actually needed.
 * @returns {{clamClient: object|null, aosClient: object|null}} clamClient is null when CLAM
 *   is not configured; aosClient is null when CLAM or AOS_BASE_URL is not configured.
 */
export function createPromptAllowanceClients(context) {
  const { env = {}, log } = context;
  const config = getImsConfig(env);
  if (!config) {
    return { clamClient: null, aosClient: null };
  }
  const getToken = createImsTokenProvider(config, log);
  const clamClient = createClamClient({
    baseUrl: config.baseUrl,
    apiKey: config.clientId,
    getToken,
    timeoutMs: readPositiveInt(env, 'PROMPT_ALLOWANCE_CLAM_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, log),
  });
  const aosClient = hasText(env.AOS_BASE_URL)
    ? createAosClient({
      baseUrl: env.AOS_BASE_URL,
      apiKey: config.clientId,
      getToken,
      timeoutMs: readPositiveInt(env, 'PROMPT_ALLOWANCE_AOS_TIMEOUT_MS', DEFAULT_TIMEOUT_MS, log),
    })
    : null;
  return { clamClient, aosClient };
}
