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

// @ts-check

/**
 * CloudWatch EMF counter for project rows written without a Site and/or workspace by orgs
 * without `serenity_v2` (LLMO-8612; namespace `Mysticat/SerenityMappingRow`). Best-effort,
 * never throws. Dimensions are low-cardinality only (never brand/org/project ids).
 *
 * - `MappingRowSiteless` (Missing=site_id|semrush_workspace_id|both, Caller) — Count.
 */

import { emitMetric, resolveEnvironment } from '../metrics-emf.js';

const NAMESPACE = 'Mysticat/SerenityMappingRow';

/**
 * @param {string[]} missing
 * @param {string} [caller]
 */
export function recordMappingRowSiteless(missing, caller) {
  emitMetric({
    name: 'MappingRowSiteless',
    dimensions: {
      Missing: missing.length > 1 ? 'both' : missing[0],
      Caller: caller ?? 'unspecified',
    },
  }, { environment: resolveEnvironment(process.env), namespace: NAMESPACE });
}
