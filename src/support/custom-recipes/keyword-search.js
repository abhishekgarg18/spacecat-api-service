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
 * Keyword matching over one author's own recipes (LLMO-9808): the fallback when the query cannot
 * be embedded (Azure error, timeout, rate limit). The caller passes only that author's recipes.
 * A recipe's score is the share of the query's words found in its name, description, tags and
 * search hints.
 */

const MIN_WORD_LENGTH = 2;

function words(text) {
  return String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= MIN_WORD_LENGTH);
}

/**
 * @param {Array<object>} recipes - `AbvRecipe` models of one author
 * @param {string} query
 * @param {{limit: number, minScore: number}} options
 * @returns {Array<{recipe: object, score: number}>} best first, then by name
 */
export function keywordSearch(recipes, query, { limit, minScore }) {
  const wanted = [...new Set(words(query))];
  if (wanted.length === 0) {
    return [];
  }
  return recipes
    .map((recipe) => {
      const text = new Set(words([
        recipe.getName(), recipe.getDescription(),
        ...recipe.getTags(), ...recipe.getSearchHints(),
      ].join(' ')));
      const found = wanted.filter((word) => text.has(word)).length;
      return { recipe, score: found / wanted.length };
    })
    .filter(({ score }) => score > 0 && score >= minScore)
    .sort((a, b) => b.score - a.score || a.recipe.getName().localeCompare(b.recipe.getName()))
    .slice(0, limit);
}
