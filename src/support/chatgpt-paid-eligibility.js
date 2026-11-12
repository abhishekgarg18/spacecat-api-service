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

import { listBrandIdsForSite } from './brands-storage.js';
import { mapWithConcurrency } from './elements/concurrency.js';
import { buildPromptsPayload, transformPromptsResponse } from './elements/definitions/index.js';
import { ELEMENT_IDS } from './elements/element-ids.js';
import { createElementsTransport } from './elements/elements-transport.js';
import { elementsRequestLogContext } from './elements/request-log-context.js';
import { ElementsTransportError } from './elements/errors.js';
import { isPayingLlmoSite } from './prompt-suggestion-schedules.js';
import { resolveProjects } from './serenity/resolve-projects.js';
import { createSerenityTransport, redactUpstreamMessage } from './serenity/rest-transport.js';
import { isSerenityActiveForBrand, isSerenityV2ActiveForOrg } from './serenity/serenity-active.js';
import { resolveBrandWorkspace } from './serenity/workspace-resolver.js';
import { validateProjectWorkspace } from './serenity/project-workspace.js';
import {
  ErrorWithStatusCode,
  getRawPromiseToken,
  parseCommaSeparatedEnvList,
  resolveSemrushImsToken,
} from './utils.js';

// Semrush AI-model catalog key for ChatGPT Paid (opt-in per market, never a default model).
export const CHATGPT_PAID_MODEL_KEY = 'chatgpt-paid';

// Comma-separated site IDs that keep ChatGPT Paid when brand presence is not on Semrush.
export const CHATGPT_PAID_SITE_IDS_ENV = 'GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS';

// GeoExperiment metadata key holding the decision and the Semrush evidence behind it.
export const CHATGPT_PAID_ELIGIBILITY_METADATA_KEY = 'chatgptPaidEligibility';

// Runs inside the deploy request, so fail fast instead of the transport's 30s default.
const PROMPTS_TIMEOUT_MS = 10000;

// A project has far fewer AI models than this, so one page covers them.
const AI_MODELS_LIMIT = 100;

async function listBrandProjectIds(context, brandId) {
  const rows = await context.dataAccess.BrandSemrushProject.allByBrandId(brandId);
  return [...new Set(rows
    .filter((row) => !row.getDeletedAt?.())
    .map((row) => row.getSemrushProjectId())
    .filter(hasText))];
}

async function projectChatgptPaidModel(transport, workspaceId, projectId) {
  const resp = await transport.listAiModels(workspaceId, projectId, {
    limit: AI_MODELS_LIMIT, draft: false,
  });
  const items = Array.isArray(resp?.items) ? resp.items : [];
  const row = items.find((item) => item?.model?.key === CHATGPT_PAID_MODEL_KEY);
  // Metadata is returned to clients unfiltered, so store only the fields we need.
  const chatgptPaid = row ? {
    id: row.id,
    model: { id: row.model.id, key: row.model.key, name: row.model.name ?? null },
    prompts_count: row.prompts_count,
  } : null;
  return { projectId, chatgptPaid };
}

// Published ai_models with prompts on chatgpt-paid means the brand runs prompts on ChatGPT Paid.
async function brandTracksViaProjectEngine(context, transport, brand) {
  const projectIds = brand.serenityV2
    ? brand.projectIds ?? await listBrandProjectIds(context, brand.brandId)
    : (await resolveProjects(transport, brand.workspaceId)).map((project) => String(project.id));
  const projects = await Promise.all(projectIds.map(
    (projectId) => projectChatgptPaidModel(transport, brand.workspaceId, projectId),
  ));
  return {
    tracked: projects.some(({ chatgptPaid }) => chatgptPaid?.prompts_count > 0),
    projects,
  };
}

