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

import { expect } from 'chai';
import { PRODUCTS_CAPABILITIES } from '../../src/routes/facs-capabilities.js';
import {
  getProductRoles, getRoleCapabilities, getExactRole,
} from '../../src/support/product-role-resolver.js';

const BRAND_ADMIN_CAPABILITIES = [
  'llmo/can_view',
  'llmo/can_onboard',
  'llmo/can_configure',
  'llmo/can_deploy',
  'llmo/can_manage_users',
];

describe('product role resolver', () => {
  it('defines exactly the four LLMO brand roles', () => {
    const roles = getProductRoles('LLMO');
    expect(roles.map(({ name }) => name)).to.deep.equal([
      'Brand Admin', 'Brand Deployer', 'Brand Editor', 'Brand Viewer',
    ]);
    expect(roles.map(({ capabilities }) => capabilities.length)).to.deep.equal([5, 4, 3, 1]);
    expect(roles.map(({ semrushRole }) => semrushRole)).to.deep.equal([
      'role/workspace/admin', 'role/workspace/editor',
      'role/workspace/editor', 'role/workspace/viewer',
    ]);
    expect(roles[0].capabilities).to.deep.equal(BRAND_ADMIN_CAPABILITIES);
    expect(roles.flatMap(({ capabilities }) => capabilities))
      .to.satisfy((capabilities) => capabilities.every((capability) => (
        PRODUCTS_CAPABILITIES.LLMO.includes(capability)
      )));
    expect(roles.flatMap(({ capabilities }) => capabilities))
      .not.to.include.members(['llmo/can_view_workspace', 'llmo/can_edit_workspace']);
    for (const role of roles) {
      expect(getRoleCapabilities('LLMO', role.id)).to.deep.equal(role.capabilities);
      expect(getExactRole('LLMO', [...role.capabilities].reverse().concat(role.capabilities)))
        .to.deep.equal(role);
    }
  });

  it('requires an exact match without adding baseline or implied capabilities', () => {
    for (const capabilities of [
      [], ['llmo/can_onboard'], ['llmo/can_view', 'llmo/can_deploy'],
      ['llmo/can_view', 'llmo/can_configure'],
      ['llmo/can_view', 'aso/can_edit'], null, 'llmo/can_view',
    ]) {
      expect(getExactRole('LLMO', capabilities)).to.equal(null);
    }
  });

  it('handles unsupported products, unknown roles and no fit explicitly', () => {
    expect(getProductRoles('ASO')).to.deep.equal([]);
    expect(getProductRoles('__proto__')).to.deep.equal([]);
    expect(getProductRoles('toString')).to.deep.equal([]);
    expect(getExactRole('ASO', PRODUCTS_CAPABILITIES.ASO)).to.equal(null);
    expect(getRoleCapabilities('LLMO', 'unknown')).to.equal(null);
    expect(getRoleCapabilities('ASO', 'brand-admin')).to.equal(null);
  });

  it('does not expose mutable policy data to callers', () => {
    getProductRoles('LLMO')[0].capabilities.length = 0;
    getRoleCapabilities('LLMO', 'brand-admin').push('aso/can_edit');
    getExactRole('LLMO', ['llmo/can_view']).name = 'changed';
    expect(getProductRoles('LLMO')[0].capabilities).to.deep.equal(BRAND_ADMIN_CAPABILITIES);
    expect(getExactRole('LLMO', ['llmo/can_view']).name).to.equal('Brand Viewer');
  });
});
