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

import { tracingFetch as fetch } from '@adobe-aem-sites/spacecat-shared-utils';
import { UPSTREAM_TIMEOUT_MS } from './market-discovery/client.js';

function projectCreationError(status) {
  switch (status) {
    case 400:
      return new Error('Brand24 rejected the request. Check the keyword and account project limits.');
    case 401:
    case 403:
      return new Error('Brand24 authentication failed. Ask an administrator to check BRAND24_API_KEY and account access.');
    case 429:
      return new Error('Brand24 rate limit reached. Wait at least one minute before trying again.');
    default:
      return new Error('Brand24 project creation could not be confirmed. Check Brand24 before retrying to avoid creating a duplicate project.');
  }
}

function parseProjectId(value) {
  const id = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function responseShape(value) {
  const typeOf = (entry) => {
    if (entry === null) {
      return 'null';
    }
    return Array.isArray(entry) ? 'array' : typeof entry;
  };
  // Only fixed field names and types: never response values or vendor-controlled keys.
  return {
    type: typeOf(value),
    projectIdType: typeOf(value?.projectId),
    projectIdValid: parseProjectId(value?.projectId) !== null,
    project_idType: typeOf(value?.project_id),
    idType: typeOf(value?.id),
  };
}

/**
 * Returns a project ID, or null when created but the ID is unconfirmed.
 * Throws when creation is blocked, rejected, or its outcome is uncertain; never retries the POST.
 */
export async function createBrand24Project(env, domain, keyword, log) {
  const {
    BRAND24_ACCOUNT_ID: accountId, BRAND24_API_KEY: apiKey, BRAND24_BASE_URL: baseUrl,
  } = env || {};
  if (!/^[1-9]\d*$/.test(accountId || '')) {
    throw new Error('Brand24 is not configured. Ask an administrator to set a valid BRAND24_ACCOUNT_ID in Vault.');
  }
  if (typeof apiKey !== 'string' || !apiKey.trim()) {
    throw new Error('Brand24 is not configured. Ask an administrator to set BRAND24_API_KEY in Vault.');
  }

  let url;
  try {
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
      throw new Error();
    }
    url = new URL(baseUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password
      || url.pathname !== '/' || url.search || url.hash) {
      throw new Error();
    }
  } catch {
    throw new Error('Brand24 is not configured. Ask an administrator to set a valid BRAND24_BASE_URL origin in Vault.');
  }
  url.pathname = `/api-data/v1/account/${accountId}/create_project`;
  url.searchParams.set('project_name', domain);
  url.searchParams.set('language', 'english');

  let response;
  try {
    response = await fetch(url.toString(), {
      method: 'POST',
      headers: { 'X-Api-Key': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ keywords: [{ keyword }] }),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      redirect: 'error',
    });
  } catch {
    throw projectCreationError();
  }
  if (!response.ok) {
    throw projectCreationError(response.status);
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw projectCreationError();
  }
  if (result?.status !== 'success') {
    throw projectCreationError(result?.code);
  }
  const projectId = parseProjectId(result.data?.projectId);
  if (!projectId) {
    const shape = {
      root: responseShape(result),
      data: responseShape(result.data),
      message: responseShape(result.message),
    };
    log?.warn(`[brand24] create_project succeeded without a usable data.projectId responseShape=${JSON.stringify(shape)}`);
  }
  return projectId;
}
