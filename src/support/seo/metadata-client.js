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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { ErrorWithStatusCode } from '../utils.js';
import { endpointOf } from '../url-utils.js';
import { ElementsTransportError } from '../elements/errors.js';
import { readBoundedText } from '../elements/elements-transport.js';
import { stripTrailingSlash } from './domain-utils.js';
import { SeoNetworkError } from './errors.js';
import {
  PROJECT_PUBLISH_STATUSES, PROJECTS_MAX_PAGES, PROJECTS_PAGE_SIZE, USERS_API_MAX_RESPONSE_BYTES,
} from './constants.js';

/**
 * @fileoverview Read-only client of the Semrush Users API metadata endpoints the SEO surface
 * needs to resolve a request: the workspace's projects, a project's targets, a target's
 * benchmarks (competitor domains) and a project's segments.
 *
 *   GET {SEMRUSH_PROJECTS_BASE_URL}/enterprise/users/api/v2/workspaces/{ws}/projects
 *   GET .../api/v1/workspaces/{ws}/projects/{pj}/targets
 *   GET .../api/v1/workspaces/{ws}/projects/{pj}/targets/{tg}/benchmarks
 *   GET .../api/v1/workspaces/{ws}/projects/{pj}/segments
 *
 * Same IMS bearer as the element calls. Every call is bounded by the caller's time budget and
 * is never retried (a 429 included), and results are memoised per client - the client is built
 * per request, so there is no cross-request cache. Failures are raised as
 * {@link ElementsTransportError} with the workspace id redacted from the descriptor; a call
 * that gets no answer at all (a rejected fetch) is raised as its `SeoNetworkError` subclass.
 */

const USERS_API_PATH = '/enterprise/users/api';

/**
 * Validates and returns the canonical https origin of SEMRUSH_PROJECTS_BASE_URL (the same
 * variable, and the same rules, as the Elements transport).
 * @param {object} env
 * @returns {string}
 */
export function semrushOrigin(env) {
  const raw = typeof env?.SEMRUSH_PROJECTS_BASE_URL === 'string'
    ? env.SEMRUSH_PROJECTS_BASE_URL.trim()
    : env?.SEMRUSH_PROJECTS_BASE_URL;
  if (!hasText(raw)) {
    throw new ErrorWithStatusCode('SEMRUSH_PROJECTS_BASE_URL is not set', 503);
  }
  let parsed;
  try {
    parsed = new URL(raw.replace(/\/$/, ''));
  } catch {
    throw new ErrorWithStatusCode('SEMRUSH_PROJECTS_BASE_URL is not a valid URL', 503);
  }
  if (parsed.protocol !== 'https:') {
    throw new ErrorWithStatusCode('SEMRUSH_PROJECTS_BASE_URL must use https', 503);
  }
  return `${parsed.protocol}//${parsed.host}`;
}

const enc = (segment) => encodeURIComponent(String(segment ?? ''));

/** The URL with every workspace id segment removed, for error descriptors and logs. */
const redact = (url) => url.replace(/\/workspaces\/[^/?]+/g, '/workspaces/[redacted]');

/** The request descriptor of a Users API GET, workspace id redacted (for errors and logs). */
const describeGet = (url) => ({ method: 'GET', endpoint: endpointOf(redact(url)) });

/** Items of a `{ page, total, items[] }` list envelope; anything else is contract drift. */
function itemsOf(body, requestInfo) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.items)) {
    throw new ElementsTransportError(
      502,
      `Users API GET ${requestInfo.endpoint} answered an unexpected shape`,
      undefined,
      requestInfo,
    );
  }
  return body.items;
}

/** @returns {number|null} the value when it is a finite number, else null. */
const numberOrNull = (value) => (Number.isFinite(value) ? value : null);

/** A target list item (the targets list, and a project's `targets_stats.target`). */
export function toTarget(item) {
  return {
    id: item?.id,
    engine: item?.name ?? null,
    device: item?.device ?? null,
    location: item?.location?.name ?? null,
    language: item?.language?.name ?? null,
    database: item?.database ?? null,
    keywordsCount: numberOrNull(item?.keywords_count),
    benchmarksCount: numberOrNull(item?.benchmarks_count),
  };
}

/**
 * A project list item, reduced to the fields the SEO surface uses. `defaultTarget` is the
 * list item's own `targets_stats.target` (the project's default target, the only one the list
 * carries), so describing every project's default target needs no per-project call.
 */
export function toProject(item) {
  const defaultTarget = item?.targets_stats?.target;
  return {
    id: item?.id,
    title: item?.title ?? null,
    domain: item?.domain ?? null,
    publishStatus: item?.publish_status ?? null,
    keywordsCount: numberOrNull(item?.keywords_count) ?? 0,
    targetsCount: numberOrNull(item?.targets_stats?.targets_count) ?? 0,
    defaultTargetId: defaultTarget?.id ?? null,
    defaultTarget: defaultTarget && typeof defaultTarget === 'object' ? toTarget(defaultTarget) : null,
    isFavorite: item?.favourite === true,
  };
}

