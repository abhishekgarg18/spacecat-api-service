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
export const ORG = '11111111-1111-4111-8111-111111111111';
export const BRAND = '22222222-2222-4222-8222-222222222222';
export const FLAG = '33333333-3333-4333-8333-333333333333';
export const GROUP = '44444444-4444-4444-8444-444444444444';
export const TIME = '2026-01-01T00:00:00.123456Z';
export const LATER = '2026-01-01T00:00:00.123457Z';
export const ETAG = '"ff1.c3ludGhldGlj"';
export const selection = { name: 'llmo.example', expectedType: 'boolean' };
export const context = { organizationId: ORG, brandId: BRAND };
export const unset = (version = '0', changedAt = null) => ({
  state: 'unset', version, changedAt, etag: ETAG,
});
export const slot = (value, version = '1', changedAt = TIME, type = 'boolean') => ({
  state: 'set', type, value, version, changedAt, etag: ETAG,
});
export const group = (present = true, membershipVersion = '1', kind = 'brand') => ({
  groupId: GROUP, kind, present, membershipVersion, changedAt: TIME,
});
export function snapshot(overrides = {}) {
  return {
    name: selection.name,
    definition: {
      flagId: FLAG,
      name: selection.name,
      type: 'boolean',
      disabled: false,
      disabledValue: false,
      defaultValue: false,
      rules: [],
      evaluationVersion: '1',
      sourceChangedAt: {
        disabled: TIME, disabledValue: TIME, defaultValue: TIME, selfService: TIME, rules: {},
      },
    },
    slots: { managedOrganization: unset(), managedBrand: unset() },
    groups: [],
    ...overrides,
  };
}
export function addRule(s, conditions, value = true, id = 'pilot') {
  const { rules, sourceChangedAt } = s.definition;
  rules.push({ id, conditions, value });
  Object.defineProperty(sourceChangedAt.rules, id, {
    value: TIME,
    enumerable: true,
    writable: true,
  });
  return s;
}
export const inGroup = { op: 'inGroup', groupId: GROUP };
