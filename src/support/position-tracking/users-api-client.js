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

// @ts-check

import { endpointOf } from '../url-utils.js';
import { ElementsTransportError } from '../elements/errors.js';
import { readBoundedText } from '../elements/elements-transport.js';
import { stripTrailingSlash } from '../seo/domain-utils.js';
import { SeoNetworkError } from '../seo/errors.js';
import {
  PROJECTS_MAX_PAGES, PROJECTS_PAGE_SIZE, USERS_API_MAX_RESPONSE_BYTES,
} from '../seo/constants.js';
import { semrushOrigin, toTarget } from '../seo/metadata-client.js';

/**
 * @fileoverview Client of the Semrush Users API endpoints Position Tracking setup needs:
 * create a project, add/remove targets (search engine + device + location), add/remove
 * keywords, add/remove competitor domains ("benchmarks" upstream), look up locations and
 * publish the project's draft.
 *
 *   GET    {origin}/enterprise/users/api/v1/workspaces/light  (the caller's workspaces)
 *   GET    .../v1/locations
 *   GET    .../v2/workspaces/{ws}/projects                 (drafts included)
 *   GET    .../v1/workspaces/{ws}/projects/{pj}
 *   POST   .../v2/workspaces/{ws}/projects                 (creates a draft project)
 *   PUT    .../v2/workspaces/{ws}/projects/{pj}            (sets the domain on the draft)
 *   POST   .../v1/workspaces/{ws}/projects/{pj}/publish/async
 *   GET    .../v1/workspaces/{ws}/projects/{pj}/targets?live=false
 *   POST   .../v1/workspaces/{ws}/projects/{pj}/targets
 *   DELETE .../v1/workspaces/{ws}/projects/{pj}/targets/{tg}
 *   GET    .../v1/workspaces/{ws}/projects/{pj}/targets/{tg}/keywords?live=false
 *   POST   .../v1/workspaces/{ws}/projects/{pj}/targets/{tg}/keywords
 *   DELETE .../v1/workspaces/{ws}/projects/{pj}/targets/{tg}/keywords
 *   GET    .../v1/workspaces/{ws}/projects/{pj}/targets/{tg}/benchmarks?live=false
 *   POST   .../v1/workspaces/{ws}/projects/{pj}/targets/{tg}/benchmarks
 *   DELETE .../v1/workspaces/{ws}/projects/{pj}/targets/{tg}/benchmarks
 *
 * Paths and bodies mirror the Semrush Enterprise project wizard (frontend-foundation,
 * `modules/projectWizard/features/new-seo/api`). Edits land in the project's draft and become
 * live on publish, exactly as in the Semrush UI. Same IMS bearer and origin
 * (SEMRUSH_PROJECTS_BASE_URL) as the read-only SEO metadata client; a call is bounded by the
 * caller's time budget and never retried, because the writes are not idempotent.
 */

const USERS_API_PATH = '/enterprise/users/api';

/**
 * A project was created but its domain could not be set: the draft exists upstream, so the
 * caller needs its id to resume (`setProjectDomain`) instead of creating a second project.
 */
export class ProjectDomainNotSetError extends Error {
  /**
   * @param {string} projectId - id of the draft that exists upstream.
   * @param {unknown} cause - the failure of the domain update.
   */
  constructor(projectId, cause) {
    super('Project created without its domain', { cause });
    this.name = 'ProjectDomainNotSetError';
    this.projectId = projectId;
  }
}

const enc = (segment) => encodeURIComponent(String(segment ?? ''));

/** The URL with every workspace id segment removed, for error descriptors and logs. */
const redact = (url) => url.replace(/\/workspaces\/[^/?]+/g, '/workspaces/[redacted]');

/** Items of a `{ items[] }` list envelope; anything else is contract drift. */
/** Reading a whole keyword list to filter it: the page size asked of Semrush, and the pages. */
export const KEYWORD_SCAN_PAGE_SIZE = 1000;
export const KEYWORD_SCAN_MAX_PAGES = 20;

function itemsOf(body, method, endpoint) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.items)) {
    throw new ElementsTransportError(
      502,
      `Users API ${method} ${endpoint} answered an unexpected shape`,
      undefined,
      { method, endpoint },
    );
  }
  return body.items;
}

