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

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import AccessControlUtil from '../support/access-control-util.js';
import { authorizeOrgAccess } from '../support/org-access.js';
import { requireOrgCapability } from '../support/org-capability-gate.js';
import { resolveSemrushImsToken } from '../support/utils.js';
import { ElementsTransportError } from '../support/elements/errors.js';
import { logUpstreamError } from '../support/serenity/upstream-log.js';
import { hostOf, normalizeProjectDomain } from '../support/seo/domain-utils.js';
import {
  SeoError, errorBody, invalidRequest, orgAccessError, toSeoError,
} from '../support/seo/errors.js';
import { createTimeBudget, requestArrivalMs } from '../support/seo/time-budget.js';
import {
  createPositionTrackingUsersClient, ProjectDomainNotSetError,
} from '../support/position-tracking/users-api-client.js';
import {
  familyOf, linkedWorkspaceId, requireOrgWorkspace,
} from '../support/position-tracking/org-workspaces.js';

export const PT_ENGINES = Object.freeze(['google', 'bing', 'baidu']);
export const PT_DEVICES = Object.freeze(['desktop', 'mobile', 'tablet']);
export const PT_VOLUME_TYPES = Object.freeze(['national', 'regional', 'local']);
export const MAX_TARGETS_PER_REQUEST = 10;
export const MAX_KEYWORDS_PER_REQUEST = 1000;
export const MAX_KEYWORD_LENGTH = 255;
export const KEYWORDS_PAGE_SIZE = 100;
export const KEYWORDS_MAX_PAGE_SIZE = 1000;
const TITLE_MIN = 2;
const TITLE_MAX = 128;

const WRITE_ROUTE = 'WRITE /v2/orgs/:spaceCatId/serenity/position-tracking/...';

/**
 * Position Tracking setup surface (Semrush Users API, product `seo`):
 *
 *   GET    /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces
 *   GET    /v2/orgs/:spaceCatId/serenity/position-tracking/locations
 *   GET    .../position-tracking/workspaces/:workspaceId/projects
 *   POST   .../workspaces/:workspaceId/projects
 *   POST   .../workspaces/:workspaceId/projects/:projectId/publish
 *   GET    .../workspaces/:workspaceId/projects/:projectId/targets
 *   POST   .../workspaces/:workspaceId/projects/:projectId/targets
 *   DELETE .../workspaces/:workspaceId/projects/:projectId/targets/:targetId
 *   GET    .../workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords
 *   POST   .../workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords
 *   DELETE .../workspaces/:workspaceId/projects/:projectId/targets/:targetId/keywords
 *   GET    .../workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors
 *   POST   .../workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors
 *   DELETE .../workspaces/:workspaceId/projects/:projectId/targets/:targetId/competitors
 *
 * The read side (rankings, share of voice, competitor comparison) is
 * `GET .../workspaces/:workspaceId/seo/:operation` (see
 * `SeoController.getWorkspaceSeoOperation`).
 *
 * Position Tracking is not tied to a brand. The caller works in the Semrush workspaces their
 * own identity can reach: `workspaces` lists them, and every other route names one in its
 * path. SpaceCat checks access to the organization (and, for a write, `llmo/can_configure`
 * on it) and the shape of the request; which workspaces and projects the caller may read or
 * change is Semrush's decision, made per user on every call, because each call carries the
 * caller's own IMS token (the exchanged promise token), never an admin key. A workspace the
 * caller cannot reach answers 403 `seoAccessDenied`.
 *
 * @param {object} context - Request context (only used to build the factory).
 * @param {object} log - Logger.
 * @param {object} env - Environment variables.
 */