// The Prompts element is the configured prompt roster, so a non-empty chatgpt-paid result
// means the brand runs prompts on ChatGPT Paid.
async function brandTracksViaElements(context, transport, brand) {
  let projectIds = [];
  if (brand.serenityV2) {
    projectIds = brand.projectIds ?? await listBrandProjectIds(context, brand.brandId);
    // A v2 workspace can contain projects belonging to other brands.
    if (projectIds.length === 0) {
      return { tracked: false, projectIds, promptRowsReturned: null };
    }
  }
  const raw = await transport.fetchElement(
    brand.workspaceId,
    ELEMENT_IDS.PROMPTS,
    buildPromptsPayload({ model: CHATGPT_PAID_MODEL_KEY, projectIds }),
    { timeoutMs: PROMPTS_TIMEOUT_MS },
  );
  const promptRowsReturned = transformPromptsResponse(raw).count;
  return { tracked: promptRowsReturned > 0, projectIds, promptRowsReturned };
}

// Upstream error messages embed gateway URLs and workspace IDs; those stay in the logs only.
function safeUpstreamMessage(error) {
  const isAuth = error?.status === 401 || error?.status === 403;
  const message = error instanceof ElementsTransportError
    ? `Upstream ${isAuth ? 'authorization' : 'request'} failed`
    : redactUpstreamMessage(error);
  return Number.isInteger(error?.status) ? `${message} (${error.status})` : message;
}

// Project Engine accepts only a user IMS token, so it is usable only when the caller sent one.
async function createProjectEngineTransport(context, siteLabel) {
  if (getRawPromiseToken(context) === undefined) {
    return { transport: null, promiseToken: 'absent' };
  }
  try {
    const imsToken = await resolveSemrushImsToken(context, context.log, 'chatgpt-paid-eligibility');
    return {
      transport: createSerenityTransport({ env: context.env, imsToken }),
      promiseToken: 'exchanged',
    };
  } catch (error) {
    context.log.warn(`[edge-geo-exp] Could not use x-promise-token for site ${siteLabel}; falling back to Semrush Elements: ${error.message}`);
    return { transport: null, promiseToken: 'exchange-failed', promiseTokenError: error.message };
  }
}

// Never throws: a brand whose lookups all fail is returned with `lookupError`.
async function brandTracksChatgptPaid(context, transports, brand, siteLabel) {
  const { brandId, mode, workspaceId } = brand;
  if (brand.workspaceError) {
    transports.proofErrors.set(brandId, brand.workspaceError);
    return {
      brandId,
      mode,
      workspaceId,
      source: null,
      tracked: false,
      lookupError: safeUpstreamMessage(brand.workspaceError),
    };
  }
  if (brand.serenityV2) {
    if (!transports.projectEngine) {
      return {
        brandId,
        mode,
        workspaceId,
        source: null,
        tracked: false,
        requiresPromiseToken: true,
        lookupError: 'V2 workspace reachability requires an IMS-authenticated transport',
      };
    }
    try {
      await validateProjectWorkspace(
        { getSemrushWorkspaceId: () => brand.parentWorkspaceId },
        workspaceId,
        transports.projectEngine,
      );
    } catch (error) {
      transports.proofErrors.set(brandId, error);
      return {
        brandId,
        mode,
        workspaceId,
        source: null,
        tracked: false,
        lookupError: safeUpstreamMessage(error),
      };
    }
  }
  let projectEngineError;
  if (transports.projectEngine) {
    try {
      const result = await brandTracksViaProjectEngine(context, transports.projectEngine, brand);
      return {
        brandId, mode, workspaceId, source: 'project-engine', ...result,
      };
    } catch (error) {
      projectEngineError = safeUpstreamMessage(error);
      context.log.warn(`[edge-geo-exp] Project Engine lookup failed for brand ${brandId} on site ${siteLabel}; falling back to Semrush Elements: ${error.message}`);
    }
  }
  try {
    const result = await brandTracksViaElements(context, transports.elements(), brand);
    return {
      brandId, mode, workspaceId, source: 'elements', ...(projectEngineError && { projectEngineError }), ...result,
    };
  } catch (error) {
    context.log.warn(`[edge-geo-exp] Semrush Elements lookup failed for brand ${brandId} on site ${siteLabel}: ${error.message}`);
    const projectEngineDetail = projectEngineError ? `Project Engine: ${projectEngineError}; ` : '';
    return {
      brandId,
      mode,
      workspaceId,
      source: null,
      tracked: false,
      lookupError: `${projectEngineDetail}Elements: ${safeUpstreamMessage(error)}`,
    };
  }
}

