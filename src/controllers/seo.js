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

import { authorizeOrgAccess } from '../support/org-access.js';
import { getBrandById } from '../support/brands-storage.js';
import { resolveSemrushImsToken } from '../support/utils.js';
import { ElementsTransportError } from '../support/elements/errors.js';
import { logUpstreamError } from '../support/serenity/upstream-log.js';
import { brandHosts } from '../support/seo/domain-utils.js';
import {
  SeoError, errorBody, invalidRequest, orgAccessError, responseTooLargeError, toSeoError,
} from '../support/seo/errors.js';
import { parseSeoQuery } from '../support/seo/query.js';
import { buildEnvelopeScope, resolveScope } from '../support/seo/scope-resolver.js';
import { createSeoSession } from '../support/seo/session.js';
import { elementsRequestLogContext } from '../support/elements/request-log-context.js';
import { createTimeBudget, requestArrivalMs } from '../support/seo/time-budget.js';
import { resolveSeoWorkspace } from '../support/seo/workspace-resolver.js';
import { isSerenityV2ActiveForOrg } from '../support/serenity/serenity-active.js';
import { createSerenityTransport } from '../support/serenity/rest-transport.js';
import {
  parseReportWorkspaceId, ReportScopeError, reportWorkspaceModelError, resolveBrandReportScope,
} from '../support/serenity/project-workspace.js';
import { SEO_OPERATIONS } from '../support/seo/operations/index.js';
import { createPositionTrackingUsersClient } from '../support/position-tracking/users-api-client.js';
import { requireOrgWorkspace } from '../support/position-tracking/org-workspaces.js';
import {
  MAX_ENVELOPE_BYTES, PROJECTS_MAX_PAGES, TRUNCATION_WARNED_MAX_WORKSPACES,
} from '../support/seo/constants.js';

/**
 * Workspaces whose truncated project list has been warned about in this process (the workspace
 * id is only a key here, never logged). A workspace that stays over the page cap would otherwise
 * log on every request; the set is bounded, the oldest entry making room for a new one.
 */
const warnedTruncations = new Set();

/**
 * @param {string} workspaceId
 * @returns {boolean} true the first time this process sees the workspace's list truncated.
 */
function firstTruncationOf(workspaceId) {
  if (warnedTruncations.has(workspaceId)) {
    return false;
  }
  if (warnedTruncations.size >= TRUNCATION_WARNED_MAX_WORKSPACES) {
    warnedTruncations.delete(warnedTruncations.values().next().value);
  }
  warnedTruncations.add(workspaceId);
  return true;
}

/**
 * SEO (organic search) read surface:
 *
 *   GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation
 *
 * One slim, read-only route over Semrush SEO Enterprise elements, with an allowlist of eight
 * operations (see `support/seo/operations/`). SpaceCat owns authorisation, the org-to-workspace
 * resolution, project/target/domain/tag/segment validation, the element ids and request grammar,
 * the parallel fan-out and light normalisation; the caller owns everything presentational.
 * No arbitrary element id or raw Semrush filter is ever accepted from a caller.
 *
 * Organization-level v2 uses live project mappings and caller workspace reachability.
 * Legacy organizations use `resolveSeoWorkspace` and the existing domain-based selection.
 * SEO project eligibility remains distinct from AI project catalog semantics.
 *
 * Time budget: the whole request answers within 22 s of its ARRIVAL (`support/seo/time-budget.js`):
 * the clock starts at the gateway's request time, so the wrappers and a cold start are inside it,
 * and the brand load, the token exchange, the metadata rounds and the legs each get what remains,
 * or answer 504 `upstreamTimeout` at once when too little is left to start them.
 *
 * Authorisation: the caller must have access to the organization (`authorizeOrgAccess`), and the
 * brand must belong to it. Semrush then authorises per user on every call, because the element
 * and metadata calls carry the user's own IMS token (the exchanged promise token), never an
 * admin key.
 *
 * @param {object} context - Request context (only used to build the factory).
 * @param {object} log - Logger.
 * @param {object} env - Environment variables.
 */
