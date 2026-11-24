#!/usr/bin/env node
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

import { pathToFileURL } from 'node:url';

const DEFAULT_API_URL = 'https://spacecat.experiencecloud.live/api/v1';

export async function collectLlmoPaidSites({
  token,
  apiURL = DEFAULT_API_URL,
  fetchImpl = globalThis.fetch,
  onProgress = () => {},
}) {
  if (typeof token !== 'string' || !token.trim() || /\s/.test(token)) {
    throw new Error('Set SPACECAT_TOKEN to a session JWT without the Bearer prefix.');
  }

  let baseURL;
  try {
    baseURL = new URL(apiURL);
  } catch {
    throw new Error('SPACECAT_API_URL must be an HTTPS API base URL including /api/v1.');
  }
  if (baseURL.protocol !== 'https:' || baseURL.username || baseURL.password
      || baseURL.search || baseURL.hash) {
    throw new Error('SPACECAT_API_URL must use HTTPS without credentials, query or fragment.');
  }
  const base = baseURL.href.replace(/\/+$/, '');

  async function getArray(path, fields) {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          'x-product': 'LLMO',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error(`GET ${path} failed: network error, timeout or redirect.`);
    }
    if (!response.ok) {
      const hint = [401, 403].includes(response.status)
        ? ' Check the session JWT and its access to all requested resources.'
        : '';
      throw new Error(`GET ${path} failed: HTTP ${response.status}.${hint}`);
    }

    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error(`GET ${path} returned invalid JSON.`);
    }
    if (!Array.isArray(data) || data.some((record) => !record
      || fields.some((field) => typeof record[field] !== 'string' || !record[field].trim()))) {
      throw new Error(`GET ${path} returned an unexpected response shape.`);
    }
    return data;
  }

  async function getPaidLlmoSitesForOrganization(organization) {
    const orgPath = `/organizations/${encodeURIComponent(organization.id)}`;
    const entitlements = await getArray(`${orgPath}/entitlements`, [
      'id', 'organizationId', 'productCode', 'tier',
    ]);
    const paidLlmoEntitlementIds = new Set(entitlements.filter((entitlement) => (
      entitlement.organizationId === organization.id
      && entitlement.productCode === 'LLMO'
      && entitlement.tier === 'PAID'
    )).map((entitlement) => entitlement.id));
    if (!paidLlmoEntitlementIds.size) {
      return [];
    }
    const sites = await getArray(`${orgPath}/sites`, ['id', 'baseURL']);
    return sites.map((site) => ({
      organizationId: organization.id,
      organizationName: organization.name,
      imsOrgId: typeof organization.imsOrgId === 'string'
        ? organization.imsOrgId.trim() || null : null,
      siteId: site.id,
      baseURL: site.baseURL,
    }));
  }

  const organizations = await getArray('/organizations', ['id', 'name']);
  const result = new Map();
  onProgress({ processed: 0, total: organizations.length, siteCount: 0 });

  for (let index = 0; index < organizations.length; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    const sites = await getPaidLlmoSitesForOrganization(organizations[index]);
    for (const site of sites) {
      if (!result.has(site.siteId)) {
        result.set(site.siteId, site);
      }
    }
    onProgress({
      processed: index + 1,
      total: organizations.length,
      siteCount: result.size,
    });
  }

  return [...result.values()];
}

export async function main({
  args = process.argv.slice(2),
  env = process.env,
  fetchImpl = globalThis.fetch,
  log = console,
} = {}) {
  if (args.length) {
    log.error('This script takes no arguments. Run node scripts/export-llmo-paid-sites.mjs.');
    return 1;
  }
  try {
    const sites = await collectLlmoPaidSites({
      token: env.SPACECAT_TOKEN,
      apiURL: env.SPACECAT_API_URL,
      fetchImpl,
      onProgress: ({ processed, total, siteCount }) => {
        if (processed % 25 === 0 || processed === total) {
          log.error(`Processed ${processed}/${total} organizations; found ${siteCount} unique sites.`);
        }
      },
    });
    log.log(JSON.stringify(sites, null, 2));
    return 0;
  } catch (error) {
    log.error(error.message);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
