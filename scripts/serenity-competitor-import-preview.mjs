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

/* eslint-disable no-console, no-await-in-loop */

// LLMO-8328: read-only, single-brand preview. No apply mode or completion markers.
// Configure POSTGREST_URL, optional POSTGREST_SCHEMA, SEMRUSH_PROJECTS_BASE_URL and
// SEMRUSH_IMS_TOKEN for the selected environment. PostgREST reads use postgrest_anon.
// Anonymous PostgREST endpoints require HTTPS, except for loopback HTTP.
// For the documented HTTPS edge, also set POSTGREST_SESSION_TOKEN (Mysticat session)
// and POSTGREST_API_KEY (Vault key); the latter is sent only as x-api-key.
// Select the approved environment-matched endpoint explicitly; no automatic URL fallback.
// node scripts/serenity-competitor-import-preview.mjs \
//   --env prod --org-id <UUID> --brand-id <UUID> > preview.json
// Exit 1 means an incomplete/conflicted preview, never a successfully empty import.
// Rollback: stop using this additive CLI. No API/schema/consumer changes.
// Production import/repair and CS approval remain separate (LLMO-8329).

import { realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { createSerenityTransport } from '../src/support/serenity/rest-transport.js';
import { planCompetitorImport } from '../src/support/serenity/competitor-import-preview.js';

export class PreviewError extends Error {}

function requireCondition(condition, message) {
  if (!condition) {
    throw new PreviewError(message);
  }
}

const validText = (value) => typeof value === 'string' && value.trim().length > 0;
const validAliases = (value) => Array.isArray(value)
  && value.every((alias) => typeof alias === 'string');
function errorDetail(error) {
  if (error.code?.startsWith('ERR_PARSE_ARGS')) {
    return {
      code: 'invalid_options',
      message: 'Expected --env dev|stage|prod --org-id UUID --brand-id UUID; no apply mode',
      status: null,
    };
  }
  return {
    code: error instanceof PreviewError ? 'invalid_preview_input' : 'read_failed',
    message: error instanceof PreviewError ? error.message : 'Read failed; preview is incomplete',
    status: error.status ?? error.cause?.status ?? null,
  };
}

export function parseOptions(args) {
  const { values } = parseArgs({
    args,
    options: {
      env: { type: 'string' },
      'org-id': { type: 'string' },
      'brand-id': { type: 'string' },
    },
  });
  requireCondition(['dev', 'stage', 'prod'].includes(values.env), 'Explicit --env dev|stage|prod required');
  requireCondition(
    [values['org-id'], values['brand-id']].every((id) => typeof id === 'string' && isValidUUID(id)),
    'Explicit --org-id and --brand-id UUIDs required',
  );
  return {
    environment: values.env,
    orgId: values['org-id'].toLowerCase(),
    brandId: values['brand-id'].toLowerCase(),
  };
}

export function createRuntime(scope, env = process.env) {
  requireCondition(!env.AWS_ENV || env.AWS_ENV === scope.environment, 'AWS_ENV disagrees with --env');
  for (const name of ['POSTGREST_URL', 'SEMRUSH_PROJECTS_BASE_URL', 'SEMRUSH_IMS_TOKEN']) {
    requireCondition(validText(env[name]), `Missing ${name} for selected environment`);
  }
  requireCondition(URL.canParse(env.POSTGREST_URL), 'Invalid POSTGREST_URL for selected environment');
  const url = new URL(env.POSTGREST_URL);
  const postgrestHeaders = {};
  if (env.POSTGREST_SESSION_TOKEN !== undefined) {
    requireCondition(
      validText(env.POSTGREST_SESSION_TOKEN) && validText(env.POSTGREST_API_KEY),
      'Edge authentication requires POSTGREST_SESSION_TOKEN and POSTGREST_API_KEY',
    );
    requireCondition(url.protocol === 'https:' && !url.username && !url.password
      && !url.search && !url.hash, 'Edge authentication requires a clean HTTPS PostgREST URL');
    requireCondition(!/[\r\n]/.test(env.POSTGREST_SESSION_TOKEN)
      && !/[\r\n]/.test(env.POSTGREST_API_KEY), 'Edge credentials contain invalid header characters');
    postgrestHeaders.Authorization = `Bearer ${env.POSTGREST_SESSION_TOKEN}`;
    postgrestHeaders['x-api-key'] = env.POSTGREST_API_KEY;
  } else {
    const loopback = ['localhost', 'localhost.', '[::1]'].includes(url.hostname)
      || (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'));
    requireCondition(
      url.protocol === 'https:' || (url.protocol === 'http:' && loopback),
      'Anonymous PostgREST reads require HTTPS except for loopback HTTP',
    );
  }
  const log = {
    info() {},
    debug() {},
    warn() { console.error('Data-access warning while reading preview'); },
    error() { console.error('Data-access error while reading preview'); },
  };
  const { postgrestClient } = createDataAccess({
    postgrestUrl: env.POSTGREST_URL,
    postgrestSchema: env.POSTGREST_SCHEMA,
    postgrestHeaders,
  }, log).services;
  return {
    postgrestClient,
    transport: createSerenityTransport({ env, imsToken: env.SEMRUSH_IMS_TOKEN }),
  };
}

async function readBrand(postgrestClient, scope) {
  const { data, error } = await postgrestClient.from('brands').select([
    'id', 'organization_id', 'name', 'semrush_sub_workspace_id',
    'base_site:sites!site_id(base_url)', 'brand_aliases(alias)', 'brand_urls(url, status)',
  ].join(',')).eq('organization_id', scope.orgId).eq('id', scope.brandId)
    .maybeSingle();
  if (error) {
    throw new PreviewError('Unable to read tenant-scoped brand');
  }
  requireCondition(
    data?.id === scope.brandId && data.organization_id === scope.orgId,
    'Brand not found in the requested organization',
  );
  requireCondition(isValidUUID(data.semrush_sub_workspace_id), 'Brand has no valid stored workspace binding');
  requireCondition(
    validText(data.name) && Array.isArray(data.brand_aliases)
    && data.brand_aliases.every((row) => validText(row?.alias))
    && Array.isArray(data.brand_urls)
    && data.brand_urls.every((row) => validText(row?.url) && validText(row?.status)),
    'Malformed brand identity, aliases or URLs',
  );
  requireCondition(
    data.base_site === null || validText(data.base_site?.base_url),
    'Malformed base site',
  );
  return {
    id: data.id,
    organizationId: data.organization_id,
    name: data.name,
    workspaceId: data.semrush_sub_workspace_id,
    aliases: data.brand_aliases.map((row) => row.alias),
    urls: [
      ...(data.base_site ? [data.base_site.base_url] : []),
      ...data.brand_urls.filter((row) => row.status === 'active').map((row) => row.url),
    ],
  };
}

async function readCompetitors(postgrestClient, scope) {
  const rows = [];
  const seen = new Set();
  let total;
  for (let offset = 0; offset < 100_000; offset += 500) {
    const response = await postgrestClient.from('competitors')
      .select('id,organization_id,brand_id,name,url,aliases,source,status', { count: 'exact' })
      .eq('organization_id', scope.orgId).eq('brand_id', scope.brandId)
      .order('id')
      .range(offset, offset + 499);
    requireCondition(
      !response.error && Array.isArray(response.data)
      && Number.isSafeInteger(response.count) && response.count >= 0,
      'Unable to read complete competitor inventory',
    );
    total ??= response.count;
    requireCondition(total === response.count, 'Competitor inventory changed while reading');
    for (const row of response.data) {
      requireCondition(
        row.organization_id === scope.orgId && row.brand_id === scope.brandId
        && isValidUUID(row.id) && !seen.has(row.id) && validText(row.name)
        && validAliases(row.aliases) && validText(row.source) && validText(row.status),
        'Malformed, duplicate or wrong-tenant competitor',
      );
      seen.add(row.id);
      rows.push(row);
    }
    requireCondition(rows.length <= total, 'Competitor inventory exceeds its count');
    if (rows.length === total) {
      return rows;
    }
    requireCondition(response.data.length === 500, 'Truncated competitor inventory');
  }
  throw new PreviewError('Competitor inventory exceeds preview limit');
}

function requireCollection(response, field, label) {
  requireCondition(Array.isArray(response?.[field]), `Malformed ${label}`);
  const items = response[field];
  requireCondition(
    response.total === undefined || response.total === items.length,
    `Incomplete ${label}`,
  );
  requireCondition(
    items.every((item) => validText(item?.id))
    && new Set(items.map((item) => item.id)).size === items.length,
    `Missing or duplicate identity in ${label}`,
  );
  return items;
}

export async function runPreview(runtime, scope) {
  const brand = await readBrand(runtime.postgrestClient, scope);
  const competitors = await readCompetitors(runtime.postgrestClient, scope);
  const listed = requireCollection(await runtime.transport.listProjects(brand.workspaceId), 'items', 'project listing');
  const projects = [];
  const readErrors = [];
  for (const project of [...listed].sort((a, b) => a.id.localeCompare(b.id))) {
    try {
      requireCondition(
        !project.workspace_id || project.workspace_id === brand.workspaceId,
        'Project workspace disagrees with stored binding',
      );
      const benchmarks = requireCollection(
        await runtime.transport.listBenchmarks(brand.workspaceId, project.id, { draft: false }),
        'aio_benchmarks',
        `published benchmarks for ${project.id}`,
      );
      requireCondition(
        benchmarks.every((row) => validText(row.brand_name)
        && (row.brand_aliases === undefined || validAliases(row.brand_aliases))
        && (row.main_brand === undefined || typeof row.main_brand === 'boolean')),
        `Malformed benchmark identity for ${project.id}`,
      );
      projects.push({ projectId: project.id, benchmarks });
    } catch (error) {
      readErrors.push({ projectId: project.id, ...errorDetail(error) });
    }
  }
  const result = planCompetitorImport(brand, competitors, projects);
  return {
    ...result,
    environment: scope.environment,
    complete: result.complete && readErrors.length === 0,
    projectIds: listed.map((project) => project.id).sort(),
    readErrors,
  };
}

export async function main(args, env = process.env) {
  try {
    const scope = parseOptions(args);
    const result = await runPreview(createRuntime(scope, env), scope);
    console.log(JSON.stringify(result, null, 2));
    return result.complete ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({
      schemaVersion: 1, mode: 'dry-run', complete: false, error: errorDetail(error),
    }, null, 2));
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
