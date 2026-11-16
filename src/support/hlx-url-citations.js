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

import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { fetchLlmoSource } from '../controllers/llmo/llmo-source.js';
import { LLMO_SHEETDATA_SOURCE_URL } from '../controllers/llmo/llmo-utils.js';
import AccessControlUtil from './access-control-util.js';
import { readFeatureFlagScopes } from './feature-flags-storage.js';
import { readPrimarySiteExecutionBinding } from './brands-storage.js';
import { isHlxSheetDataBlocked } from './hlx-pg-migration.js';
import { isSerenityActiveForBrand } from './serenity/serenity-active.js';
import { mapBounded } from './opportunity-view/bounded-concurrency.js';
import { normalizeSourceUrl } from './opportunity-view/utils.js';
import { ErrorWithStatusCode } from './utils.js';

const DAY = 86400000;
const MAX_FILES = 40;
const MAX_ROWS = 100000;
const PLATFORM_FILES = {
  'chatgpt-free': 'chatgpt',
  'chatgpt-paid': 'all',
  perplexity: 'perplexity',
  gemini: 'gemini',
  'google-ai-overview': 'google-ai-overviews',
  copilot: 'copilot',
  'google-ai-mode': 'ai-mode',
};

function isoWeek(date) {
  const thursday = new Date(`${date}T00:00:00Z`);
  thursday.setUTCDate(thursday.getUTCDate() + 4 - (thursday.getUTCDay() || 7));
  const year = thursday.getUTCFullYear();
  const week = Math.ceil(((thursday - Date.UTC(year, 0, 1)) / DAY + 1) / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

function dateValue(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 10) === value;
}

function sheetRows(payload) {
  if (!payload || !Array.isArray(payload.data)
    || !payload.data.every((row) => row && typeof row === 'object' && !Array.isArray(row))
    || payload.data.length > MAX_ROWS || (payload.offset ?? 0) !== 0
    || (payload.total !== undefined && payload.total !== payload.data.length)) {
    throw new ErrorWithStatusCode('Incomplete or malformed HLX citation data', 502);
  }
  return payload.data;
}

async function readFile(context, folder, path) {
  const url = new URL(`${LLMO_SHEETDATA_SOURCE_URL}/${folder}/${path}`);
  url.searchParams.set('limit', String(MAX_ROWS));
  url.searchParams.set('offset', '0');
  let result;
  try {
    result = await fetchLlmoSource(context, url.toString());
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new ErrorWithStatusCode('Malformed HLX citation JSON', 502);
    }
    throw error;
  }
  if (result.noData) {
    throw new ErrorWithStatusCode('HLX citation data is not published', 503);
  }
  return result.data;
}

