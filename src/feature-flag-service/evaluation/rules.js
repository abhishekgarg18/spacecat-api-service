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
import { StorageError } from '../storage/errors.js';
/** @typedef {import('../storage/contracts.js').Rule} Rule */
/** @typedef {import('../storage/contracts.js').FlagContext} FlagContext */
/** @typedef {import('../storage/contracts.js').GroupObservation} GroupObservation */
const uuidFields = new Set(['organizationId', 'brandId', 'siteId']);
/** Ordered AND evaluation; group reads are lazy and record negative fallthrough.
 * The maps belong to ONE coherent snapshot/context, never a global membership cache.
 * @param {Rule[]} rules @param {FlagContext} context
 * @param {ReadonlyMap<string, GroupObservation>} groups
 * @param {Map<string, GroupObservation>} observed
 * @param {() => void} [compare] @returns {{rule?: Rule}}
 */
export function evaluateRules(rules, context, groups, observed, compare = () => { }) {
  for (const rule of rules) {
    const matches = rule.conditions.every((condition) => {
      compare();
      if (condition.op === 'inGroup') {
        if (!context.organizationId) {
          return false;
        }
        const groupId = condition.groupId.toLowerCase();
        const group = groups.get(groupId);
        if (!group) {
          throw new StorageError('GROUP_UNAVAILABLE');
        }
        if (group.kind === 'brand' && !context.brandId) {
          return false;
        }
        observed.set(groupId, group);
        return group.present;
      }
      const value = context[condition.attribute];
      if (value === undefined) {
        return false;
      }
      const expected = condition.op === 'eq' ? [condition.value] : condition.values;
      return expected.some((literal) => {
        compare();
        return value === (uuidFields.has(condition.attribute) ? literal.toLowerCase() : literal);
      });
    });
    if (matches) {
      return { rule };
    }
  }
  return {};
}
