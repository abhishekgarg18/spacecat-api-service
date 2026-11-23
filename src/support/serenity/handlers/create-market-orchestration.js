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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

/**
 * @typedef {{
 *   geoTargetId: number, languageCode: string|null, workspaceId: string,
 *   promptCount?: number,
 * }} MarketCreateSuccessBody
 */

/**
 * Market-create orchestration, extracted from SerenityController.createMarket so
 * the same flow can be driven by something other than the HTTP handler. It owns
 * everything AFTER authentication/authorization and transport construction: the
 * optional `siteId` ownership pre-check, the flat/sub-workspace dispatch, and the
 * sub-workspace follow-ups (site mirror, mapping-row link, telemetry, async prompt
 * generation enqueue).
 *
 * It returns the `{ status, body }` pair the handler turns into a response and lets
 * errors propagate unchanged, so error mapping stays with the caller. Every
 * collaborator arrives through `deps` — nothing is captured from a controller
 * closure.
 *
 * @param {object} params
 * @param {any} params.ctx Request context (dataAccess, env, params, ...).
 * @param {any} params.auth Result of the controller's authorize() (non-error shape:
 *   mode, brandUuid, workspaceId, parentWorkspaceId).
 * @param {any} params.transport Serenity transport.
 * @param {{ promise_token: string, expires_in: number, token_type?: string }}
 *   [params.promiseToken] Rotated Semrush promise reserved for the generation worker.
 * @param {any} params.writeDeadline Shared write-budget deadline from request entry.
 * @param {any} params.log Logger.
 * @param {Record<string, any>} params.deps Injected helper functions / constants.
 * @param {() => Promise<void>} [params.beforeProjectWrite] Awaited right before the Semrush
 *   project is created or a draft adopted (see `handleCreateMarketSubworkspace`).
 * @param {(projectId: string, project: any) => Promise<void>} [params.onProjectCreated] Awaited as
 *   soon as the Semrush project exists, with Semrush's answer to the create (for an adopted or
 *   resumed project, what was read of it; see `handleCreateMarketSubworkspace`).
 * @param {() => Promise<void>} [params.onMappingWritten] Awaited once the project can no longer
 *   be rolled back (see `handleCreateMarketSubworkspace`).
 * @param {boolean} [params.requireCompleteRow=false] Refuse an incomplete project row for every
 *   org, not only `serenity_v2` orgs (WP 1 P1b; used by the project create, E3).
 * @param {import('../create-location.js').SubnationalLocation|null} [params.subnationalLocation]
 *   A sub-national location that replaces `market` (project create, sub-national markets spec,
 *   section 7.3). Such a market gets no prompt generation: location-aware suggestions come later
 *   (LLMO-10209), so `generatePrompts` is ignored for it.
 * @param {string|null} [params.resumeProjectId] The Semrush project a failed attempt of the same
 *   sub-national create recorded; it is resumed instead of creating another (see
 *   `handleCreateMarketSubworkspace`).
 * @returns {Promise<{ status: number, body: any }>}
 */