/**
 * Creates the per-request metadata client.
 *
 * @param {object} args
 * @param {object} args.env - reads SEMRUSH_PROJECTS_BASE_URL.
 * @param {string} args.imsToken - IMS user bearer token (without the `Bearer ` prefix).
 * @param {string} args.workspaceId
 * @param {() => number} args.timeoutMs - remaining time budget for one call, in ms. A call is
 *   aborted when it elapses; the function itself raises when the budget is already spent.
 * @returns {{
 *   listProjects: () => Promise<object[]>,
 *   projectsTruncated: () => Promise<boolean>,
 *   listTargets: (projectId: string) => Promise<object[]>,
 *   listBenchmarks: (projectId: string, targetId: string) => Promise<Array<{domain: string}>>,
 *   listSegments: (projectId: string) => Promise<Array<{id: string, name: string|null}>>,
 * }}
 */
export function createSeoMetadataClient({
  env, imsToken, workspaceId, timeoutMs,
}) {
  const origin = semrushOrigin(env);
  const root = `${origin}${USERS_API_PATH}`;
  const workspacePath = `workspaces/${enc(workspaceId)}`;
  const memo = new Map();

  function once(key, load) {
    if (!memo.has(key)) {
      memo.set(key, load());
    }
    return memo.get(key);
  }

  async function getJson(url) {
    const startedAt = Date.now();
    const endpoint = endpointOf(redact(url));
    const requestInfo = () => ({
      method: 'GET',
      endpoint,
      attempts: 1,
      durationMs: Date.now() - startedAt,
    });
    const budgetMs = timeoutMs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    try {
      let response;
      let text;
      try {
        response = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${imsToken}`, Accept: 'application/json' },
          signal: controller.signal,
        });
        text = await readBoundedText(response, USERS_API_MAX_RESPONSE_BYTES, requestInfo, 'Users API');
      } catch (e) {
        if (e?.name === 'AbortError') {
          throw new ElementsTransportError(
            504,
            `Users API GET ${endpoint} timed out after ${budgetMs}ms`,
            undefined,
            requestInfo(),
          );
        }
        if (e instanceof ElementsTransportError) {
          throw e;
        }
        // Not an answer at all (a rejected fetch, a body cut off): the data source is
        // unreachable, which is an upstream failure wherever it surfaces.
        throw new SeoNetworkError(e, requestInfo());
      }
      let body = text;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        // keep the raw text: callers branch on the status first, then validate the shape.
      }
      if (!response.ok) {
        throw new ElementsTransportError(
          response.status,
          `Users API GET ${endpoint} failed: ${response.status}`,
          body,
          requestInfo(),
        );
      }
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Walks the workspace's projects, in the order the Users API returns them (the user's
   * favourites first, then the rest in title order - the order the Semrush UI uses for its own
   * default project). The order is preserved exactly; never re-sort. Only live projects are
   * requested, with the same `publish_status` filter the UI sends. `truncated` is true when the
   * walk stopped at the page cap with projects left.
   */
  function loadProjects() {
    return once('projects', async () => {
      const projects = [];
      let truncated = true;
      for (let page = 1; page <= PROJECTS_MAX_PAGES; page += 1) {
        const query = new URLSearchParams({
          page: String(page),
          limit: String(PROJECTS_PAGE_SIZE),
          publish_status: PROJECT_PUBLISH_STATUSES.join(','),
        });
        const url = `${root}/v2/${workspacePath}/projects?${query}`;
        // Sequential on purpose: the page count is only known from the first answer.
        // eslint-disable-next-line no-await-in-loop
        const body = await getJson(url);
        const items = itemsOf(body, describeGet(url));
        projects.push(...items.map(toProject));
        const total = Number.isFinite(body.total) ? body.total : 0;
        if (items.length === 0 || projects.length >= total) {
          truncated = false;
          break;
        }
      }
      return { projects, truncated };
    });
  }

  /** All projects of the workspace (see {@link loadProjects}). */
  async function listProjects() {
    return (await loadProjects()).projects;
  }

  /**
   * Whether {@link listProjects} stopped at the page cap with projects left, i.e. the list is
   * incomplete. Memoised with the list: no extra call.
   */
  async function projectsTruncated() {
    return (await loadProjects()).truncated;
  }

  function listTargets(projectId) {
    return once(`targets:${projectId}`, async () => {
      const url = `${root}/v1/${workspacePath}/projects/${enc(projectId)}/targets?limit=10000&live=true`;
      const body = await getJson(url);
      return itemsOf(body, describeGet(url)).map(toTarget);
    });
  }

  function listBenchmarks(projectId, targetId) {
    return once(`benchmarks:${projectId}:${targetId}`, async () => {
      const url = `${root}/v1/${workspacePath}/projects/${enc(projectId)}/targets/${enc(targetId)}/benchmarks?live=true`;
      const body = await getJson(url);
      return itemsOf(body, describeGet(url))
        .filter((item) => hasText(item?.url))
        .map((item) => ({ domain: stripTrailingSlash(item.url) }));
    });
  }

  function listSegments(projectId) {
    return once(`segments:${projectId}`, async () => {
      const url = `${root}/v1/${workspacePath}/projects/${enc(projectId)}/segments?limit=10000&page=1&live=true`;
      const body = await getJson(url);
      return itemsOf(body, describeGet(url))
        .filter((item) => hasText(item?.id))
        .map((item) => ({ id: item.id, name: item?.name ?? null }));
    });
  }

  return {
    listProjects, projectsTruncated, listTargets, listBenchmarks, listSegments,
  };
}