// Same rule as the Serenity routes: a brand is on Semrush only when the flag is on AND a
// workspace resolves; otherwise its brand presence runs on DRS. An unreadable flag throws
// instead of reading as off, so the brand is never misfiled as DRS.
async function resolveSemrushBrand(context, organizationId, brandId) {
  if (!await isSerenityActiveForBrand(
    context,
    organizationId,
    brandId,
    context.log,
    { failClosed: true },
  )) {
    return null;
  }
  try {
    if (await isSerenityV2ActiveForOrg(context, organizationId)) {
      const projectIds = await listBrandProjectIds(context, brandId);
      const targets = new Map();
      const failures = [];
      await mapWithConcurrency(projectIds, 1, async (projectId) => {
        try {
          const resolved = await resolveBrandWorkspace(
            context,
            organizationId,
            brandId,
            { projectId },
          );
          if (!resolved.serenityV2) {
            throw new ErrorWithStatusCode('Workspace model changed during eligibility lookup', 409);
          }
          const target = targets.get(resolved.workspaceId) ?? {
            brandId,
            mode: 'subworkspace',
            workspaceId: resolved.workspaceId,
            parentWorkspaceId: resolved.parentWorkspaceId,
            serenityV2: true,
            projectIds: [],
          };
          target.projectIds.push(projectId);
          targets.set(resolved.workspaceId, target);
        } catch (workspaceError) {
          failures.push({ brandId, mode: 'subworkspace', workspaceError });
        }
      });
      if (targets.size || failures.length) {
        return { targets: [...targets.values(), ...failures] };
      }
    }
    const {
      workspaceId, parentWorkspaceId, serenityV2,
    } = await resolveBrandWorkspace(context, organizationId, brandId);
    return hasText(workspaceId) ? {
      brandId, mode: 'subworkspace', workspaceId, parentWorkspaceId, serenityV2,
    } : null;
  } catch (workspaceError) {
    return { brandId, mode: 'subworkspace', workspaceError };
  }
}

/**
 * Per-brand ChatGPT Paid lookups for the site's brand presence in Semrush.
 * `brands` is null when the site has no linked brand or any linked brand runs on DRS
 * (`reason` says which); otherwise one evidence entry per brand.
 */
async function lookUpSemrushBrands(site, context, siteLabel) {
  const { dataAccess, env } = context;
  const organizationId = site.getOrganizationId();
  const brandIds = [...await listBrandIdsForSite(
    organizationId,
    site.getId(),
    dataAccess.services?.postgrestClient,
  )];
  if (brandIds.length === 0) {
    return { brands: null, reason: 'no linked brand' };
  }

  const semrushBrands = await Promise.all(
    brandIds.map((brandId) => resolveSemrushBrand(context, organizationId, brandId)),
  );
  const drsBrandIds = brandIds.filter((_, i) => semrushBrands[i] === null);
  if (drsBrandIds.length > 0) {
    return { brands: null, reason: `brand(s) ${drsBrandIds.join(', ')} not on Semrush` };
  }

  const { transport: projectEngine, ...promiseTokenStatus } = await createProjectEngineTransport(
    context,
    siteLabel,
  );
  let elementsTransport;
  const transports = {
    projectEngine,
    proofErrors: new Map(),
    // Server-side S2S credential, created only when a brand falls back to Elements.
    elements: () => {
      elementsTransport ??= createElementsTransport({
        env,
        isS2SConsumer: true,
        maxRetries: 0,
        log: context.log,
        requestContext: {
          ...elementsRequestLogContext(context, 'chatgpt-paid-eligibility'),
          spaceCatId: organizationId,
          siteId: site.getId(),
        },
      });
      return elementsTransport;
    },
  };
  const brands = await Promise.all(
    semrushBrands.flatMap((brand) => brand.targets ?? [brand])
      .map((brand) => brandTracksChatgptPaid(context, transports, brand, siteLabel)),
  );
  // One tracked brand settles the decision; a failed brand only matters when none tracks it.
  const failed = brands.filter((brand) => brand.lookupError);
  if (failed.length > 0 && !brands.some((brand) => brand.tracked)) {
    if (transports.proofErrors.size > 0) {
      throw transports.proofErrors.values().next().value;
    }
    const message = failed
      .map(({ brandId, lookupError }) => `Semrush lookup failed for brand ${brandId} (${lookupError})`)
      .join('; ');
    if (failed.some((brand) => brand.requiresPromiseToken)) {
      throw new ErrorWithStatusCode(message, 400);
    }
    throw new Error(message);
  }
  return { brands, ...promiseTokenStatus };
}