export async function runCreateMarket({
  ctx, auth, transport, promiseToken, writeDeadline, log, deps, onProjectCreated,
  onMappingWritten, beforeProjectWrite, requireCompleteRow = false, subnationalLocation = null,
  resumeProjectId = null,
}) {
  const {
    resolveSiteIdentity,
    loadBrand,
    resolveMarketIdentity,
    getBrandAliases,
    getBrandUrlSources,
    getBrandCompetitors,
    isAsyncPromptGenEnabled,
    resolveDefaultModelIds,
    handleCreateMarketSubworkspace,
    brandPointerReloader,
    resolveCallerId,
    ensureMarketSite,
    linkSiteToRow,
    logMarketCreated,
    maybeEnqueueMarketGeneration,
    resolveBrandName,
    collectAliasNames,
    maxTopicsOnCreate,
  } = deps;

  const requestBody = ctx.data || {};
  // Optional siteId (LLMO-6405 Phase 2): a market created from an already-
  // onboarded URL carries its SpaceCat Site UUID, so the client can send
  // `siteId` instead of a raw `brandDomain`. Captured once for both the
  // domain derivation and the direct site link below. Absent → unchanged.
  const suppliedSiteId = hasText(requestBody.siteId) ? requestBody.siteId : null;
  // A supplied Site is resolved and ownership-checked before project creation,
  // because the id the caller names decides what the market's
  // project analyses: it lands on `brand_to_semrush_projects.site_id`, the
  // per-market source of truth for `settings.ai.primary_url`. Neither handler
  // can make that check: the child-workspace handler has no Site access.
  // A Site from another organization would
  // otherwise be recorded verbatim and point this project at someone else's
  // site. Unresolvable and cross-org both answer the same 400: whether the id
  // is unknown or simply not yours is not the caller's business.
  let suppliedSiteIdentity = null;
  if (suppliedSiteId) {
    const orgId = ctx?.params?.spaceCatId;
    suppliedSiteIdentity = await resolveSiteIdentity(
      ctx.dataAccess,
      suppliedSiteId,
      log,
      orgId,
    );
    if (!suppliedSiteIdentity?.domain || !hasText(suppliedSiteIdentity.domain)) {
      return {
        status: 400,
        body: { error: 'invalidRequest', message: 'siteId did not resolve to a site domain' },
      };
    }
  }
  const brand = await loadBrand(ctx, auth.brandUuid);
  // The subworkspace create handler has no Site access (narrowed dataAccess),
  // so derive the Semrush project domain here via resolveMarketIdentity: a resolving siteId
  // is authoritative over any brandDomain also sent; brandDomain is consulted
  // only when no siteId was supplied; a supplied-but-unresolvable siteId is a
  // hard 400 (see the pre-check above — suppliedSiteIdentity is already
  // guaranteed non-null here whenever a siteId was supplied). `primaryUrl` is
  // always DERIVED here, never taken from the request — that primaryUrl is not
  // part of the documented create-market contract on this path, and passing a
  // caller's value straight through would put an unvalidated string on the
  // Semrush project, so it is deliberately omitted from the call below.
  const identity = resolveMarketIdentity(
    suppliedSiteIdentity,
    !!suppliedSiteId,
    requestBody.brandDomain,
    undefined,
  );
  // Only `primaryUrl` can carry a subpath — `brandDomain` is a bare FQDN
  // because a path there is rejected upstream. The two travel together —
  // resolveMarketIdentity never resolves one without the other — so both
  // are assigned the same way, with no separate null-coalescing on either.
  const effectiveBody = {
    ...requestBody,
    brandDomain: identity.domain,
    primaryUrl: identity.primaryUrl,
  };
  // Brand aliases are brand-level but region-scoped: the create handler
  // clamps each to the new market's region before writing brand_names.
  const brandAliases = await getBrandAliases(
    auth.brandUuid,
    ctx.dataAccess.services.postgrestClient,
  );
  // Brand URLs (own sites + social + earned) are brand-level too: read the
  // persisted set and push it onto the new market.
  const brandUrlSources = await getBrandUrlSources(
    auth.brandUuid,
    ctx.dataAccess.services.postgrestClient,
  );
  // Competitors ("other brands to track") merge into the new market's CI list.
  const competitors = await getBrandCompetitors(
    auth.brandUuid,
    ctx.dataAccess.services.postgrestClient,
  );
  // Optional prompt/topic generation for this market, defaulting to off so
  // the endpoint's behavior is unchanged unless the caller opts in. Never for a
  // sub-national market (LLMO-10209).
  const genMarketTopics = effectiveBody.generatePrompts === true && !subnationalLocation;
  // Async prompt generation (flag-gated, #3194): when on, the market is
  // created WITHOUT synchronous generation, and prompts are generated by the
  // async DRS-backed producer after the 201 below (additive `promptGeneration`
  // handle). Default off → unchanged synchronous behavior.
  const asyncGenMarket = isAsyncPromptGenEnabled(ctx.env) && genMarketTopics;
  const syncGenMarketTopics = genMarketTopics && !asyncGenMarket;
  // LLMO-6554: this brand is already active, so its sub-workspace (and
  // likely other markets) already exists — mirror whichever models those
  // markets already track, falling back to the canonical net-new default
  // only if none of them has any (see resolveDefaultModelIds).
  // WP 1 P1b: the project row is written with its Site. A supplied Site was resolved and
  // org-checked above; otherwise the handler resolves (finds or creates) the Site of the
  // tracked url only once the Semrush project exists, so a request that fails earlier never
  // claims a domain. A market whose Site cannot be resolved is refused (O7).
  let projectSiteId = suppliedSiteId;
  const resolveProjectSiteId = async () => {
    projectSiteId = await ensureMarketSite(ctx, {
      organizationId: ctx?.params?.spaceCatId,
      brandId: auth.brandUuid,
      domain: effectiveBody.primaryUrl ?? effectiveBody.brandDomain,
      resolveOnly: true,
      updatedBy: 'serenity-create-market',
      log,
    });
    return projectSiteId;
  };
  const newMarketModelIds = await resolveDefaultModelIds(
    transport,
    /** @type {string} */ (auth.workspaceId),
    auth.brandUuid,
    log,
  );
  // WP 1 P1b: only an org with serenity_v2 refuses a project row without its Site/workspace.
  // The request path reads the flag while resolving the workspace; the chained job reads it
  // before it runs this (an unreadable flag counts as off there: warned, never refused).
  // `requireCompleteRow` keeps a caller strict for every org: the project create (E3) confirms
  // the row after the create, so it cannot accept a best-effort write. Only the row write is
  // affected; `auth.serenityV2` alone still picks the workspace model below.
  const serenityV2 = auth.serenityV2 === true || requireCompleteRow === true;
  const result = await handleCreateMarketSubworkspace(
    transport,
    brand,
    auth.parentWorkspaceId ?? '',
    effectiveBody,
    log,
    auth.serenityV2 ? auth.workspaceId : null,
    auth.serenityV2 ? null : brandPointerReloader(ctx, auth.brandUuid),
    {
      modelIds: newMarketModelIds,
      siteId: projectSiteId,
      resolveSiteId: resolveProjectSiteId,
      serenityV2,
      generateTopics: syncGenMarketTopics,
      topicCap: syncGenMarketTopics ? maxTopicsOnCreate : 0,
      brandAliases,
      brandUrlSources,
      competitors,
      env: ctx.env,
      writeDeadline,
      // auth.brandUuid is an already-persisted brand row here (loadBrand
      // above), so the mapping-row upsert's FK to brands is satisfied —
      // see mapping-rows.js upsertMappingRow doc.
      // Narrowed to the one model the mapping-row helpers touch (defense
      // in depth: this options bag flows into markets-subworkspace.js and
      // shouldn't carry access to unrelated tables).
      dataAccess: {
        BrandSemrushProject: ctx.dataAccess.BrandSemrushProject,
        services: { postgrestClient: ctx.dataAccess.services.postgrestClient },
      },
      // Sub-workspace titles are bare brand names, so ensureSubworkspace needs the Brand
      // collection to tell this brand's own interrupted create from a same-named sibling
      // brand's workspace. Only consulted when this brand has no sub-workspace yet.
      brandCollection: ctx.dataAccess.Brand,
      organizationId: ctx?.params?.spaceCatId,
      // serenity-docs#72 §5: feeds the quota-rejection Slack alert (opt-in via
      // SERENITY_QUOTA_ALERTS_ENABLED) — never required, a no-op when unset.
      orgId: ctx?.params?.spaceCatId,
      // Caller identity for the created_* stamp on any generated prompt
      // (LLMO-6289) — from the auth profile, never the upstream bearer.
      callerId: resolveCallerId(ctx),
      ...(beforeProjectWrite ? { beforeProjectWrite } : {}),
      ...(onProjectCreated ? { onProjectCreated } : {}),
      ...(onMappingWritten ? { onMappingWritten } : {}),
      ...(subnationalLocation ? { subnationalLocation } : {}),
      ...(resumeProjectId ? { resumeProjectId } : {}),
    },
  );
  // Mirror this market as a SpaceCat Site (+ brand_sites link), once its
  // Semrush project is created. Best-effort: never fails a live market.
  if (result?.status === 201) {
    const linkedSiteId = await ensureMarketSite(ctx, {
      // The org from the route, which is the same org the brand belongs to
      // (resolveBrandUuid scopes the brand lookup to it). It cannot come
      // from the Brand model: that schema deliberately does not map
      // `organization_id` (brand.schema.js), so there is no accessor for it
      // — and asking for one yields `undefined`, which `ensureMarketSite`
      // treats as bad input and returns null for WITHOUT logging. That is
      // the one silent path it has, which is why a market never carried a
      // site despite every visible step succeeding.
      organizationId: ctx?.params?.spaceCatId,
      brandId: auth.brandUuid,
      // The url this market TRACKS, which is what its Site must mirror —
      // `brandDomain` is the host it is filed under and drops any subpath.
      // The two coincide whenever both derive from one input; they part as
      // soon as a market carries a url of its own, and the Site must follow
      // the tracked value, never the host.
      domain: effectiveBody.primaryUrl ?? effectiveBody.brandDomain,
      // Link the Site already recorded on the project row (P1b), from the
      // supplied siteId or resolved from the tracked url before the row write.
      siteId: projectSiteId ?? undefined,
      updatedBy: 'serenity-create-market',
      // Market-create: the brand_sites mirror is best-effort, so bind the
      // market↔site on the mapping row (what the DTO surfaces) even if that
      // secondary mirror write doesn't land (LLMO-6405). Unlike activate, a
      // mirror hiccup must not leave the just-created market with no siteId.
      requireLink: false,
      log,
    });
    // Bind the market↔site on THIS market's row — the per-market source of
    // truth for the url its project tracks, and what the sub-workspace
    // list/get enrichment surfaces. Scoped to the one row named by the new
    // project id: a market created against its own url must not have that
    // site spread across whichever sibling rows are unlinked (mapping-rows.js).
    // `in` rather than a cast: the handler returns a success|error union
    // that a `status === 201` test cannot narrow, and this both satisfies
    // that and stays a real runtime guard — a future error shape reaching
    // here feeds no id to the link instead of `undefined` silently.
    const projectId = result.body && 'projectId' in result.body
      ? result.body.projectId
      : null;
    if (projectId) {
      await linkSiteToRow(ctx.dataAccess, projectId, linkedSiteId, log);
    } else {
      // Unreachable while the handler keeps its 201 contract (a created
      // market always names its project). Worth a line if that ever
      // changes: the market silently keeps no site otherwise, which is
      // exactly the failure this whole path exists to have fixed.
      log?.warn?.('serenity create-market: 201 without a projectId — market left unlinked', {
        brandId: auth.brandUuid, siteId: linkedSiteId,
      });
    }
    // Logged unconditionally on the outer `status === 201`, NOT nested inside
    // `if (projectId)` — a malformed 201 body still deserves the create-market
    // event (with `semrushProjectId: null`) so ops isn't blind to it, and it
    // matches the flat handler's own unconditional log.
    {
      const successBody = /** @type {MarketCreateSuccessBody} */ (result.body);
      logMarketCreated(log, {
        brandId: auth.brandUuid,
        geoTargetId: successBody.geoTargetId,
        languageCode: successBody.languageCode,
        // The supplied/resolved siteId, not `linkedSiteId` — the brand_sites
        // mirror write is best-effort and can fail independently of a valid
        // siteId being supplied, which would otherwise log a null siteId for
        // a market that in fact had one. Matches the flat handler's own
        // telemetry, which reports the supplied siteId the same way.
        siteId: projectSiteId ?? null,
        brandDomain: effectiveBody.brandDomain,
        primaryUrl: effectiveBody.primaryUrl,
        semrushWorkspaceId: successBody.workspaceId,
        semrushProjectId: projectId,
        generatePrompts: genMarketTopics,
        promptCount: successBody.promptCount,
      });
    }

    // Async prompt generation: enqueue the DRS-backed producer for this
    // just-created market and annotate the response so the UI can poll.
    if (asyncGenMarket && projectId) {
      // Best-effort: an async-generation enqueue failure must never 500 (or
      // otherwise fail) a market that was already created + published — the
      // same fault isolation activate/createBrandForOrg use. The market simply
      // stands without a promptGeneration handle; the user can retry.
      try {
        const successBody2 = /** @type {MarketCreateSuccessBody} */ (result.body);
        const org = await ctx.dataAccess.Organization.findById(ctx?.params?.spaceCatId);
        const promptGeneration = await maybeEnqueueMarketGeneration(ctx, {
          enabled: true,
          generateRequested: true,
          producerParams: {
            transport,
            organizationId: ctx?.params?.spaceCatId,
            brandId: auth.brandUuid,
            siteId: linkedSiteId ?? suppliedSiteId ?? undefined,
            imsOrgId: org?.getImsOrgId?.() ?? ctx?.params?.spaceCatId,
            workspaceId: successBody2.workspaceId ?? auth.workspaceId,
            projectId,
            geoTargetId: successBody2.geoTargetId,
            languageCode: successBody2.languageCode,
            market: effectiveBody.market,
            brandDomain: effectiveBody.brandDomain,
            baseUrl: effectiveBody.primaryUrl ?? effectiveBody.brandDomain,
            brand: resolveBrandName(effectiveBody),
            aliases: collectAliasNames(brandAliases),
            callerId: resolveCallerId(ctx),
            promiseToken,
          },
        });
        if (promptGeneration) {
          result.body = /** @type {any} */ ({ ...result.body, promptGeneration });
        }
      } catch (e) {
        log?.warn?.('serenity create-market: async prompt-generation enqueue failed (non-fatal)', {
          brandId: auth.brandUuid, market: effectiveBody.market, error: e?.message,
        });
      }
    }
  }
  return result;
}
