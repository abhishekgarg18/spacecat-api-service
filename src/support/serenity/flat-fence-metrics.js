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
 * CloudWatch EMF metric emitter for the flat-mode fence (namespace `Mysticat/SerenityFence`).
 * Thin wrapper over the generic EMF emitter (`../metrics-emf.js`); best-effort and MUST NEVER
 * throw or affect control flow. Low-cardinality dimensions only (never brand/workspace ids).
 *
 * - `FlatFenceRefused` (Count, dims: Surface=elements|serenity) — a serenity-active brand with a
 *   NULL sub-workspace pointer was refused with 409 `semrushProvisioningIncomplete`.
 */

import { emitMetric, resolveEnvironment } from '../metrics-emf.js';

const NAMESPACE = 'Mysticat/SerenityFence';

/**
 * @param {'elements'|'serenity'} surface - Which route family the fence refused.
 * @returns {void}
 */
export function recordFlatFenceRefused(surface) {
  emitMetric(
    { name: 'FlatFenceRefused', dimensions: { Surface: surface } },
    { environment: resolveEnvironment(process.env), namespace: NAMESPACE },
  );
}