function describeBrands(brands) {
  return brands
    .map(({
      brandId, source, tracked, lookupError,
    }) => `${brandId}=${lookupError ? 'lookup-failed' : `${source}:${tracked ? 'tracked' : 'not-tracked'}`}`)
    .join(', ');
}

/**
 * Decides whether a new geo-experiment's DRS schedules should run ChatGPT Paid, and returns
 * the evidence behind the decision for the experiment's metadata.
 *
 * - Non-paying LLMO tier (trial, PLG, unknown): no.
 * - Paying, every linked brand on Semrush: only when one of them has prompts configured for
 *   ChatGPT Paid. Read from Project Engine published ai_models when the request carries an
 *   x-promise-token, otherwise (or when that fails) from the Semrush Prompts element.
 * - Paying, any linked brand on DRS, or no linked brand: only when the site is listed in
 *   GEO_EXPERIMENT_CHATGPT_PAID_SITE_IDS.
 * - Paying, the answer cannot be determined (no brand tracks ChatGPT Paid and at least one
 *   brand's Project Engine and Elements lookups both failed, or the brand/flag lookup failed):
 *   throws, so the experiment is not created. Thrown and stored messages are redacted.
 *
 * @param {object} site - SpaceCat site model.
 * @param {object} context - Request context.
 * @returns {Promise<{ include: boolean, evidence: object }>}
 */
export async function evaluateChatgptPaidEligibility(site, context) {
  const { log } = context;
  const siteId = site.getId();
  const siteLabel = `${siteId} (${site.getBaseURL()})`;
  const checkedAt = new Date().toISOString();
  const decide = (include, reason, details = {}) => ({
    include,
    evidence: {
      include, reason, checkedAt, ...details,
    },
  });

  if (!await isPayingLlmoSite(site, context)) {
    log.info(`[edge-geo-exp] Excluding chatgpt_paid for site ${siteLabel}: LLMO tier is not paid`);
    return decide(false, 'LLMO tier is not paid');
  }

  const { brands, reason: notOnSemrushReason, ...promiseTokenStatus } = await lookUpSemrushBrands(
    site,
    context,
    siteLabel,
  );

  if (brands === null) {
    const listed = parseCommaSeparatedEnvList(context.env?.[CHATGPT_PAID_SITE_IDS_ENV])
      .includes(siteId);
    const reason = `brand presence is not on Semrush (${notOnSemrushReason}) and site is ${listed ? '' : 'not '}in ${CHATGPT_PAID_SITE_IDS_ENV}`;
    log.info(`[edge-geo-exp] ${listed ? 'Including' : 'Excluding'} chatgpt_paid for site ${siteLabel}: ${reason}`);
    return decide(listed, reason);
  }

  const tracked = brands.some((brand) => brand.tracked);
  const reason = `brand presence ${tracked ? 'tracks' : 'does not track'} ChatGPT Paid`;
  log.info(`[edge-geo-exp] ${tracked ? 'Including' : 'Excluding'} chatgpt_paid for site ${siteLabel}: ${reason} [${describeBrands(brands)}]`);
  return decide(tracked, reason, { ...promiseTokenStatus, brands });
}