/** A Users API location, reduced to what the setup UI needs to build a target. */
export function toLocation(item) {
  const languages = Array.isArray(item?.languages) ? item.languages : [];
  const volumes = item?.volume_types && typeof item.volume_types === 'object' ? item.volume_types : {};
  return {
    id: item?.id ?? null,
    name: item?.name ?? null,
    type: item?.type ?? null,
    languages: languages.map((l) => ({ id: l?.id ?? null, name: l?.name ?? null })),
    // national / regional / local database codes the location supports.
    volumeTypes: Object.keys(volumes).filter((k) => typeof volumes[k] === 'string' && volumes[k]),
    database: typeof volumes.national === 'string' ? volumes.national : null,
  };
}

/** The product id of Semrush SEO Enterprise on a workspace. */
const SEO_PRODUCT = 'seo';

/**
 * A workspace of the caller's, reduced to what a picker needs. `parentTitle` tells apart
 * same-named sub-workspaces of different parents.
 */
export function toWorkspace(item) {
  return {
    id: item?.id ?? null,
    title: item?.title ?? null,
    parentId: item?.parent_id || null,
    parentTitle: item?.parent?.title || null,
    role: item?.role || null,
  };
}

/** A competitor ("benchmark" upstream). */
export function toCompetitor(item) {
  return {
    id: item?.id ?? null,
    domain: typeof item?.url === 'string' ? stripTrailingSlash(item.url) : null,
    color: item?.color || null,
  };
}

/** The setup form's target, in the Users API's create shape. */
export function toTargetDto(target) {
  return {
    name: target.engine,
    // The wizard's "mobile" is the API's "phone".
    device: target.device === 'mobile' ? 'phone' : target.device,
    location_id: target.locationId,
    language_id: target.languageId,
    volume_type: target.volumeType,
    ...(target.database ? { database: target.database } : {}),
  };
}

/**
 * Creates the per-request Position Tracking Users API client.
 *
 * @param {object} args
 * @param {object} args.env - reads SEMRUSH_PROJECTS_BASE_URL.
 * @param {string} args.imsToken - IMS user bearer token (without the `Bearer ` prefix).
 * @param {string} [args.workspaceId] - not needed by `listWorkspaces` and `searchLocations`.
 * @param {() => number} args.timeoutMs - remaining time budget for one call, in ms.
 */