export default function SeoController(context, log, env) {
  /**
   * Maps an error onto the contract's `{ code, message, field? }` response, logging server-side
   * what the client must not see.
   */
  function errorResponse(e, reqCtx) {
    const error = e instanceof ReportScopeError
      ? new SeoError(e.status, e.code, e.message) : toSeoError(e);
    // An error already logged by the leg runner (with its upstream detail) is not logged again.
    if (!error.logged) {
      if (e instanceof ElementsTransportError) {
        logUpstreamError(log, 'SEO upstream error', e, reqCtx);
      } else if (!(e instanceof SeoError || e instanceof ReportScopeError) && error.status >= 500) {
        log.error(`SEO controller error ${JSON.stringify({ ...reqCtx, status: error.status, code: error.code })}`, e);
      } else if (error.status >= 500) {
        const detail = error.detail ? { detail: error.detail } : {};
        log.error(`SEO request failed ${JSON.stringify({
          ...reqCtx, status: error.status, code: error.code, ...detail,
        })}`);
      }
    }
    return createResponse(errorBody(error), error.status);
  }

  /**
   * The brand route's scope: the brand, the organization's SEO workspace (by live project
   * mapping in a project-mapped organization, `resolveSeoWorkspace` otherwise) and the
   * caller's IMS token.
   */
  async function resolveBrandScope(ctx, {
    access, budget, reqCtx, spec, requestUrl,
  }) {
    const { spaceCatId, brandId } = ctx.params;
    if (!isValidUUID(brandId)) {
      throw invalidRequest('brandId', 'brandId must be a UUID');
    }
    const postgrestClient = ctx?.dataAccess?.services?.postgrestClient;
    if (!postgrestClient?.from) {
      throw new SeoError(503, 'configurationError');
    }
    const brand = await budget.bound(
      'brand load',
      () => getBrandById(spaceCatId, brandId, postgrestClient),
    );
    if (!brand || brand.status === 'deleted') {
      throw new SeoError(404, 'brandNotFound');
    }

    // No SEO workspace for the org: a typed, cheap state, before any upstream call.
    const serenityV2 = await budget.bound(
      'workspace model',
      () => isSerenityV2ActiveForOrg(ctx, spaceCatId, log).catch((e) => {
        throw reportWorkspaceModelError(e, log, { ...reqCtx, source: 'seo' });
      }),
    );
    let workspace = serenityV2
      ? null : resolveSeoWorkspace(spaceCatId, brand, access.organization, { log });
    if (!serenityV2 && !workspace) {
      throw new SeoError(404, 'seoNotAvailable');
    }

    const query = parseSeoQuery(requestUrl, spec);

    const imsToken = await budget.bound(
      'promise-token exchange',
      () => resolveSemrushImsToken(ctx, log, 'seo'),
    );
    let authorizedProjectIds;
    if (serenityV2) {
      const scope = await budget.bound('project workspace scope', () => resolveBrandReportScope(ctx, {
        organization: access.organization,
        brandId,
        workspaceId: parseReportWorkspaceId(requestUrl),
        requestedProjectIds: query.projectId ? [query.projectId] : [],
        transport: createSerenityTransport({ env, imsToken }),
      }));
      workspace = { workspaceId: scope.workspaceId, source: 'project' };
      authorizedProjectIds = scope.mappedProjectIds;
    }
    return {
      workspace, hosts: brandHosts(brand), query, imsToken, authorizedProjectIds,
    };
  }

  /**
   * Runs one SEO operation.
   *
   * @param {object} ctx - Request context.
   * @param {object} [options]
   * @param {boolean} [options.workspaceScoped=false] - The workspace is the one named in the
   *   path and every SEO project in it is selectable; no brand is involved (see
   *   {@link getWorkspaceSeoOperation}).
   * @returns {Promise<Response>}
   */
  const runOperation = async (ctx, { workspaceScoped = false } = {}) => {
    // First thing: the budget runs from the request's arrival, which is before this handler.
    const handlerStartedAt = Date.now();
    const startedAt = requestArrivalMs(ctx, handlerStartedAt);
    const budget = createTimeBudget({ startedAt });
    const { spaceCatId, brandId, operation } = ctx?.params ?? {};
    const preHandlerMs = handlerStartedAt - startedAt;
    const reqCtx = {
      spaceCatId,
      ...(workspaceScoped ? {} : { brandId }),
      operation,
      requestId: ctx?.invocation?.id || 'unknown',
      ...(preHandlerMs > 0 ? { preHandlerMs } : {}),
    };
    try {
      // First, so a caller without access to the organization learns nothing else about the
      // route (a 403, never a 404 that tells an operation name is, or is not, served).
      const access = await authorizeOrgAccess(ctx, { routeLabel: 'seo-route' });
      if (access.error) {
        // The pre-flight's bodies are code-less `{ message }`; answer them with a code.
        throw orgAccessError(access.error.status);
      }
      if (typeof operation !== 'string' || !Object.hasOwn(SEO_OPERATIONS, operation)) {
        throw new SeoError(404, 'unknownOperation');
      }
      const { spec, run } = SEO_OPERATIONS[operation];
      const requestUrl = ctx?.request?.url ?? 'https://seo.invalid/';
      let workspace;
      let hosts;
      let query;
      let imsToken;
      let authorizedProjectIds;
      if (workspaceScoped) {
        // No brand: the caller names a workspace of the organization's Semrush family, and
        // Semrush decides per user (the calls carry the caller's own token) whether they may
        // read it.
        if (!isValidUUID(ctx.params.workspaceId)) {
          throw invalidRequest('workspaceId', 'workspaceId must be a UUID');
        }
        workspace = { workspaceId: ctx.params.workspaceId, source: 'brand' };
        hosts = new Set();
        query = parseSeoQuery(requestUrl, spec);
        imsToken = await budget.bound(
          'promise-token exchange',
          () => resolveSemrushImsToken(ctx, log, 'seo'),
        );
        // The workspace has to be the organization's linked workspace or one of its children.
        const token = imsToken;
        await requireOrgWorkspace({
          organization: access.organization,
          workspaceId: ctx.params.workspaceId,
          listWorkspaces: () => createPositionTrackingUsersClient({
            env, imsToken: token, timeoutMs: () => budget.callBudgetMs(),
          }).listWorkspaces(),
        });
      } else {
        ({
          workspace, hosts, query, imsToken, authorizedProjectIds,
        } = await resolveBrandScope(ctx, {
          access, budget, reqCtx, spec, requestUrl,
        }));
      }
      const session = createSeoSession({
        env,
        imsToken,
        workspaceId: workspace.workspaceId,
        budget,
        log,
        requestContext: elementsRequestLogContext(ctx, 'serenity-seo'),
      });
      // V2 mapping IDs supersede domain authority. Legacy shared workspaces still
      // restrict selection to projects of the brand's own domains.
      const resolved = await resolveScope({
        session,
        hosts,
        query,
        spec,
        limitToBrand: workspace.source !== 'brand',
        authorizedProjectIds,
      });
      if (resolved.projectsTruncated && firstTruncationOf(workspace.workspaceId)) {
        log.warn(`SEO project list truncated ${JSON.stringify({
          ...reqCtx, event: 'seo-projects-truncated', pageLimit: PROJECTS_MAX_PAGES,
        })}`);
      }
      // The legs start together: with less than the floor left none of them could finish, so
      // answer once instead of failing (and logging) every one of them.
      budget.assertRemaining();
      const {
        blocks, errors, effective, granularity,
      } = await run({
        session, query, resolved, log, reqCtx,
      });

      const json = JSON.stringify({
        operation,
        scope: buildEnvelopeScope({
          query, resolved, granularity, effective,
        }),
        blocks,
        partial: errors.length > 0,
        errors,
      });
      // The Lambda response limit is 6 MB; fail with a typed error rather than a gateway 502.
      // The table size guards (tooManyKeywords / tooManyRows) are the legs' own; this one is
      // about the whole response, whatever the operation. Serialised once, here, and sent as is.
      if (Buffer.byteLength(json) > MAX_ENVELOPE_BYTES) {
        throw responseTooLargeError(operation);
      }
      return new Response(json, {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    } catch (e) {
      return errorResponse(e, reqCtx);
    }
  };

  /**
   * GET /v2/orgs/:spaceCatId/brands/:brandId/serenity/seo/:operation
   * @param {object} ctx - Request context.
   * @returns {Promise<Response>}
   */
  const getSeoOperation = (ctx) => runOperation(ctx);

  /**
   * GET /v2/orgs/:spaceCatId/serenity/position-tracking/workspaces/:workspaceId/seo/:operation
   *
   * The same operations for the Position Tracking app, which is not tied to a brand: the
   * workspace is the one in the path (one of the caller's own, see
   * `PositionTrackingController.listWorkspaces`) and every SEO project in it is selectable.
   * Organization access is still required; Semrush authorises the workspace per user and a
   * workspace the caller cannot reach answers 403 `seoAccessDenied`.
   *
   * @param {object} ctx - Request context.
   * @returns {Promise<Response>}
   */
  const getWorkspaceSeoOperation = (ctx) => runOperation(ctx, { workspaceScoped: true });

  return { getSeoOperation, getWorkspaceSeoOperation };
}
