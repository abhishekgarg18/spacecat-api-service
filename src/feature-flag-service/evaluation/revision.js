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
import { parse, producedTimeSchema } from '../storage/contracts.js';
/** @typedef {import('../storage/contracts.js').SnapshotData} SnapshotData */
/** @typedef {import('../storage/contracts.js').FlagContext} FlagContext */
/** @typedef {import('../storage/contracts.js').GroupObservation} GroupObservation */
/** @typedef {{definition: string, managedOrganization?: string, managedBrand?: string,
 * selfService?: string, groups?: {groupId: string, membershipVersion: string}[]}} Revision */
/** Exact context determines which persisted choice is active, not its stored value.
 * @param {SnapshotData} snapshot @param {FlagContext} context
 */
export function activeChoiceScope(snapshot, context) {
  const scope = snapshot.definition.selfService?.scope;
  return context.organizationId && (scope === 'organization' || (scope === 'brand'
     && context.brandId))
    ? scope : undefined;
}
/** Versions never round through Number. Immutable flagId travels separately.
 * @param {SnapshotData} snapshot @param {FlagContext} context
 * @param {ReadonlyMap<string, GroupObservation>} observed @returns {Revision}
 */
export function buildRevision(snapshot, context, observed) {
  const revision = { definition: snapshot.definition.evaluationVersion };
  /** @type {Revision} */
  const result = revision;
  if (context.organizationId && snapshot.slots.managedOrganization) {
    result.managedOrganization = snapshot.slots.managedOrganization.version;
  }
  if (context.brandId && snapshot.slots.managedBrand) {
    result.managedBrand = snapshot.slots.managedBrand.version;
  }
  if (activeChoiceScope(snapshot, context) && snapshot.slots.selfService) {
    result.selfService = snapshot.slots.selfService.version;
  }
  if (observed.size) {
    result.groups = [...observed.entries()].sort(([a], [b]) => {
      if (a === b) {
        return 0;
      }
      return a < b ? -1 : 1;
    })
      .map(([groupId, g]) => ({ groupId, membershipVersion: g.membershipVersion }));
  }
  return result;
}
/** Exact Gregorian microsecond comparison, without losing the source's text or
 * rounding a six-digit fraction through Date's millisecond precision.
 * @param {string} value @returns {bigint}
 */
function instant(value) {
  parse(producedTimeSchema, value, 'INVALID_CONFIGURATION');
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const beforeYear = year - 1;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const beforeMonth = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
  const days = 365 * beforeYear + Math.floor(beforeYear / 4) - Math.floor(beforeYear / 100)
        + Math.floor(beforeYear / 400) + beforeMonth[month] + (leap && month > 2 ? 1 : 0) + day - 1;
  const zone = /([+-])(\d{2}):(\d{2})$/.exec(value);
  const offset = zone ? (Number(zone[2]) * 60 + Number(zone[3])) * (zone[1] === '-' ? -1 : 1) : 0;
  const seconds = days * 86400 + Number(value.slice(11, 13)) * 3600
        + Number(value.slice(14, 16)) * 60 + Number(value.slice(17, 19)) - offset * 60;
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? '';
  return BigInt(seconds) * 1000000n + BigInt(fraction.padEnd(6, '0'));
}
/** Keep the recorded spelling of the latest governing dependency, including ties.
 * @param {string} source @param {(string | null | undefined)[]} dependencies
 */
export function governingTime(source, dependencies) {
  let latest = source;
  let at = instant(source);
  for (const dependency of dependencies) {
    if (dependency) {
      const other = instant(dependency);
      if (other > at) {
        latest = dependency;
        at = other;
      }
    }
  }
  return latest;
}
