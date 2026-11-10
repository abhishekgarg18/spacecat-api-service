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

const view = 'llmo/can_view';
const onboard = 'llmo/can_onboard';
const configure = 'llmo/can_configure';
const deploy = 'llmo/can_deploy';
const manage = 'llmo/can_manage_users';

// Most privileged first: subset matching must choose the largest complete role.
const PRODUCT_ROLES = {
  LLMO: [
    {
      id: 'brand-admin',
      name: 'Brand Admin',
      capabilities: [view, onboard, configure, deploy, manage],
      semrushRole: 'role/workspace/admin',
    },
    {
      id: 'brand-deployer',
      name: 'Brand Deployer',
      capabilities: [view, onboard, configure, deploy],
      semrushRole: 'role/workspace/editor',
    },
    {
      id: 'brand-editor',
      name: 'Brand Editor',
      capabilities: [view, onboard, configure],
      semrushRole: 'role/workspace/editor',
    },
    {
      id: 'brand-viewer',
      name: 'Brand Viewer',
      capabilities: [view],
      semrushRole: 'role/workspace/viewer',
    },
  ],
};

/** Returns independent role descriptors; unsupported products have no role policy. */
export function getProductRoles(product) {
  const roles = Object.hasOwn(PRODUCT_ROLES, product) ? PRODUCT_ROLES[product] : [];
  return roles.map((role) => ({
    ...role, capabilities: [...role.capabilities],
  }));
}

/** Unknown products/roles return null, never an implicit Viewer grant. */
export function getRoleCapabilities(product, roleId) {
  return getProductRoles(product).find((role) => role.id === roleId)?.capabilities ?? null;
}

/** Set equality: order and duplicate entries do not affect a role. */
export function getExactRole(product, capabilities) {
  if (!Array.isArray(capabilities)) {
    return null;
  }
  const supplied = new Set(capabilities);
  return getProductRoles(product).find((role) => role.capabilities.length === supplied.size
    && role.capabilities.every((capability) => supplied.has(capability))) ?? null;
}
