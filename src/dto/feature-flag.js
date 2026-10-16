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
 * DTO for mysticat `feature_flags` PostgREST rows.
 */
export const FeatureFlagDto = {
  /**
   * @param {object} row - Snake_case row from PostgREST
   * @returns {object}
   */
  toJSON: (row) => ({
    id: row.id,
    organizationId: row.organization_id,
    product: row.product,
    flagName: row.flag_name,
    flagValue: row.flag_value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedBy: row.updated_by ?? null,
  }),

  /**
   * Serializes one exact scope for the brand-enrollment gate read.
   * @param {object|null} row - Snake_case PostgREST row, or null when unset
   * @param {object} scope - Requested row identity
   * @param {string} scope.organizationId
   * @param {'ASO'|'LLMO'} scope.product
   * @param {string} scope.flagName
   * @param {string|null} scope.brandId
   * @returns {object}
   */
  toScopeJSON: (row, {
    organizationId,
    product,
    flagName,
    brandId,
  }) => (row
    ? { ...FeatureFlagDto.toJSON(row), brandId: row.brand_id ?? null }
    : {
      id: null,
      organizationId,
      product,
      flagName,
      flagValue: null,
      createdAt: null,
      updatedAt: null,
      updatedBy: null,
      brandId,
    }),
};
