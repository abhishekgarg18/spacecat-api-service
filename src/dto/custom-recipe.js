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

/**
 * What the API returns for an ABV customer recipe (LLMO-9808). The owner, the organization and
 * the checksum stay inside: the caller already knows them, and the owner is never an input.
 */
export const CustomRecipeDto = {
  toJSON(recipe, { withBody = false } = {}) {
    return {
      id: recipe.getId(),
      name: recipe.getName(),
      description: recipe.getDescription(),
      tags: recipe.getTags(),
      searchHints: recipe.getSearchHints(),
      mode: recipe.getMode(),
      revision: recipe.getRevision(),
      createdAt: recipe.getCreatedAt(),
      updatedAt: recipe.getUpdatedAt(),
      ...(withBody && { body: recipe.getBody() }),
    };
  },
};
