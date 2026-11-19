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
import { contextSchema, parse, snapshotFlagSchema } from '../storage/contracts.js';
import { StorageError } from '../storage/errors.js';
import { evaluateRules } from './rules.js';
import { activeChoiceScope, buildRevision, governingTime } from './revision.js';
/** @typedef {import('../storage/contracts.js').Selection} Selection */
/** @typedef {import('../storage/contracts.js').FlagContext} FlagContext */
/** @typedef {import('../storage/contracts.js').GroupObservation} GroupObservation */
/** @typedef {import('../storage/contracts.js').FlagType} FlagType */
/** @typedef {{status: 'error', code: string, expectedType?: FlagType,
 * actualType?: FlagType}} ErrorResult */
/** @typedef {{status: 'ok', flagId: string, type: FlagType,
 * value: import('../storage/contracts.js').Scalar, disabled: boolean,
 * evaluationRevision: import('./revision.js').Revision, reason: string,
 * governingChangedAt: string, governingScope?: 'organization'|'brand',
 * ruleId?: string}} OkResult */
/** Pure trusted in-process boundary: input context was normalized/authorized by ff-auth.
 * It is checked, never enriched or inferred here. Callers must reauthorize resources
 * before reuse; a valid revision does not grant tenant access.
 * @param {Selection} selection @param {FlagContext} context @param {unknown} input
 * @param {() => void} [compare] @returns {OkResult | ErrorResult}
 */
export function evaluateSnapshotFlag(selection, context, input, compare) {
  parse(contextSchema, context, 'INVALID_CONTEXT');
  // Refuse unnormalized UUID input rather than silently changing the authorized context.
  for (const key of ['organizationId', 'brandId', 'siteId']) {
    const value = context[/** @type {keyof FlagContext} */(key)];
    if (value !== undefined && value !== value.toLowerCase()) {
      throw new StorageError('INVALID_CONTEXT');
    }
  }
  const validated = snapshotFlagSchema.safeParse(input);
  if (!validated.success) {
    return { status: 'error', code: 'INVALID_CONFIGURATION' };
  }
  const s = /** @type {import('../storage/contracts.js').SnapshotFlag} */ (input);
  if (s.name !== selection.name) {
    throw new StorageError();
  }
  if ('error' in s) {
    return s.error;
  }
  const d = s.definition;
  if (d.name !== selection.name) {
    throw new StorageError();
  }
  if (d.type !== selection.expectedType) {
    return {
      status: 'error',
      code: 'TYPE_MISMATCH',
      expectedType: selection.expectedType,
      actualType: d.type,
    };
  }
  // Missing applicable slots cannot be invented as never-seen: tombstones matter.
  const active = activeChoiceScope(s, context);
  if ((context.organizationId && !s.slots.managedOrganization)
        || (context.brandId && !s.slots.managedBrand) || (active && !s.slots.selfService)) {
    throw new StorageError();
  }
  if (new Set(d.rules.map((r) => r.id)).size !== d.rules.length
        || Object.keys(d.sourceChangedAt.rules).length !== d.rules.length
        || d.rules.some((r) => !Object.hasOwn(d.sourceChangedAt.rules, r.id))) {
    return { status: 'error', code: 'INVALID_CONFIGURATION' };
  }
  /** @type {Map<string, GroupObservation>} */
  const groups = new Map();
  for (const group of s.groups) {
    const key = group.groupId.toLowerCase();
    const previous = groups.get(key);
    if (previous && (previous.kind !== group.kind || previous.present !== group.present
            || previous.membershipVersion !== group.membershipVersion
               || previous.changedAt !== group.changedAt)) {
      throw new StorageError();
    }
    groups.set(key, group);
  }
  /** @type {Map<string, GroupObservation>} */
  const observed = new Map();
  /** @type {(string|null|undefined)[]} */
  const dependencies = [];
  /** @param {import('../storage/contracts.js').Scalar} value @param {string} reason
     * @param {string} changedAt @param {'organization'|'brand'} [scope] @param {string} [ruleId]
     * @returns {OkResult} */
  const result = (value, reason, changedAt, scope, ruleId) => ({
    status: 'ok',
    flagId: d.flagId.toLowerCase(),
    type: d.type,
    value,
    disabled: d.disabled,
    evaluationRevision: buildRevision(s, context, observed),
    reason,
    governingChangedAt: governingTime(changedAt, dependencies),
    ...(scope ? { governingScope: scope } : {}),
    ...(ruleId ? { ruleId } : {}),
  });
  try {
    dependencies.push(d.sourceChangedAt.disabled);
    if (d.disabled) {
      return result(d.disabledValue, 'DISABLED', d.sourceChangedAt.disabledValue);
    }
    for (const [key, scope, reason] of /** @type {const} */ ([
      ['managedBrand', 'brand', 'MANAGED_BRAND'],
      ['managedOrganization', 'organization', 'MANAGED_ORGANIZATION'],
    ])) {
      if (scope === 'brand' ? !!context.brandId : !!context.organizationId) {
        const slot = s.slots[key];
        dependencies.push(slot?.changedAt);
        if (slot?.state === 'set') {
          return result(slot.value, reason, slot.changedAt, scope);
        }
      }
    }
    if (context.organizationId) {
      dependencies.push(d.sourceChangedAt.selfService);
    }
    if (active) {
      const choice = s.slots.selfService;
      dependencies.push(choice?.changedAt);
      if (choice?.state === 'set') {
        return result(choice.value, 'SELF_SERVICE', choice.changedAt, active);
      }
    }
    const { rule } = evaluateRules(d.rules, context, groups, observed, compare);
    dependencies.push(...[...observed.values()].map((g) => g.changedAt));
    return rule ? result(rule.value, 'RULE', d.sourceChangedAt.rules[rule.id], undefined, rule.id)
      : result(d.defaultValue, 'DEFAULT', d.sourceChangedAt.defaultValue);
  } catch (error) {
    if (error instanceof StorageError && ['GROUP_UNAVAILABLE', 'INVALID_CONFIGURATION'].includes(error.code)) {
      return { status: 'error', code: error.code };
    }
    throw error;
  }
}