export function createPositionTrackingUsersClient({
  env, imsToken, workspaceId, timeoutMs,
}) {
  const root = `${semrushOrigin(env)}${USERS_API_PATH}`;
  const ws = `workspaces/${enc(workspaceId)}`;

  /**
   * One Users API call. Returns the parsed body (or null on an empty one); a non-2xx answer is
   * raised as ElementsTransportError with the upstream body, a timeout as a 504 and an
   * unreachable upstream as SeoNetworkError.
   */
  async function call(method, url, body) {
    const startedAt = Date.now();
    const endpoint = endpointOf(redact(url));
    const requestInfo = () => ({
      method, endpoint, attempts: 1, durationMs: Date.now() - startedAt,
    });
    const budgetMs = timeoutMs();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), budgetMs);
    try {
      let response;
      let text;
      try {
        response = await fetch(url, {
          method,
          headers: {
            Authorization: `Bearer ${imsToken}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          signal: controller.signal,
        });
        text = await readBoundedText(response, USERS_API_MAX_RESPONSE_BYTES, requestInfo, 'Users API');
      } catch (e) {
        if (e?.name === 'AbortError') {
          throw new ElementsTransportError(
            504,
            `Users API ${method} ${endpoint} timed out after ${budgetMs}ms`,
            undefined,
            requestInfo(),
          );
        }
        if (e instanceof ElementsTransportError) {
          throw e;
        }
        throw new SeoNetworkError(e, requestInfo());
      }
      let parsed = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        // keep the raw text for the error body.
      }
      if (!response.ok) {
        throw new ElementsTransportError(
          response.status,
          `Users API ${method} ${endpoint} failed: ${response.status}`,
          parsed,
          requestInfo(),
        );
      }
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  }

  const project = (projectId) => `${root}/v1/${ws}/projects/${enc(projectId)}`;
  const target = (projectId, targetId) => `${project(projectId)}/targets/${enc(targetId)}`;

  return {
    /**
     * The workspaces the caller has a role in that have the SEO product, by title. The list is
     * Semrush's answer for the caller's own identity; nothing is added or assumed here.
     */
    async listWorkspaces() {
      const body = await call('GET', `${root}/v1/workspaces/light`);
      if (!Array.isArray(body)) {
        throw new ElementsTransportError(
          502,
          'Users API GET workspaces/light answered an unexpected shape',
          undefined,
          { method: 'GET', endpoint: 'workspaces/light' },
        );
      }
      return body
        .filter((item) => item?.id && Array.isArray(item.products)
          && item.products.includes(SEO_PRODUCT))
        .map(toWorkspace)
        .sort((a, b) => String(a.title ?? '').localeCompare(String(b.title ?? '')));
    },

    /** Locations matching `search`, optionally limited to one search engine. */
    async searchLocations(search, engine) {
      const query = new URLSearchParams();
      if (search) {
        // `q` is the current name; `location` is its deprecated alias in the Users API.
        query.set('q', search);
      }
      if (engine) {
        query.set('filter_engine', engine);
      }
      const body = await call('GET', `${root}/v1/locations?${query}`);
      // The Users API spec declares no success body. The answer seen so far wraps the items in
      // `result.locations`; the shapes `serenity/location-search.js` accepts are read as well.
      const inner = body?.result ?? body;
      const locations = Array.isArray(inner) ? inner
        : [inner?.locations, inner?.items, inner?.data].find(Array.isArray);
      return locations ? locations.map(toLocation) : [];
    },

    /**
     * The workspace's projects in upstream order, drafts included (a project without SEO
     * targets yet must be selectable for setup). Stops at {@link PROJECTS_MAX_PAGES} pages;
     * `truncated` says the workspace has more projects than were read.
     */
    async listProjects() {
      const projects = [];
      // Semrush has repeated a project across pages (seen in production): the list is keyed
      // by id, and the rows read, not the distinct projects, say when the listing is done.
      const seen = new Set();
      let rows = 0;
      let truncated = false;
      for (let page = 1; page <= PROJECTS_MAX_PAGES; page += 1) {
        const query = new URLSearchParams({
          page: String(page), limit: String(PROJECTS_PAGE_SIZE),
        });
        // Sequential on purpose: the page count is only known from the first answer.
        // eslint-disable-next-line no-await-in-loop
        const body = await call('GET', `${root}/v2/${ws}/projects?${query}`);
        const items = itemsOf(body, 'GET', 'projects');
        rows += items.length;
        for (const item of items) {
          if (!seen.has(item?.id)) {
            seen.add(item?.id);
            projects.push({
              id: item?.id,
              title: item?.title ?? null,
              domain: item?.domain ?? null,
              publishStatus: item?.publish_status ?? null,
            });
          }
        }
        const total = Number.isFinite(body?.total) ? body.total : 0;
        if (items.length === 0 || rows >= total) {
          break;
        }
        truncated = page === PROJECTS_MAX_PAGES;
      }
      return { projects, truncated };
    },

    /** The project (draft fields included), or null when it does not exist in the workspace. */
    async getProject(projectId) {
      try {
        const body = await call('GET', project(projectId));
        // Anything but the project itself (a non-JSON 200, another object) is not proof that
        // the project exists: callers decide on its domain.
        if (!body || typeof body !== 'object'
          || String(body.id).toLowerCase() !== String(projectId).toLowerCase()) {
          throw new ElementsTransportError(
            502,
            'Users API GET project answered an unexpected shape',
            undefined,
            { method: 'GET', endpoint: 'project' },
          );
        }
        return {
          id: body.id,
          title: body.title ?? null,
          domain: body.domain ?? null,
          publishStatus: body.publish_status ?? null,
        };
      } catch (e) {
        if (e instanceof ElementsTransportError && e.status === 404) {
          return null;
        }
        throw e;
      }
    },

    /**
     * Creates a draft project and sets its domain (the wizard's General step). The two calls
     * are not atomic upstream: when the second fails, the draft already exists and
     * {@link ProjectDomainNotSetError} carries its id.
     */
    async createProject({ title, domain }) {
      const created = await call('POST', `${root}/v2/${ws}/projects`, { title });
      const id = created?.id;
      if (!id) {
        throw new ElementsTransportError(502, 'Users API POST projects answered without an id');
      }
      try {
        await call('PUT', `${root}/v2/${ws}/projects/${enc(id)}`, { title, domain, draft: true });
      } catch (e) {
        throw new ProjectDomainNotSetError(id, e);
      }
      return {
        id, title, domain, publishStatus: created?.publish_status ?? 'draft',
      };
    },

    /**
     * Sets the title and domain on an existing project's draft (resumes a partial create).
     * `publishStatus` is the project's status before the call, reported back as is.
     */
    async setProjectDomain(projectId, { title, domain, publishStatus }) {
      await call('PUT', `${root}/v2/${ws}/projects/${enc(projectId)}`, { title, domain, draft: true });
      return {
        id: projectId, title, domain, publishStatus: publishStatus ?? 'draft',
      };
    },

    /** Publishes the project's draft; tracking starts with the next collection run. */
    async publishProject(projectId) {
      await call('POST', `${project(projectId)}/publish/async`, {});
    },

    /** The project's targets, drafts included. */
    async listTargets(projectId) {
      const body = await call('GET', `${project(projectId)}/targets?live=false&limit=10000`);
      return itemsOf(body, 'GET', 'targets').map(toTarget);
    },

    async createTargets(projectId, targets) {
      const body = await call('POST', `${project(projectId)}/targets`, {
        targets: targets.map(toTargetDto),
      });
      // The write has happened by now: an answer without `items` must not turn it into an
      // error the caller would retry (and create the targets twice).
      return Array.isArray(body?.items) ? body.items.map(toTarget) : [];
    },

    async deleteTarget(projectId, targetId) {
      await call('DELETE', target(projectId, targetId));
    },

    /**
     * One page of the target's keywords, drafts included, with the ids `deleteKeywords`
     * takes. `search` filters by keyword text.
     */
    async listKeywords(projectId, targetId, { page, limit, search }) {
      const read = async (upstreamPage, upstreamLimit) => {
        const query = new URLSearchParams({
          live: 'false', page: String(upstreamPage), limit: String(upstreamLimit),
        });
        const body = await call('GET', `${target(projectId, targetId)}/keywords?${query}`);
        const items = itemsOf(body, 'GET', 'keywords');
        return {
          keywords: items.map((item) => ({ id: item?.id ?? null, keyword: item?.name ?? null })),
          upstreamTotal: Number.isFinite(body.total) ? body.total : null,
        };
      };

      if (!search) {
        const { keywords, upstreamTotal } = await read(page, limit);
        return {
          keywords,
          // Without an upstream total, at least the keywords up to the end of this page exist.
          total: upstreamTotal ?? (page - 1) * limit + keywords.length,
          truncated: false,
        };
      }

      // Semrush ignores its own `name` filter on the draft list (seen in production), so the
      // whole list is read and filtered here. When the scan limit is reached before the end of
      // the list is confirmed, the answer says so.
      // Upper case, not lower: lower-casing is context-sensitive (a final Greek sigma), so two
      // spellings of one keyword could differ.
      const fold = (text) => String(text).normalize('NFC').toUpperCase();
      const needle = fold(search);
      const matches = [];
      let seen = 0;
      let truncated = false;
      for (let upstreamPage = 1; ; upstreamPage += 1) {
        // eslint-disable-next-line no-await-in-loop -- pages are read in order, one at a time
        const { keywords, upstreamTotal } = await read(upstreamPage, KEYWORD_SCAN_PAGE_SIZE);
        seen += keywords.length;
        matches.push(...keywords.filter((k) => k.keyword && fold(k.keyword).includes(needle)));
        if (keywords.length === 0 || (upstreamTotal !== null && seen >= upstreamTotal)) {
          break;
        }
        if (upstreamPage === KEYWORD_SCAN_MAX_PAGES) {
          truncated = true;
          break;
        }
      }
      return {
        keywords: matches.slice((page - 1) * limit, page * limit),
        total: matches.length,
        truncated,
      };
    },

    async addKeywords(projectId, targetId, keywords, tagIds = []) {
      await call('POST', `${target(projectId, targetId)}/keywords`, { keywords, tag_ids: tagIds });
    },

    async deleteKeywords(projectId, targetId, ids) {
      await call('DELETE', `${target(projectId, targetId)}/keywords`, { ids, all: false });
    },

    /** The target's competitors, drafts included. */
    async listCompetitors(projectId, targetId) {
      const body = await call('GET', `${target(projectId, targetId)}/benchmarks?live=false`);
      return itemsOf(body, 'GET', 'benchmarks').map(toCompetitor);
    },

    async addCompetitor(projectId, targetId, domain) {
      const body = await call('POST', `${target(projectId, targetId)}/benchmarks`, {
        url: domain, color: '', sync_enabled: true, tags: [],
      });
      return toCompetitor(body);
    },

    async deleteCompetitors(projectId, targetId, ids) {
      await call('DELETE', `${target(projectId, targetId)}/benchmarks`, { ids });
    },
  };
}
