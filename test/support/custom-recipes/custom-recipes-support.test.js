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

/* eslint-env mocha */

import { expect } from 'chai';
import { keywordSearch } from '../../../src/support/custom-recipes/keyword-search.js';

const recipe = (name, description, tags = [], hints = []) => ({
  getName: () => name,
  getDescription: () => description,
  getTags: () => tags,
  getSearchHints: () => hints,
});

describe('custom recipe keyword search', () => {
  const recipes = [
    recipe('brand-list', 'Lists my brands', ['brands'], ['show brands']),
    recipe('traffic', 'Agentic traffic by week'),
  ];

  it('scores by the share of query words found and orders best first', () => {
    const hits = keywordSearch(recipes, 'list brands weekly', { limit: 5, minScore: 0.1 });
    expect(hits.map((h) => h.recipe.getName())).to.deep.equal(['brand-list']);
    expect(hits[0].score).to.be.closeTo(0.67, 0.01);
  });

  it('orders unequal scores best first even when the weaker match comes first', () => {
    const weak = recipe('weak', 'brands only');
    const strong = recipe('strong', 'brands and traffic');
    const hits = keywordSearch([weak, strong], 'brands traffic', { limit: 5, minScore: 0 });
    expect(hits.map((h) => h.recipe.getName())).to.deep.equal(['strong', 'weak']);
    expect(hits[0].score).to.be.greaterThan(hits[1].score);
  });

  it('returns nothing for a query without words, below the minimum, or no match', () => {
    expect(keywordSearch(recipes, ' ! ', { limit: 5, minScore: 0 })).to.deep.equal([]);
    expect(keywordSearch(recipes, 'brands zzz', { limit: 5, minScore: 0.9 })).to.deep.equal([]);
    expect(keywordSearch(recipes, 'zzz', { limit: 5, minScore: 0 })).to.deep.equal([]);
  });

  it('breaks ties by name and honours the limit', () => {
    const tied = [recipe('b', 'brands'), recipe('a', 'brands')];
    const hits = keywordSearch(tied, 'brands', { limit: 1, minScore: 0 });
    expect(hits.map((h) => h.recipe.getName())).to.deep.equal(['a']);
  });
});
