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

import {
  RECIPE_ERROR_CODES,
  RecipeError,
  embedRecipePhrasings,
  recipePhrasings,
  swapRecipeEmbeddings,
} from '@adobe-aem-sites/spacecat-shared-data-access';
import { lookupEmbeddingClientFactory } from '../lookup-by-topic.js';

/**
 * Search vectors of ABV customer recipes (LLMO-9808). The recipe is saved first and stays
 * reachable by name and by keyword, so storing its vectors is best effort: it never fails the
 * caller and never logs recipe text.
 */

/**
 * Embed budget for one recipe save or repair. The shared default (10 s) is too long for a request
 * that answers the author; the save returns 201 either way, so a slow embed only delays vectors.
 * Chosen to stay well inside the gateway timeout. [estimate]
 */
export const SAVE_EMBED_TIMEOUT_MS = 5000;

/**
 * Embeds the recipe's phrasings (client retries 0, explicit budget) and stores them for the
 * revision, in one step. Throws on any failure.
 */
export async function storeRecipeVectors(ctx, {
  organizationId, ownerId, recipeId, revision, fields,
}, getClient = () => lookupEmbeddingClientFactory(ctx)()) {
  const phrasings = recipePhrasings(fields);
  const rows = await embedRecipePhrasings(getClient(), phrasings, {
    timeoutMs: SAVE_EMBED_TIMEOUT_MS,
  });
  await swapRecipeEmbeddings(ctx.dataAccess.services.postgrestClient, {
    recipeId, organizationId, ownerId, revision, rows,
  });
}

/**
 * Same, without throwing: a failure is logged (code only) for the repair path.
 * @returns {Promise<boolean>} true when the vectors were stored
 */
export async function storeRecipeVectorsBestEffort(ctx, keys, getClient) {
  try {
    await storeRecipeVectors(ctx, keys, getClient);
    return true;
  } catch (error) {
    if (error instanceof RecipeError
      && error.code === RECIPE_ERROR_CODES.RECIPE_REVISION_CHANGED) {
      // Saved again meanwhile: that request embeds the newer revision.
      ctx.log.info('Custom recipe embedding skipped, a newer revision exists', {
        orgId: keys.organizationId, recipeId: keys.recipeId,
      });
      return false;
    }
    ctx.log.warn('Custom recipe embedding failed', {
      event: 'abv-recipe-embed-failed',
      code: error.code ?? error.name,
      orgId: keys.organizationId,
      recipeId: keys.recipeId,
      revision: keys.revision,
    });
    return false;
  }
}
