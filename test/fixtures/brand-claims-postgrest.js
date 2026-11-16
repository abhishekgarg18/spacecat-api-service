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
 * Minimal PostgREST query builder over in-memory tables. Supports the
 * select/eq/in/not/order/range/update chain the sync module uses.
 */
export function createFakePostgrest(tables, { errors = {}, updatedIds } = {}) {
  const calls = [];
  const from = (table) => {
    const state = {
      table, filters: [], update: null, inValues: [],
    };
    const run = (start, end) => {
      calls.push(state);
      const error = errors[`${table}${state.update ? ':update' : ''}`];
      if (error) {
        return Promise.resolve({ data: null, error });
      }
      const rows = (tables[table] || []).filter((row) => state.filters.every((f) => f(row)));
      if (state.update) {
        const ids = updatedIds ? rows.filter((row) => updatedIds.includes(row.id)) : rows;
        const data = ids.map((row) => ({ id: row.id.toUpperCase() }));
        return Promise.resolve({ data, error: null });
      }
      return Promise.resolve({ data: rows.slice(start, end + 1), error: null });
    };
    const builder = {
      select: () => builder,
      order: () => builder,
      eq: (col, value) => {
        state.filters.push((row) => row[col] === value);
        return builder;
      },
      in: (col, values) => {
        state.inValues.push(values);
        state.filters.push((row) => values.includes(row[col]));
        return builder;
      },
      not: (col) => {
        state.filters.push((row) => row[col] != null);
        return builder;
      },
      update: (values) => {
        state.update = values;
        return builder;
      },
      range: run,
      then: (resolve, reject) => run(0, Infinity).then(resolve, reject),
    };
    return builder;
  };
  return { from, calls };
}
