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

import { requirePrincipal } from './identity.js';
import { createCapabilityAuthorizer, supportedCapability } from './capabilities.js';
import { createContextAuthorizer, normalizeContext, resolveContextResources } from './context-access.js';
import { createManagementAuthorizer } from './management.js';
import { authorizationLookup, reject } from './errors.js';

function version(value) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,18})$/.test(value)
    || BigInt(value) > 9223372036854775807n) {
    reject('AUTHORIZATION_UNAVAILABLE', 503);
  }
  return value;
}

function commandKind(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)
    || Object.keys(command).length !== 1) {
    reject('INVALID_REQUEST', 400);
  }
  if (Object.hasOwn(command, 'value') && typeof command.value === 'boolean') {
    return 'set';
  }
  if (Object.hasOwn(command, 'reset') && command.reset === true) {
    return 'reset';
  }
  return reject('INVALID_REQUEST', 400);
}

function policyId(value) {
  try {
    return normalizeContext({ organizationId: value }).organizationId;
  } catch {
    return reject('AUTHORIZATION_UNAVAILABLE', 503);
  }
}

/**
 * readPolicy({name,target}) returns a CURRENT minimal projection of the merged
 * Definition + its bound PrefixRegistration:
 * {flagId,name,type,editVersion,writePolicyVersion,selfService?,prefixId,
 *   prefix?:{prefixId,policyVersion,selfServiceDefaults}}.
 * It reads no values/rules/managed slots. Prefix is needed ONLY for inheritance.
 * These are existing contract field names, not an amendment/new storage RPC.
 */
export function createSelfServiceAuthorizer({
  readPolicy,
  authorizeContext = createContextAuthorizer(),
  authorizeCapability = createCapabilityAuthorizer(),
  authorizeManagement = createManagementAuthorizer(),
} = {}) {
  return async function authorizeChoice(principal, {
    name, target, command, operation = 'write', managementReset = false,
  }) {
    requirePrincipal(principal);
    if (!['read', 'write'].includes(operation)) {
      reject('INVALID_REQUEST', 400);
    }
    const kind = operation === 'write' ? commandKind(command) : 'read';
    const normalized = normalizeContext(target);
    if (!normalized.organizationId
      || Object.keys(normalized).some((key) => !['organizationId', 'brandId'].includes(key))) {
      reject('INVALID_CONTEXT', 400);
    }
    let resources;
    let permission;
    if (managementReset) {
      if (operation !== 'write' || kind !== 'reset') {
        reject();
      }
      await authorizeManagement(principal, { action: 'customer.reset', names: [name] });
      resources = await resolveContextResources(principal, normalized);
    } else {
      if (principal.kind !== 'human') {
        reject();
      }
      ({ resources } = await authorizeContext(principal, normalized, { names: [name] }));
    }
    if (typeof readPolicy !== 'function') {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
    const policy = await authorizationLookup(() => readPolicy({ name, target: normalized }));
    if (!policy) {
      reject('FLAG_NOT_FOUND', 404);
    }
    if (policy.name !== name || policy.type !== 'boolean') {
      reject();
    }
    // Validate immutable identity/parent versions without a lossy Number conversion.
    const flagId = policyId(policy.flagId);
    const parent = { flagId, editVersion: version(policy.editVersion) };
    const policyBasis = { flagWritePolicyVersion: version(policy.writePolicyVersion) };
    if (managementReset) {
      policyBasis.source = 'management_reset';
    } else {
      const scope = normalized.brandId ? 'brand' : 'organization';
      if (policy.selfService?.scope !== scope) {
        reject();
      }
      // Settings GET grants only this applicable saved choice/ETag. It never
      // requires write capability or reads/evaluates a managed/effective value.
      if (operation === 'write') {
        const override = policy.selfService.requiredCapability;
        const { prefix } = policy;
        let capability = override;
        if (override === undefined && prefix?.selfServiceDefaults) {
          const { capabilityNamespace, defaultCapability } = prefix.selfServiceDefaults;
          capability = `${capabilityNamespace}/${defaultCapability}`;
        }
        if (!capability || !supportedCapability(capability)) {
          reject('POLICY_UNMAPPED');
        }
        if (override !== undefined) {
          policyBasis.source = 'override';
        } else {
          if (prefix?.prefixId !== policy.prefixId) {
            reject('AUTHORIZATION_UNAVAILABLE', 503);
          }
          policyBasis.source = 'prefix';
          policyBasis.prefixId = policyId(policy.prefixId);
          policyBasis.prefixPolicyVersion = version(prefix.policyVersion);
        }
        policyBasis.requiredCapability = capability;
        permission = await authorizeCapability(principal, resources, capability, scope);
      }
    }
    return Object.freeze({
      actor: Object.freeze({ kind: principal.kind, subjectId: principal.subjectId }),
      target: normalized,
      parent: Object.freeze(parent),
      ...(operation === 'write' ? { policyBasis: Object.freeze(policyBasis) } : {}),
      ...(permission ? { permission: Object.freeze(permission) } : {}),
      operation,
    });
  };
}
