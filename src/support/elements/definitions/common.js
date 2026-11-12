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
 * Filter-AST helpers shared by the dashboard definitions that use the Sentiment Analysis
 * filter grammar (Sentiment Analysis, AI Rankings).
 */

/**
 * Builds the `<column>` OR filter from a list of raw string values.
 *
 * @param {string[]} values
 * @param {string} column
 * @returns {{op: 'or', filters: object[]}|undefined} `undefined` for an empty list.
 */
export function orFilter(values, column) {
  if (!Array.isArray(values) || values.length === 0) {
    return undefined;
  }
  return { op: 'or', filters: values.map((val) => ({ op: 'eq', val, col: column })) };
}

/**
 * The four `CBF_date__*` nodes of a primary window and its comparison window.
 *
 * @param {{startDate: string, endDate: string, comparisonStartDate: string,
 *   comparisonEndDate: string}} filters
 * @returns {object[]}
 */
export function dateFilters(filters) {
  return [
    { op: 'gte', val: filters.startDate, col: 'CBF_date__start' },
    { op: 'lte', val: filters.endDate, col: 'CBF_date__end' },
    { op: 'gte', val: filters.comparisonStartDate, col: 'CBF_date__start_comparison' },
    { op: 'lte', val: filters.comparisonEndDate, col: 'CBF_date__end_comparison' },
  ];
}
