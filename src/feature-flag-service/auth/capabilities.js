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

import { PRODUCTS_CAPABILITIES } from '../../routes/facs-capabilities.js';
import {
  listFacsAccessMappings, resolveSubjectGroupIds,
} from '../../support/state-access-mapping-utils.js';
import { requirePrincipal } from './identity.js';
import { authorizationLookup, reject, text } from './errors.js';

// v1 deliberately supports only this subset of the platform catalogue. Adding
// a platform permission does not silently amend the flag-service contract.
const V1_ACTIONS = {
  llmo: ['can_view', 'can_configure', 'can_onboard', 'can_deploy', 'can_manage_users'],
  aso: ['can_view', 'can_edit', 'can_configure', 'can_deploy', 'can_manage_users'],
};

export function supportedCapability(capability) {
  if (typeof capability !== 'string') {
    return false;
  }
  const [namespace, action, extra] = capability.split('/');
  return Object.hasOwn(V1_ACTIONS, namespace)
    && extra === undefined && V1_ACTIONS[namespace]?.includes(action) === true
    && PRODUCTS_CAPABILITIES[namespace.toUpperCase()].includes(capability);
}

/**
 * getMapping({principal, capability, scope}) is an approved current policy lookup:
 * {approvalReference, grantModel, scope, capability, resourceType, grantSources}.
 * No staff/customer/legacy equivalence, capability hierarchy or header selection.
 * Organization mappings need a separately approved exact-org checker, never an
 * arbitrary brand/site grant or enumeration of all current resources.
 */
export function createCapabilityAuthorizer({ getMapping, checkOrganizationCapability } = {}) {
  return async function authorizeCapability(principal, resources, capability, scope) {
    const { context, authInfo } = requirePrincipal(principal);
    if (!supportedCapability(capability)) {
      reject('INVALID_CAPABILITY', 400);
    }
    if (principal.kind !== 'human') {
      reject();
    }
    if (typeof getMapping !== 'function') {
      reject('POLICY_UNMAPPED');
    }
    const mapping = await authorizationLookup(() => getMapping({ principal, capability, scope }));
    if (!text(mapping?.approvalReference) || mapping.scope !== scope
      || mapping.capability !== capability || mapping.grantModel !== principal.grantModel) {
      reject('POLICY_UNMAPPED');
    }
    if (scope === 'organization') {
      if (mapping.resourceType !== 'organization'
        || typeof checkOrganizationCapability !== 'function') {
        reject('POLICY_UNMAPPED');
      }
      const allowed = await authorizationLookup(() => checkOrganizationCapability({
        principal, organization: resources.organization, capability, mapping,
      }));
      if (allowed !== true) {
        reject();
      }
      return { capability, mappingApprovalReference: mapping.approvalReference };
    }
    const product = capability.split('/')[0].toUpperCase();
    const resourceType = { LLMO: 'brand', ASO: 'site' }[product];
    if (principal.grantModel !== 'facs' || scope !== resourceType
      || mapping.resourceType !== resourceType || !resources[resourceType]) {
      reject('POLICY_UNMAPPED');
    }
    if (!Array.isArray(mapping.grantSources)
      || !mapping.grantSources.every((source) => ['session', 'state'].includes(source))) {
      reject('POLICY_UNMAPPED');
    }
    // Universal session grants are scoped to a single, matching resource org;
    // they are not portable across a delegated target.
    const { resourceId, sessionBound } = await authorizationLookup(() => {
      const id = resourceType === 'brand' ? resources.brand.id : resources.site.getId();
      const tenants = authInfo.getTenantIds();
      const imsOrgId = resources.organization.getImsOrgId();
      return {
        resourceId: id,
        sessionBound: principal.viewerImsOrgId === imsOrgId && tenants.length === 1
          && tenants[0].split('@')[0] === imsOrgId.split('@')[0],
      };
    });
    if (mapping.grantSources?.includes('session') && sessionBound
      && authInfo.hasFacsPermission(capability)) {
      return { capability, mappingApprovalReference: mapping.approvalReference };
    }
    if (!mapping.grantSources?.includes('state')) {
      reject();
    }
    const postgrest = context.dataAccess?.services?.postgrestClient;
    if (!postgrest?.from) {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
    const groups = await authorizationLookup(() => (
      resolveSubjectGroupIds(context, { requireComplete: true })
    ));
    const subjects = [
      { subjectType: 'org', subjectId: principal.viewerImsOrgId },
      { subjectType: 'user', subjectId: principal.subjectId },
      ...(groups.length ? [{ subjectType: 'group', subjectIds: groups }] : []),
    ];
    const pages = await authorizationLookup(() => Promise.all(subjects.map((subject) => (
      listFacsAccessMappings(postgrest, {
        ...subject,
        imsOrgId: principal.viewerImsOrgId,
        product,
        resourceType,
        resourceId,
        requireComplete: true,
        // ASO opportunity-type grants are NOT site-level grants.
        compositeKeyType1: resourceType === 'site' ? 'scope' : 'all',
        compositeKeyValue1: resourceType === 'site' ? 'site' : 'all',
      })
    ))));
    if (!pages.some((rows) => rows.some((row) => (
      row.resource_id === resourceId && Array.isArray(row.granted_capabilities)
      && row.granted_capabilities.includes(capability)
    )))) {
      reject();
    }
    return { capability, mappingApprovalReference: mapping.approvalReference };
  };
}