export default function PositionTrackingController(context, log, env) {
  function errorResponse(e, reqCtx) {
    if (e instanceof ProjectDomainNotSetError) {
      // The draft exists upstream without its domain. The id goes back to the caller so the
      // retry resumes that draft (`projectId` on the create body) instead of creating another.
      logUpstreamError(log, 'Position tracking project created without its domain', e.cause, {
        ...reqCtx, projectId: e.projectId,
      });
      // A timeout stays a 504 (the update may still have landed); anything else is a 502.
      return createResponse({
        code: 'projectDomainNotSet',
        message: 'The project was created but its domain could not be set; retry with its projectId',
        projectId: e.projectId,
      }, toSeoError(e.cause).status === 504 ? 504 : 502);
    }
    let error;
    // A 400 can also be a workspace state the SEO mapping names (the workspace has no SEO
    // product): only a 4xx it does not recognise is a refused change.
    const refused = e instanceof ElementsTransportError && [400, 409, 422].includes(e.status)
      && toSeoError(e).code !== 'seoProductNotEnabled';
    if (refused) {
      // The Users API refused the change (validation, a plan limit, a duplicate). The upstream
      // text can name workspace internals, so it is logged, never echoed.
      error = new SeoError(422, 'upstreamRejected', 'The data source rejected the change', {
        upstreamStatus: e.status,
      });
      logUpstreamError(log, 'Position tracking change rejected upstream', e, reqCtx);
      error.logged = true;
    } else {
      error = toSeoError(e);
    }
    if (!error.logged) {
      if (e instanceof ElementsTransportError) {
        logUpstreamError(log, 'Position tracking upstream error', e, reqCtx);
      } else if (error.status >= 500) {
        log.error(`Position tracking request failed ${JSON.stringify({
          ...reqCtx, status: error.status, code: error.code,
        })}`, e);
      }
    }
    return createResponse(errorBody(error), error.status);
  }

  /** Org access; answers the organization. */
  async function resolveOrganization(ctx) {
    const access = await authorizeOrgAccess(ctx, { routeLabel: 'position-tracking-route' });
    if (access.error) {
      throw orgAccessError(access.error.status);
    }
    return access.organization;
  }

  /**
   * The Users API client for the request: the caller's IMS token and, for a workspace route,
   * the workspace named in the path. That workspace has to be the one linked to the
   * organization or one of its sub-workspaces.
   */
  async function resolveClient(ctx, budget, { workspace, organization }) {
    let workspaceId;
    if (workspace) {
      workspaceId = ctx?.params?.workspaceId;
      if (!isValidUUID(workspaceId)) {
        throw invalidRequest('workspaceId', 'workspaceId must be a UUID');
      }
    }
    const imsToken = await budget.bound(
      'promise-token exchange',
      () => resolveSemrushImsToken(ctx, log, 'seo'),
    );
    const clientFor = (id) => createPositionTrackingUsersClient({
      env,
      imsToken,
      workspaceId: id,
      timeoutMs: () => budget.callBudgetMs(),
    });
    if (workspace) {
      await requireOrgWorkspace({
        organization,
        workspaceId,
        listWorkspaces: () => clientFor(undefined).listWorkspaces(),
      });
    }
    return clientFor(workspaceId);
  }

  /** The project, when it exists in the workspace. */
  async function requireProject(client, projectId) {
    if (!isValidUUID(projectId)) {
      throw invalidRequest('projectId', 'projectId must be a UUID');
    }
    const project = await client.getProject(projectId);
    if (!project) {
      throw new SeoError(404, 'projectNotAllowed');
    }
    return project;
  }

  function requireTargetId(targetId) {
    if (!isValidUUID(targetId)) {
      throw invalidRequest('targetId', 'targetId must be a UUID');
    }
    return targetId;
  }

  function stringList(value, field, { max, maxLength = MAX_KEYWORD_LENGTH }) {
    if (!Array.isArray(value) || value.length === 0) {
      throw invalidRequest(field, `${field} must be a non-empty array`);
    }
    if (value.length > max) {
      throw invalidRequest(field, `${field} accepts at most ${max} items`);
    }
    const cleaned = value.map((v) => (typeof v === 'string' ? v.trim() : ''));
    if (cleaned.some((v) => !v || v.length > maxLength)) {
      throw invalidRequest(field, `${field} items must be non-empty strings of at most ${maxLength} characters`);
    }
    return [...new Set(cleaned)];
  }

  function parseTarget(raw, index) {
    const field = `targets[${index}]`;
    if (!raw || typeof raw !== 'object') {
      throw invalidRequest(field, `${field} must be an object`);
    }
    const {
      engine, device, locationId, languageId, volumeType, database,
    } = raw;
    if (!PT_ENGINES.includes(engine)) {
      throw invalidRequest(`${field}.engine`, `engine must be one of ${PT_ENGINES.join(', ')}`);
    }
    if (!PT_DEVICES.includes(device)) {
      throw invalidRequest(`${field}.device`, `device must be one of ${PT_DEVICES.join(', ')}`);
    }
    if (!Number.isInteger(locationId) || locationId <= 0) {
      throw invalidRequest(`${field}.locationId`, 'locationId must be a positive integer');
    }
    if (!Number.isInteger(languageId) || languageId <= 0) {
      throw invalidRequest(`${field}.languageId`, 'languageId must be a positive integer');
    }
    if (!PT_VOLUME_TYPES.includes(volumeType)) {
      throw invalidRequest(`${field}.volumeType`, `volumeType must be one of ${PT_VOLUME_TYPES.join(', ')}`);
    }
    if (database !== undefined && (typeof database !== 'string' || !/^[a-z-]{2,12}$/.test(database))) {
      throw invalidRequest(`${field}.database`, 'database must be a Semrush database code');
    }
    return {
      engine, device, locationId, languageId, volumeType, ...(database ? { database } : {}),
    };
  }

  /**
   * Builds a handler: org access, then (when `write`) `llmo/can_configure` on the
   * organization, then the client; runs `action` and answers its result as JSON with `status`.
   * `workspace: false` is for the routes that are not about one workspace.
   */
  function handler(action, { write = false, status = 200, workspace = true } = {}) {
    return async (ctx) => {
      const reqCtx = {
        spaceCatId: ctx?.params?.spaceCatId,
        requestId: ctx?.invocation?.id || 'unknown',
      };
      try {
        const budget = createTimeBudget({ startedAt: requestArrivalMs(ctx, Date.now()) });
        const organization = await resolveOrganization(ctx);
        if (write) {
          const denied = await requireOrgCapability({
            context: ctx,
            accessControlUtil: AccessControlUtil.fromContext(ctx),
            organization,
            capability: 'llmo/can_configure',
            route: WRITE_ROUTE,
            legacy: 'llmo-admin',
            log,
          });
          if (denied) {
            // The gate answers `{ message }`; these routes document `{ code, message }`.
            const { message } = await denied.json().catch(() => ({}));
            return createResponse({
              code: denied.status === 503 ? 'authorizationUnavailable' : 'capabilityRequired',
              message: message ?? 'Not allowed',
            }, denied.status);
          }
        }
        const client = await resolveClient(ctx, budget, { workspace, organization });
        const result = await action(ctx, client, organization);
        return result === undefined
          ? new Response(null, { status: 204 })
          : createResponse(result, status);
      } catch (e) {
        return errorResponse(e, reqCtx);
      }
    };
  }

  /**
   * The workspace linked to the organization and its sub-workspaces, as far as the caller has
   * a role in them and they have the SEO product; the linked workspace first.
   */
  const listWorkspaces = handler(async (ctx, client, organization) => {
    const parentId = linkedWorkspaceId(organization);
    if (!parentId) {
      // Nothing to read from Semrush: the organization has no workspace to choose from.
      return { workspaces: [], linkedWorkspaceId: null };
    }
    return {
      workspaces: familyOf(parentId, await client.listWorkspaces()),
      linkedWorkspaceId: parentId,
    };
  }, { workspace: false });

  const searchLocations = handler(async (ctx, client) => {
    const url = new URL(ctx?.request?.url ?? 'https://pt.invalid/');
    const q = (url.searchParams.get('q') ?? '').trim();
    const engine = url.searchParams.get('engine') ?? undefined;
    if (q.length < 2 || q.length > 100) {
      throw invalidRequest('q', 'q must be 2 to 100 characters');
    }
    if (engine !== undefined && !PT_ENGINES.includes(engine)) {
      throw invalidRequest('engine', `engine must be one of ${PT_ENGINES.join(', ')}`);
    }
    return { locations: await client.searchLocations(q, engine) };
  }, { workspace: false });

  // `truncated`: the workspace has more projects than one request reads, so the caller must
  // not treat the list as complete.
  const listProjects = handler(async (ctx, client) => client.listProjects());

  const createProject = handler(async (ctx, client) => {
    const title = typeof ctx?.data?.title === 'string' ? ctx.data.title.trim() : '';
    if (title.length < TITLE_MIN || title.length > TITLE_MAX) {
      throw invalidRequest('title', `title must be ${TITLE_MIN} to ${TITLE_MAX} characters`);
    }
    const domain = hostOf(String(ctx?.data?.domain ?? '').includes('://') ? ctx.data.domain : `https://${ctx?.data?.domain ?? ''}`);
    if (!domain) {
      throw invalidRequest('domain', 'domain must be a hostname');
    }
    const resumeId = ctx?.data?.projectId;
    if (resumeId === undefined) {
      return { project: await client.createProject({ title, domain }) };
    }
    // Resumes a draft an earlier create left without its domain (502/504
    // `projectDomainNotSet`). Only a project of the workspace that is still domainless, or
    // already on this domain, qualifies: any other project is someone's configured project.
    if (!isValidUUID(resumeId)) {
      throw invalidRequest('projectId', 'projectId must be a UUID');
    }
    const existing = await client.getProject(resumeId);
    const existingDomain = existing ? normalizeProjectDomain(existing.domain) : null;
    if (!existing || (existingDomain && existingDomain !== domain)) {
      throw new SeoError(404, 'projectNotAllowed');
    }
    return {
      project: await client.setProjectDomain(existing.id, {
        title, domain, publishStatus: existing.publishStatus,
      }),
    };
  }, { write: true, status: 201 });

  const publishProject = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    await client.publishProject(project.id);
    return { projectId: project.id, status: 'publishing' };
  }, { write: true, status: 202 });

  const listTargets = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    return { project, targets: await client.listTargets(project.id) };
  });

  const createTargets = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    const raw = ctx?.data?.targets;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TARGETS_PER_REQUEST) {
      throw invalidRequest('targets', `targets must be an array of 1 to ${MAX_TARGETS_PER_REQUEST} targets`);
    }
    const targets = raw.map(parseTarget);
    return { targets: await client.createTargets(project.id, targets) };
  }, { write: true, status: 201 });

  const deleteTarget = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    await client.deleteTarget(project.id, requireTargetId(ctx.params.targetId));
  }, { write: true });

  /** A positive integer query parameter, `fallback` when absent. */
  function positiveInt(url, name, fallback, max) {
    const raw = url.searchParams.get(name);
    if (raw === null) {
      return fallback;
    }
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || value < 1 || value > max) {
      throw invalidRequest(name, `${name} must be an integer from 1 to ${max}`);
    }
    return value;
  }

  // The keyword ids are what `deleteKeywords` takes: without this list a caller could not
  // name the keywords to remove.
  const listKeywords = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    const targetId = requireTargetId(ctx.params.targetId);
    const url = new URL(ctx?.request?.url ?? 'https://pt.invalid/');
    const page = positiveInt(url, 'page', 1, 100000);
    const limit = positiveInt(url, 'limit', KEYWORDS_PAGE_SIZE, KEYWORDS_MAX_PAGE_SIZE);
    const search = (url.searchParams.get('q') ?? '').trim();
    if (search.length > MAX_KEYWORD_LENGTH) {
      throw invalidRequest('q', `q must be at most ${MAX_KEYWORD_LENGTH} characters`);
    }
    const { keywords, total, truncated } = await client.listKeywords(
      project.id,
      targetId,
      { page, limit, search },
    );
    return {
      keywords, total, page, limit, truncated,
    };
  });

  const addKeywords = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    const targetId = requireTargetId(ctx.params.targetId);
    const keywords = stringList(ctx?.data?.keywords, 'keywords', { max: MAX_KEYWORDS_PER_REQUEST });
    const rawTagIds = ctx?.data?.tagIds;
    // No tags is a valid choice: an empty array is the same as leaving the field out.
    const tagIds = rawTagIds === undefined || (Array.isArray(rawTagIds) && rawTagIds.length === 0)
      ? [] : stringList(rawTagIds, 'tagIds', { max: 100, maxLength: 64 });
    await client.addKeywords(project.id, targetId, keywords, tagIds);
    return { added: keywords.length };
  }, { write: true, status: 201 });

  const deleteKeywords = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    const targetId = requireTargetId(ctx.params.targetId);
    const ids = stringList(ctx?.data?.ids, 'ids', { max: MAX_KEYWORDS_PER_REQUEST, maxLength: 64 });
    await client.deleteKeywords(project.id, targetId, ids);
  }, { write: true });

  const listCompetitors = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    const targetId = requireTargetId(ctx.params.targetId);
    return { competitors: await client.listCompetitors(project.id, targetId) };
  });

  const addCompetitor = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    const targetId = requireTargetId(ctx.params.targetId);
    const raw = String(ctx?.data?.domain ?? '');
    const domain = hostOf(raw.includes('://') ? raw : `https://${raw}`);
    if (!domain) {
      throw invalidRequest('domain', 'domain must be a hostname');
    }
    if (domain === normalizeProjectDomain(project.domain)) {
      throw invalidRequest('domain', 'domain is the project\'s own domain');
    }
    return { competitor: await client.addCompetitor(project.id, targetId, domain) };
  }, { write: true, status: 201 });

  const deleteCompetitors = handler(async (ctx, client) => {
    const project = await requireProject(client, ctx.params.projectId);
    const targetId = requireTargetId(ctx.params.targetId);
    const ids = stringList(ctx?.data?.ids, 'ids', { max: 100, maxLength: 64 });
    await client.deleteCompetitors(project.id, targetId, ids);
  }, { write: true });

  return {
    listWorkspaces,
    searchLocations,
    listProjects,
    createProject,
    publishProject,
    listTargets,
    createTargets,
    deleteTarget,
    listKeywords,
    addKeywords,
    deleteKeywords,
    listCompetitors,
    addCompetitor,
    deleteCompetitors,
  };
}
