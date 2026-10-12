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

// Models the table's unique constraint and atomic mutations, not a per-module
// cache. Separate clients share only rows; each request has its own query builder.
export function createAlertStore() {
  const rows = new Map();
  const store = { rows, errorFor: () => null };
  store.createContext = () => ({
    dataAccess: {
      services: {
        postgrestClient: {
          from(table) {
            if (table !== 'idempotency_keys') {
              throw new Error(`Unexpected table: ${table}`);
            }
            let action;
            let values;
            const filters = [];
            const query = {
              delete() {
                action = 'delete';
                return query;
              },
              insert(row) {
                action = 'insert';
                values = row;
                return query;
              },
              update(row) {
                action = 'update';
                values = row;
                return query;
              },
              eq(field, value) {
                filters.push([field, value, 'eq']);
                return query;
              },
              lte(field, value) {
                filters.push([field, value, 'lte']);
                return query;
              },
              then(resolve, reject) {
                return Promise.resolve().then(() => {
                  const error = store.errorFor(action, filters);
                  if (error) {
                    return { error };
                  }
                  if (action === 'insert') {
                    const key = JSON.stringify([
                      values.key, values.organization_id, values.endpoint,
                    ]);
                    if (rows.has(key)) {
                      return { error: { code: '23505' } };
                    }
                    rows.set(key, { ...values });
                  } else {
                    for (const [key, row] of rows) {
                      const matches = filters.every(([field, value, operator]) => (
                        operator === 'eq' ? row[field] === value : row[field] <= value
                      ));
                      if (matches && action === 'delete') {
                        rows.delete(key);
                      }
                      if (matches && action === 'update') {
                        rows.set(key, { ...row, ...values });
                      }
                    }
                  }
                  return { error: null };
                }).then(resolve, reject);
              },
            };
            return query;
          },
        },
      },
    },
  });
  return store;
}
