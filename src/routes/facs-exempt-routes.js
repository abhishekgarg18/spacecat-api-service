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
 * FACS route exception list, per product. `facsWrapper` (from
 * `spacecat-shared-http-utils`) skips FACS evaluation for a route only when the
 * request's `x-product` header names a product whose list contains that route.
 * A missing or mismatched `x-product` is not exempt and still hits the FACS
 * governance gate. Every exempt route MUST enforce its own per-caller check in the
 * controller (`AccessControlUtil#hasAccess` on the owning site, or
 * `loadJobScopedToCaller`), because FACS no longer gates it.
 *
 * Requires `spacecat-shared-http-utils` >= 1.39.0 (pinned in package.json);
 * older wrappers ignore the option.
 *
 * Use only for features that are temporarily NOT placed under ReBAC. Keys are
 * uppercase product codes from `PRODUCTS_ROUTES`; each entry must be an explicit
 * `'METHOD /path'` key registered in `src/routes/index.js` and in that product's
 * `facs-capabilities.js` map (no wildcards). Keep the capability entries so
 * onboarding to ReBAC later is a removal here.
 *
 * See `mysticat-architecture/platform/decisions/facs-wrapper-route-exception-list.md`
 * (pending: Adobe-AEM-Sites/mysticat-architecture#77).
 */
// Preflight (owner: Preflight team, SITES-54086) — not under ReBAC yet.
// Remove once Preflight is onboarded to ReBAC. Per-caller checks:
// POST -> hasAccess(site) in createPreflightJob; GET -> loadJobScopedToCaller.
const PREFLIGHT_ROUTES = Object.freeze([
  'POST /preflight/jobs',
  'GET /preflight/jobs/:jobId',
]);

const FACS_EXEMPT_ROUTES = Object.freeze({
  ASO: PREFLIGHT_ROUTES,
  LLMO: PREFLIGHT_ROUTES,
});

export default FACS_EXEMPT_ROUTES;