function citationPaths(rows, folder, model, startDate, endDate) {
  const paths = new Map();
  rows.forEach((row) => {
    if (typeof row.path !== 'string') {
      throw new ErrorWithStatusCode('Malformed HLX query index', 502);
    }
    const path = row.path.replace(/^\//, '');
    const relative = path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : '';
    const filename = relative.split('/').pop();
    if (!relative.startsWith('brand-presence/') || !filename.startsWith('brandpresence-')) {
      return;
    }
    const match = /^brandpresence-([a-z0-9-]+?)-(?:w(\d{1,2})-)?(\d{4})(?:-[\d-]+)?\.json$/.exec(filename);
    if (!match) {
      throw new ErrorWithStatusCode('Unsupported HLX citation workbook path', 502);
    }
    if (!Object.values(PLATFORM_FILES).includes(match[1])
      || (model && match[1] !== PLATFORM_FILES[model])) {
      return;
    }
    const weekNumber = match[2] || /^brand-presence\/w(\d{1,2})\//.exec(relative)?.[1];
    if (!weekNumber || Number(weekNumber) < 1 || Number(weekNumber) > 53) {
      throw new ErrorWithStatusCode('Unsupported HLX citation workbook path', 502);
    }
    const week = `${match[3]}-W${weekNumber.padStart(2, '0')}`;
    if (week < isoWeek(startDate) || week > isoWeek(endDate)) {
      return;
    }
    // Historical layouts and unrelated platforms cannot invalidate selected weekly data.
    // A selected daily/legacy workbook still fails rather than reporting partial totals.
    if (!/^brand-presence\/brandpresence-[a-z-]+-w\d{1,2}-\d{4}\.json$/.test(relative)) {
      throw new ErrorWithStatusCode('Unsupported HLX citation workbook path', 502);
    }
    paths.set(relative, { path: relative, week });
  });
  if (paths.size > MAX_FILES) {
    throw new ErrorWithStatusCode('HLX citation request exceeds 40 workbooks; narrow the date range', 400);
  }
  return [...paths.values()];
}

function addRow(urls, row, host, filters, fileWeek) {
  const date = row['Execution Date'];
  if (!dateValue(date) || typeof row.Prompt !== 'string' || !row.Prompt.trim()
    || ['sources', 'Sources'].some((key) => (
      row[key] !== undefined && typeof row[key] !== 'string'
    ))) {
    throw new ErrorWithStatusCode('Malformed HLX citation execution', 502);
  }
  const category = row.Topic || row.Category || '';
  const region = row.Region || '';
  if (date < filters.startDate || date > filters.endDate
    || (filters.categoryNames.length && !filters.categoryNames.includes(category))
    || (filters.regionCodesList.length && !filters.regionCodesList.includes(region))) {
    return;
  }
  const week = isoWeek(date);
  if (week !== fileWeek) {
    throw new ErrorWithStatusCode('HLX execution date does not match its weekly workbook', 502);
  }
  const prompt = JSON.stringify([row.Prompt, region]);
  const sources = new Set((row.sources || row.Sources || '').split(/[;\r\n]+/).filter((source) => source.trim())
    .map((source) => {
      const normalized = normalizeSourceUrl(source.trim());
      if (!URL.canParse(normalized)) {
        throw new ErrorWithStatusCode('Malformed HLX citation URL', 502);
      }
      const parsed = new URL(normalized);
      parsed.hash = '';
      return parsed.toString().replace(/\/$/, '');
    }));
  sources.forEach((url) => {
    const parsed = new URL(url);
    const sourceHost = parsed.hostname.replace(/^www\./, '');
    if (!['http:', 'https:'].includes(parsed.protocol)
      || (sourceHost !== host && !sourceHost.endsWith(`.${host}`))) {
      return;
    }
    if (!urls.has(url)) {
      urls.set(url, {
        url, citations: 0, prompts: new Set(), regions: new Set(), weeks: new Map(),
      });
    }
    const aggregate = urls.get(url);
    aggregate.citations += 1;
    aggregate.prompts.add(prompt);
    if (region) {
      aggregate.regions.add(region);
    }
    if (!aggregate.weeks.has(week)) {
      aggregate.weeks.set(week, { citations: 0, prompts: new Set() });
    }
    const weekly = aggregate.weeks.get(week);
    weekly.citations += 1;
    weekly.prompts.add(prompt);
  });
}

function serializeUrls(urls, pagination, files) {
  const sorted = [...urls.values()].sort((a, b) => (
    b.citations - a.citations || a.url.localeCompare(b.url)
  ));
  const offset = pagination.page * pagination.pageSize;
  const weeks = [...new Set(files.map(({ week }) => week))].sort();
  return {
    dataSource: 'hlx',
    limitations: ['traffic-unavailable', 'url-prompt-drilldown-unavailable'],
    totalCount: sorted.length,
    urls: sorted.slice(offset, offset + pagination.pageSize).map((row) => ({
      urlId: '',
      url: row.url,
      citations: row.citations,
      promptsCited: row.prompts.size,
      products: [],
      regions: [...row.regions].sort(),
      weeklyCitations: weeks.map((week) => ({
        week, value: row.weeks.get(week)?.citations ?? 0,
      })),
      weeklyPromptsCited: weeks.map((week) => ({
        week, value: row.weeks.get(week)?.prompts.size ?? 0,
      })),
      agenticHits: null,
      agenticHitsTrend: [],
      referralHits: null,
      referralHitsTrend: [],
    })),
  };
}

/**
 * Reads only HLX for an enrolled organization and its sole active primary brand.
 * Unsupported or unavailable scopes fail explicitly, never select another source.
 */
export async function readHlxOwnedUrls(context, client, filters, pagination) {
  const { spaceCatId, brandId } = context.params;
  if (!isValidUUID(brandId)) {
    throw new ErrorWithStatusCode('HLX citations require a concrete brand UUID', 400);
  }
  const site = await context.dataAccess.Site.findById(filters.siteId);
  if (!site || site.getOrganizationId() !== spaceCatId) {
    throw new ErrorWithStatusCode('Access to the HLX site is forbidden', 403);
  }
  let hasAccess;
  try {
    hasAccess = await AccessControlUtil.fromContext(context).hasAccess(
      site,
      '',
      EntitlementModel.PRODUCT_CODES.LLMO,
    );
  } catch (error) {
    if (['UnauthorizedProductError', 'EntitlementDenialError'].includes(error.name)) {
      throw new ErrorWithStatusCode('Access to the HLX site is forbidden', 403);
    }
    throw error;
  }
  if (!hasAccess) {
    throw new ErrorWithStatusCode('Access to the HLX site is forbidden', 403);
  }
  let orgRow;
  try {
    ({ orgRow } = await readFeatureFlagScopes({
      organizationId: spaceCatId,
      product: 'LLMO',
      flagName: 'hlx_url_citations_enabled',
      postgrestClient: client,
    }));
  } catch (error) {
    context.log.warn('HLX citation flag lookup failed', {
      organizationId: spaceCatId, siteId: filters.siteId, error: error.message,
    });
    throw new ErrorWithStatusCode('HLX citation enrollment is unavailable', 503);
  }
  if (orgRow?.flag_value !== true) {
    throw new ErrorWithStatusCode('HLX citations are not enabled for this organization', 404);
  }
  if (isHlxSheetDataBlocked(filters.siteId, 'brand-presence')) {
    throw new ErrorWithStatusCode('HLX citations are not supported for PostgreSQL-migrated sites', 400);
  }
  const serenityOptions = { postgrestClient: client, bypassCache: true, failClosed: true };
  if (await isSerenityActiveForBrand(
    context,
    spaceCatId,
    brandId,
    context.log,
    serenityOptions,
  )) {
    throw new ErrorWithStatusCode('HLX citations are not supported for Serenity brands', 400);
  }
  const binding = await readPrimarySiteExecutionBinding(spaceCatId, filters.siteId, client);
  if (binding.count !== 1 || binding.brand.status !== 'active'
    || brandId.toLowerCase() !== binding.brand.id.toLowerCase()) {
    throw new ErrorWithStatusCode('HLX citations require the sole active primary brand for this site', 403);
  }
  if (!dateValue(filters.startDate) || !dateValue(filters.endDate)
    || filters.startDate > filters.endDate
    || Date.parse(filters.endDate) - Date.parse(filters.startDate) >= 56 * DAY) {
    throw new ErrorWithStatusCode('HLX citations require a valid date range of at most 56 days', 400);
  }
  if (filters.categoryUuidIds.length) {
    throw new ErrorWithStatusCode('HLX citations support category names, not category UUIDs', 400);
  }
  if (filters.model && !PLATFORM_FILES[filters.model]) {
    throw new ErrorWithStatusCode('The requested platform has no supported HLX citation workbook', 400);
  }
  const query = context.data || {};
  if (query.agentTypes || query.agent_types || query.referralSource || query.referral_source
    || query.subpath || query.subPath) {
    throw new ErrorWithStatusCode('HLX citations do not support traffic or subpath filters', 400);
  }
  const configuredFolder = site.getConfig()?.getLlmoConfig()?.dataFolder;
  const folder = typeof configuredFolder === 'string'
    ? configuredFolder.replace(/^\/+|\/+$/g, '') : '';
  if (!folder || !folder.split('/').every((part) => (
    /^[a-zA-Z0-9_-]+$/.test(part)
  ))) {
    throw new ErrorWithStatusCode('HLX citation data folder is not configured', 503);
  }
  const base = new URL(site.getBaseURL());
  if (base.pathname !== '/' || base.search || base.hash) {
    throw new ErrorWithStatusCode('HLX citations require a root-domain site', 400);
  }
  const index = await readFile(context, folder, 'query-index.json');
  const paths = citationPaths(
    sheetRows(index),
    folder,
    filters.model,
    filters.startDate,
    filters.endDate,
  );
  const urls = new Map();
  await mapBounded(paths, 4, async ({ path, week }) => {
    const payload = await readFile(context, folder, path);
    const sheet = payload?.all ?? (payload?.[':type'] === 'sheet' ? payload : null);
    const rows = sheetRows(sheet);
    rows.forEach((row) => addRow(urls, row, base.hostname.replace(/^www\./, ''), filters, week));
  });
  return serializeUrls(urls, pagination, paths);
}
