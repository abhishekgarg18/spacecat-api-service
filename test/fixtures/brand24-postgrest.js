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

export function serenityRow(organizationId, flagValue, brandId = null) {
  return {
    organization_id: organizationId,
    brand_id: brandId,
    product: 'LLMO',
    flag_name: 'serenity',
    flag_value: flagValue,
  };
}

/**
 * Fake PostgREST for the Brand24 Slack commands: one brand row, the `LLMO/serenity` flag rows,
 * a record of brand updates, and a record of `rpc` calls (the entitlement writes). `updateError`
 * fails brand updates and `rpcError` fails RPCs; `brandGoneOnWrite` makes both match no brand.
 */
export function fakeBrand24Postgrest({
  brand, flagRows, flagError = null, updateError = null, rpcError = null, brandGoneOnWrite = false,
}) {
  const updates = [];
  const rpcs = [];
  return {
    updates,
    rpcs,
    rpc: async (name, args) => {
      rpcs.push({ name, args });
      if (rpcError) {
        return { data: null, error: rpcError };
      }
      if (brandGoneOnWrite) {
        return { data: null, error: { code: 'PT404', message: 'brand_not_found' } };
      }
      return { data: true, error: null };
    },
    from: (table) => {
      let pending = null;
      const filters = [];
      const builder = {
        select: () => builder,
        eq: () => builder,
        neq: () => builder,
        is: (column, value) => {
          filters.push({ column, value });
          return builder;
        },
        update: (row) => {
          pending = row;
          updates.push(row);
          return builder;
        },
        maybeSingle: async () => {
          if (pending && updateError) {
            return { data: null, error: updateError };
          }
          if (brandGoneOnWrite && updates.length > 0) {
            return { data: null, error: null };
          }
          if (pending && filters.some(({ column, value }) => (brand?.[column] ?? null) !== value)) {
            return { data: null, error: null };
          }
          if (pending && brand) {
            Object.assign(brand, pending);
          }
          return { data: brand && { ...brand }, error: null };
        },
        then: (resolve, reject) => Promise.resolve(table === 'feature_flags'
          ? { data: flagError ? null : flagRows, error: flagError }
          : {}).then(resolve, reject),
      };
      return builder;
    },
  };
}
