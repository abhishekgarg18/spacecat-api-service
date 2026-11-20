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
/** @typedef {{
 * definitions:
 * ReturnType<typeof import('../../controllers/feature-flag-service/definitions.js').default>,
 * prefixes:
 * ReturnType<typeof import('../../controllers/feature-flag-service/prefixes.js').default>,
 * groups: ReturnType<typeof import('../../controllers/feature-flag-service/groups.js').default>,
 * inventory:
 * ReturnType<typeof import('../../controllers/feature-flag-service/inventory.js').default>,
 * history:
 * ReturnType<typeof import('../../controllers/feature-flag-service/history.js').default>
 * }} Controllers */
/** Detached management fragment. LLMO-9647 owns mounting and runtime bindings.
 * @param {Controllers} controllers */
export default function createManagementRoutes({
  definitions: d, prefixes: p, groups: g, inventory: i, history: h,
}) {
  return Object.freeze({
    'POST /feature-flags': d.create,
    'GET /feature-flags': d.list,
    'GET /feature-flags/flag/:name': d.get,
    'PATCH /feature-flags/flag/:name': d.patch,
    'DELETE /feature-flags/flag/:name': d.remove,
    'GET /feature-flags/flag/:name/history': h.name,
    'GET /feature-flags/id/:flagId/history': h.flag,
    'GET /feature-flags/prefixes': p.list,
    'PUT /feature-flags/prefixes': p.setActive,
    'PATCH /feature-flags/prefixes/:prefix': p.patch,
    'GET /feature-flags/prefixes/:prefix/impact': p.impact,
    'POST /feature-flags/groups': g.create,
    'GET /feature-flags/groups': g.list,
    'GET /feature-flags/groups/:groupId': g.get,
    'PATCH /feature-flags/groups/:groupId': g.patch,
    'DELETE /feature-flags/groups/:groupId': g.remove,
    'GET /feature-flags/groups/:groupId/members': g.members,
    'GET /feature-flags/groups/:groupId/history': h.group,
    'PUT /feature-flags/groups/:groupId/members/organizations/:organizationId': g.putOrganization,
    'DELETE /feature-flags/groups/:groupId/members/organizations/:organizationId': g.deleteOrganization,
    'PUT /feature-flags/groups/:groupId/members/organizations/:organizationId/brands/:brandId': g.putBrand,
    'DELETE /feature-flags/groups/:groupId/members/organizations/:organizationId/brands/:brandId': g.deleteBrand,
    'GET /feature-flags/assignments': i.fleet,
    'GET /feature-flags/flag/:name/assignments': i.flag,
  });
}
