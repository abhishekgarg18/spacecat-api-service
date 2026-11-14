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

import { currentConsumer, requirePrincipal } from './identity.js';
import { authorizationLookup, reject, text } from './errors.js';

export const MANAGEMENT_ACTIONS = Object.freeze([
  'definition.create', 'definition.edit', 'definition.delete', 'definition.disable',
  'definition.enable', 'managed.set', 'managed.reset', 'import.definition', 'import.managed',
  'management.inspect', 'management.preview', 'management.history',
  'group.manage', 'prefix.manage', 'customer.reset',
]);
const ACTIONS = new Set(['evaluate.all', 'evaluate.global', ...MANAGEMENT_ACTIONS]);

/**
 * getGrants is a fresh approved registration lookup, separate from Consumer.
 * Each grant has approvalReference, clientId, imsOrgId, environment, capability,
 * actions and explicit flags (or an explicitly approved '*'). Management grants
 * additionally require sitesInternalAuthorityReference. No grant is implicit.
 */
export function createServiceAuthorizer({ getGrants } = {}) {
  return async function authorizeService(principal, { action, names = [] }) {
    requirePrincipal(principal);
    if (!ACTIONS.has(action) || principal.kind !== 'technical_account') {
      reject();
    }
    if (typeof getGrants !== 'function') {
      reject('APPROVAL_REQUIRED', 503);
    }
    const consumer = await currentConsumer(principal);
    const grants = await authorizationLookup(() => getGrants(principal));
    if (!Array.isArray(grants)) {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
    if (!Array.isArray(names) || !names.length || !names.every(text)) {
      reject();
    }
    const capabilities = await authorizationLookup(() => consumer.getCapabilities());
    const grant = grants.find((candidate) => text(candidate?.approvalReference)
      && candidate.clientId === principal.clientId
      && candidate.imsOrgId === principal.viewerImsOrgId
      && candidate.environment === principal.environment
      && text(candidate.capability)
      && Array.isArray(capabilities) && capabilities.includes(candidate.capability)
      && Array.isArray(candidate.actions) && candidate.actions.includes(action)
      && Array.isArray(candidate.flags)
      && names.every((name) => candidate.flags.includes(name) || candidate.flags.includes('*'))
      && (action.startsWith('evaluate.') || text(candidate.sitesInternalAuthorityReference)));
    if (!grant) {
      reject();
    }
    return Object.freeze({
      actor: Object.freeze({ kind: principal.kind, subjectId: principal.subjectId }),
      approvalReference: grant.approvalReference,
      action,
    });
  };
}
