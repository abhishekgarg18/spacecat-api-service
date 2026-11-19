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
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import {
  MAX_RECIPE_BODY_BYTES,
  MAX_RECIPES_PER_OWNER,
  RECIPE_ERROR_CODES,
  RECIPE_MODES,
  RecipeError,
  EmbeddingUnavailableError,
  ValidationError,
  embedQueries,
  listRecipeEmbeddingGaps,
  recipePhrasings,
  searchRecipesByVector,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import AccessControlUtil from '../../support/access-control-util.js';
import { UnauthorizedProductError } from '../../support/errors.js';
import { EntitlementDenialError } from '../../support/entitlement-denial-error.js';
import { CustomRecipeDto } from '../../dto/custom-recipe.js';
import { lookupEmbeddingClientFactory } from '../../support/lookup-by-topic.js';
import { storeRecipeVectors, storeRecipeVectorsBestEffort } from '../../support/custom-recipes/embedding.js';
import { keywordSearch } from '../../support/custom-recipes/keyword-search.js';

/**
 * ABV customer recipes (LLMO-9808). Design: mysticat-architecture
 * `products/abv/abv-customer-recipes.md` (3.5).
 *
 * Every call acts as one author: the owner is the session's `profile.sub`, never an input, and
 * every read and write is filtered by organization and owner, in the controller and again in the
 * data layer. A recipe that is missing, deleted or someone else's gives the same 404, so its
 * existence never leaks. Personal sessions only (S2S is denied by the route maps and again here).
 */

const ERROR_STATUS = {
  INVALID_JSON: 400,
  INVALID_RECIPE: 400,
  INVALID_MODE: 400,
  INVALID_REVISION: 400,
  INVALID_LIST_OPTIONS: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  RECIPE_NOT_FOUND: 404,
  NAME_CONFLICT: 409,
  LIMIT_REACHED: 409,
  REVISION_CONFLICT: 412,
  SIZE_LIMIT: 413,
  REVISION_REQUIRED: 428,
};

const SEARCH_DEFAULT_LIMIT = 3;
const SEARCH_MAX_LIMIT = 10;
const SEARCH_MIN_SCORE = 0.3; // [estimate] tuned on the tuning set
const SEARCH_MAX_QUERY_LENGTH = 500;
const SEARCH_EMBED_TIMEOUT_MS = 2000; // [estimate] design 3.4: about 2 s, inside the gateway's 3 s
const REPAIR_BATCH = 25; // [estimate] recipes re-embedded per repair call
// [estimate] overall wall-clock budget for one repair call: no new embed starts once it is spent,
// so the request returns partial counts instead of running into the gateway timeout.
const REPAIR_BUDGET_MS = 20000;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

class RecipeRequestError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function reject(code, message) {
  throw new RecipeRequestError(code, message);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The revision the caller read: the If-Match header (quoted integer) or the `revision` field. */
function expectedRevision(ctx) {
  const header = ctx.request.headers.get('If-Match');
  let value = ctx.data?.revision;
  if (header !== null) {
    value = header.startsWith('"') && header.endsWith('"') ? header.slice(1, -1) : '';
    value = /^[1-9]\d{0,9}$/.test(value) ? Number(value) : NaN;
  }
  if (value === undefined) {
    reject('REVISION_REQUIRED', 'The revision you read is required (If-Match or revision)');
  }
  if (!Number.isInteger(value) || value < 1) {
    reject('INVALID_REVISION', 'revision must be the whole number you read');
  }
  return value;
}

/**
 * The recipe fields of a request body; the data layer validates the rest of their shape.
 * A replace sends the whole recipe: mode, tags and searchHints are required, so a missing one can
 * never silently reset the stored value (a name-only default would hide the recipe from search).
 */
function recipeFields(ctx, { replace = false } = {}) {
  const { data } = ctx;
  if (!isRecord(data)) {
    reject('INVALID_JSON', 'A JSON object body is required');
  }
  if (typeof data.body !== 'string' || data.body === '') {
    reject('INVALID_RECIPE', 'body must be the recipe text');
  }
  if (Buffer.byteLength(data.body, 'utf8') > MAX_RECIPE_BODY_BYTES) {
    reject('SIZE_LIMIT', `The recipe is larger than ${MAX_RECIPE_BODY_BYTES} bytes`);
  }
  if (replace) {
    if (data.mode === undefined || data.mode === null) {
      reject('INVALID_MODE', 'mode is required when replacing a recipe');
    }
    ['tags', 'searchHints'].forEach((field) => {
      if (data[field] === undefined || data[field] === null) {
        reject('INVALID_RECIPE', `${field} is required when replacing a recipe`);
      }
    });
  }
  const mode = data.mode ?? RECIPE_MODES.NAME_ONLY;
  if (!Object.values(RECIPE_MODES).includes(mode)) {
    reject('INVALID_MODE', `mode must be one of: ${Object.values(RECIPE_MODES).join(', ')}`);
  }
  return {
    name: data.name,
    description: data.description,
    tags: data.tags,
    searchHints: data.searchHints,
    body: data.body,
    mode,
  };
}

export default function LlmoCustomRecipesController(context) {
  const access = AccessControlUtil.fromContext(context);

  /** Saved recipe: store its vectors; a failed embed never fails the save (repair route). */
  const embedSaved = (ctx, keys) => storeRecipeVectorsBestEffort(
    ctx,
    keys,
    () => lookupEmbeddingClientFactory(ctx)(),
  );

  /** Org-admin check of Custom Views: LLMO administrator, or can_configure with a single org. */
  function isOrgAdmin(authInfo, ctx) {
    if (authInfo.isReadOnlyAdmin()) {
      return false;
    }
    if (authInfo.isAdmin()) {
      return true;
    }
    if (authInfo.getTenantIds().length !== 1) {
      return false;
    }
    return authInfo.getProfile().facs_enabled === true || ctx.attributes?.facs?.enabled
      ? authInfo.hasFacsPermission('llmo/can_configure') && access.hasLlmoAdminCapability()
      : access.isLLMOAdministrator();
  }

  /**
   * The author whose recipes a read acts on: the caller, or, for an internal administrator
   * (admin or read-only admin), the author named in `?ownerId=`. Anyone else naming another
   * author is refused. Writes never call this: they stay with the owner.
   */
  function readOwner(ctx, authInfo, profile, organizationId) {
    const requested = new URL(ctx.request.url).searchParams.get('ownerId');
    if (requested === null || requested === profile.sub) {
      return profile.sub;
    }
    if (!access.hasAdminReadAccess()) {
      reject('FORBIDDEN', 'Only administrators can read another author\'s recipes');
    }
    if (requested.trim() === '' || requested.length > 256) {
      reject('INVALID_LIST_OPTIONS', 'ownerId must be 1 to 256 characters');
    }
    ctx.log.info('Custom recipe admin read', {
      event: 'abv-recipe-admin-read',
      orgId: organizationId,
      adminId: profile.sub,
      ownerId: requested,
      method: ctx.request.method,
      path: new URL(ctx.request.url).pathname,
    });
    return requested;
  }

  function handler(operation, { write = false, admin = false, read = false } = {}) {
    return async (ctx) => {
      try {
        const authInfo = ctx.attributes?.authInfo;
        const profile = authInfo?.getProfile();
        if (!authInfo?.isAuthenticated() || authInfo.getType() !== 'jwt'
          || authInfo.isS2SConsumer() || !hasText(profile?.sub) || !profile.sub.trim()) {
          reject('UNAUTHENTICATED', 'An authenticated personal JWT session is required');
        }
        const organizationId = ctx.params.spaceCatId;
        const organization = await ctx.dataAccess.Organization.findById(organizationId);
        if (!organization || !await access.hasAccess(organization, '', 'LLMO')) {
          reject('NOT_FOUND', 'Organization not found');
        }
        // Recipes are organization-level: brand-scoped users do not have them.
        if (ctx.attributes.facs?.enabled && !authInfo.hasFacsPermission('llmo/can_view')) {
          reject('FORBIDDEN', 'Org-wide LLMO read capability is required for recipes');
        }
        if (write && authInfo.isReadOnlyAdmin()) {
          reject('FORBIDDEN', 'Read-only administrators cannot change recipes');
        }
        if (admin && !isOrgAdmin(authInfo, ctx)) {
          reject('FORBIDDEN', 'An LLMO organization administrator is required');
        }
        return await operation(ctx, {
          AbvRecipe: ctx.dataAccess.AbvRecipe,
          organizationId,
          ownerId: read ? readOwner(ctx, authInfo, profile, organizationId) : profile.sub,
        });
      } catch (error) {
        let rejection = error;
        if (error instanceof UnauthorizedProductError || error instanceof EntitlementDenialError) {
          rejection = new RecipeRequestError('FORBIDDEN', 'LLMO product access is required');
        } else if (error instanceof RecipeError) {
          // The data layer's words, not the database's: the same sentence for every caller.
          rejection = new RecipeRequestError(error.code, {
            [RECIPE_ERROR_CODES.RECIPE_NOT_FOUND]: 'Recipe not found',
            [RECIPE_ERROR_CODES.REVISION_CONFLICT]: 'The recipe was saved again since you read it',
            [RECIPE_ERROR_CODES.NAME_CONFLICT]: 'You already have a recipe with this name',
          }[error.code] ?? 'Unable to complete the recipe request');
        } else if (error instanceof ValidationError) {
          rejection = new RecipeRequestError('INVALID_RECIPE', error.message);
        }
        const status = rejection instanceof RecipeRequestError
          ? ERROR_STATUS[rejection.code] : undefined;
        if (status) {
          ctx.log.warn('Custom recipe request rejected', {
            code: rejection.code, orgId: ctx.params?.spaceCatId, method: ctx.request.method,
          });
          return createResponse({
            code: rejection.code, message: rejection.message,
          }, status, NO_STORE);
        }
        ctx.log.error('Custom recipe request failed', error);
        return createResponse({
          code: 'INTERNAL_ERROR', message: 'Unable to complete the recipe request',
        }, 500, NO_STORE);
      }
    };
  }

  function respond(recipe, status = 200) {
    return createResponse(CustomRecipeDto.toJSON(recipe, { withBody: true }), status, {
      ETag: `"${recipe.getRevision()}"`, ...NO_STORE,
    });
  }

  async function findOwn(ctx, { AbvRecipe, organizationId, ownerId }) {
    const recipe = await AbvRecipe.findByOwnerAndId({
      organizationId, ownerId, recipeId: ctx.params.customRecipeId,
    });
    if (!recipe) {
      reject('RECIPE_NOT_FOUND', 'Recipe not found');
    }
    return recipe;
  }

  /** The recipe just written, read back; gone only if it was deleted in between. */
  async function saved(AbvRecipe, keys) {
    const recipe = await AbvRecipe.findByOwnerAndId(keys);
    if (!recipe) {
      reject('RECIPE_NOT_FOUND', 'Recipe not found');
    }
    return recipe;
  }

  /** Search the caller's own recipes: embeddings first, keywords when the embed is unavailable. */
  async function searchOwn(ctx, { AbvRecipe, organizationId, ownerId }, query, mode) {
    const url = new URL(ctx.request.url).searchParams;
    const rawLimit = url.get('limit');
    const limit = rawLimit === null ? SEARCH_DEFAULT_LIMIT : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_MAX_LIMIT) {
      reject('INVALID_LIST_OPTIONS', `limit must be a whole number from 1 to ${SEARCH_MAX_LIMIT}`);
    }
    if (query.trim() === '' || query.length > SEARCH_MAX_QUERY_LENGTH) {
      reject('INVALID_LIST_OPTIONS', `query must be 1 to ${SEARCH_MAX_QUERY_LENGTH} characters`);
    }
    const defaultOnly = mode !== 'name-only';
    let hits;
    let searchMode = 'semantic';
    try {
      // The shared query-embedding cache is used on purpose (decision: reuse it like the other
      // semantic lookups); it stores the query text. A cache failure only costs an embed call.
      const postgrest = ctx.dataAccess.services.postgrestClient;
      const { vectors, cacheWrites } = await embedQueries(
        postgrest,
        lookupEmbeddingClientFactory(ctx)(),
        [query],
        { timeoutMs: SEARCH_EMBED_TIMEOUT_MS, log: ctx.log },
      );
      hits = await searchRecipesByVector(postgrest, {
        organizationId,
        ownerId,
        vector: vectors[0],
        limit,
        minScore: SEARCH_MIN_SCORE,
        defaultOnly,
      });
      await cacheWrites;
    } catch (error) {
      // Only an unavailable embedding (Azure 429, timeout, malformed) falls back to keywords.
      // Any other failure (for example the vector query itself) is a real error: maps to 500.
      if (!(error instanceof EmbeddingUnavailableError)) {
        throw error;
      }
      ctx.log.warn('Custom recipe semantic search unavailable, using keywords', {
        event: 'abv-recipe-search-fallback', code: error.code ?? error.name, orgId: organizationId,
      });
      const own = await AbvRecipe.listByOwner({
        organizationId, ownerId, mode: defaultOnly ? 'default' : undefined,
      });
      hits = keywordSearch(own, query, { limit, minScore: 0.5 }).map(({ recipe, score }) => ({
        ...CustomRecipeDto.toJSON(recipe), score,
      }));
      searchMode = 'keyword';
    }
    ctx.log.info('Custom recipe search', {
      event: 'abv-recipe-search', mode: searchMode, hits: hits.length, orgId: organizationId,
    });
    return createResponse({
      recipes: hits.map((hit) => ({
        id: hit.id ?? hit.recipeId,
        name: hit.name,
        description: hit.description,
        tags: hit.tags,
        mode: hit.mode,
        revision: hit.revision,
        score: hit.score,
      })),
      searchMode,
    }, 200, NO_STORE);
  }

  const listRecipes = handler(async (ctx, scope) => {
    const query = new URL(ctx.request.url).searchParams;
    const mode = query.get('mode') ?? undefined;
    if (mode !== undefined && !Object.values(RECIPE_MODES).includes(mode)) {
      reject('INVALID_MODE', `mode must be one of: ${Object.values(RECIPE_MODES).join(', ')}`);
    }
    if (query.has('query')) {
      return searchOwn(ctx, scope, query.get('query'), mode);
    }
    const { AbvRecipe, organizationId, ownerId } = scope;
    const recipes = await AbvRecipe.listByOwner({ organizationId, ownerId, mode });
    return createResponse({
      recipes: recipes.map((recipe) => CustomRecipeDto.toJSON(recipe)),
    }, 200, NO_STORE);
  }, { read: true });

  /**
   * Re-embeds recipes of this organization that lack vectors: bounded, idempotent, returns only
   * counts. The one path without the owner filter; it never returns recipe text.
   */
  const repairRecipes = handler(async (ctx, { AbvRecipe, organizationId }) => {
    const gaps = await listRecipeEmbeddingGaps(ctx.dataAccess.services.postgrestClient, {
      organizationId, limit: REPAIR_BATCH,
    });
    let repaired = 0;
    let failed = 0;
    const deadline = Date.now() + REPAIR_BUDGET_MS;
    for (const gap of gaps) {
      // Budget spent: stop starting new embeds, the caller re-runs for the rest.
      if (Date.now() >= deadline) {
        break;
      }
      // Sequential on purpose: one embed call at a time keeps the Azure quota safe.
      // eslint-disable-next-line no-await-in-loop
      const recipe = await AbvRecipe.findByOwnerAndId({
        organizationId, ownerId: gap.ownerId, recipeId: gap.recipeId,
      });
      if (!recipe || recipe.getRevision() !== gap.revision) {
        failed += 1;
      } else {
        try {
          // eslint-disable-next-line no-await-in-loop
          await storeRecipeVectors(ctx, {
            organizationId,
            ownerId: gap.ownerId,
            recipeId: gap.recipeId,
            revision: gap.revision,
            fields: {
              name: recipe.getName(),
              description: recipe.getDescription(),
              searchHints: recipe.getSearchHints(),
            },
          }, () => lookupEmbeddingClientFactory(ctx)());
          repaired += 1;
        } catch (error) {
          ctx.log.warn('Custom recipe repair failed', {
            event: 'abv-recipe-embed-failed', code: error.code ?? error.name, orgId: organizationId, recipeId: gap.recipeId,
          });
          failed += 1;
        }
      }
    }
    ctx.log.info('Custom recipe repair', {
      event: 'abv-recipe-repair', orgId: organizationId, found: gaps.length, repaired, failed,
    });
    return createResponse({ found: gaps.length, repaired, failed }, 200, NO_STORE);
  }, { write: true, admin: true });

  const getRecipe = handler(
    async (ctx, scope) => respond(await findOwn(ctx, scope)),
    { read: true },
  );

  const createRecipe = handler(async (ctx, { AbvRecipe, organizationId, ownerId }) => {
    const fields = recipeFields(ctx);
    // A recipe with no usable phrasing can never be found by vector: reject it before saving.
    recipePhrasings(fields);
    if (await AbvRecipe.countByOwner({ organizationId, ownerId }) >= MAX_RECIPES_PER_OWNER) {
      reject('LIMIT_REACHED', `You can keep at most ${MAX_RECIPES_PER_OWNER} recipes`);
    }
    const { recipeId, revision } = await AbvRecipe.saveRecipe({
      organizationId, ownerId, ...fields,
    });
    // The count above is not atomic: creates racing at the limit can all pass it. Count again after
    // the write and take back the recipe that went over, so the limit holds. Racing creates may all
    // be rejected (never all kept), and the caller can retry.
    if (await AbvRecipe.countByOwner({ organizationId, ownerId }) > MAX_RECIPES_PER_OWNER) {
      await AbvRecipe.removeRecipe({ organizationId, ownerId, recipeId });
      ctx.log.warn('Custom recipe limit exceeded by concurrent creates, save taken back', {
        event: 'abv-recipe-limit-race', orgId: organizationId, recipeId,
      });
      reject('LIMIT_REACHED', `You can keep at most ${MAX_RECIPES_PER_OWNER} recipes`);
    }
    await embedSaved(ctx, {
      organizationId, ownerId, recipeId, revision, fields,
    });
    ctx.log.info('Custom recipe saved', {
      event: 'abv-recipe-saved', orgId: organizationId, recipeId, revision,
    });
    return respond(await saved(AbvRecipe, { organizationId, ownerId, recipeId }), 201);
  }, { write: true });

  const replaceRecipe = handler(async (ctx, { AbvRecipe, organizationId, ownerId }) => {
    const fields = recipeFields(ctx, { replace: true });
    recipePhrasings(fields);
    const revision = expectedRevision(ctx);
    const { recipeId, revision: savedRevision } = await AbvRecipe.saveRecipe({
      organizationId,
      ownerId,
      recipeId: ctx.params.customRecipeId,
      expectedRevision: revision,
      ...fields,
    });
    await embedSaved(ctx, {
      organizationId, ownerId, recipeId, revision: savedRevision, fields,
    });
    ctx.log.info('Custom recipe updated', {
      event: 'abv-recipe-updated', orgId: organizationId, recipeId, revision: savedRevision,
    });
    return respond(await saved(AbvRecipe, { organizationId, ownerId, recipeId }));
  }, { write: true });

  const deleteRecipe = handler(async (ctx, { AbvRecipe, organizationId, ownerId }) => {
    const removed = await AbvRecipe.removeRecipe({
      organizationId, ownerId, recipeId: ctx.params.customRecipeId,
    });
    if (!removed) {
      reject('RECIPE_NOT_FOUND', 'Recipe not found');
    }
    ctx.log.info('Custom recipe deleted', { event: 'abv-recipe-deleted', orgId: organizationId, recipeId: ctx.params.customRecipeId });
    return createResponse('', 204, NO_STORE);
  }, { write: true });

  return {
    listRecipes, createRecipe, getRecipe, replaceRecipe, deleteRecipe, repairRecipes,
  };
}
