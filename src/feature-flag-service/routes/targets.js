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
/** Detached fragment only. LLMO-9647 owns mounting, capability/FACS/CDN/docs wiring.
 * @param {ReturnType<
 * typeof import('../../controllers/feature-flag-service/target-values.js').default
 * >} controller
 */
export default function createTargetRoutes(controller) {
  const organization = '/feature-flags/flag/:name/assignments/organizations/:organizationId';
  return Object.freeze({
    [`GET ${organization}`]: controller.readChoice,
    [`PATCH ${organization}`]: controller.writeChoice,
    [`PUT ${organization}`]: controller.setManaged,
    [`DELETE ${organization}`]: controller.resetManaged,
    [`GET ${organization}/brands/:brandId`]: controller.readChoice,
    [`PATCH ${organization}/brands/:brandId`]: controller.writeChoice,
    [`PUT ${organization}/brands/:brandId`]: controller.setManaged,
    [`DELETE ${organization}/brands/:brandId`]: controller.resetManaged,
    'GET /feature-flags/flag/:name/scopes': controller.inspectScopes,
  });
}
