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

import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import AccessControlUtil from '../../support/access-control-util.js';
import { getBrandIdentity, getBrandSiteMembership } from '../../support/brands-storage.js';
import { EntitlementDenialError } from '../../support/entitlement-denial-error.js';
import { UnauthorizedProductError } from '../../support/errors.js';
import { CUSTOMER_VISIBLE_TIERS } from '../../support/utils.js';
import { requirePrincipal } from './identity.js';
import { createCapabilityAuthorizer } from './capabilities.js';
import { createServiceAuthorizer } from './service-capabilities.js';
import { authorizationLookup, reject } from './errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UUID_FIELDS = new Set(['organizationId', 'brandId', 'siteId']);
const LIMITS = {
  resourceImsOrgId: 255,
  viewerImsOrgId: 255,
  siteBaseUrl: 2048,
  userKey: 255,
  entitlementId: 255,
  productCode: 255,
  tier: 255,
  applicationEnvironment: 255,
};

export function normalizeContext(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    reject('INVALID_CONTEXT', 400);
  }
  const context = {};
  for (const [field, value] of Object.entries(input)) {
    if (UUID_FIELDS.has(field)) {
      if (typeof value !== 'string' || !UUID.test(value)) {
        reject('INVALID_CONTEXT', 400);
      }
      context[field] = value.toLowerCase();
    } else {
      if (!Object.hasOwn(LIMITS, field) || typeof value !== 'string'
        || [...value].length < 1 || [...value].length > LIMITS[field]) {
        reject('INVALID_CONTEXT', 400);
      }
      context[field] = value;
    }
  }
  if ((context.brandId || context.siteId) && !context.organizationId) {
    reject('INVALID_CONTEXT', 400);
  }
  return Object.freeze(context);
}

async function checkPlatformAccess(fn) {
  return authorizationLookup(async () => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof EntitlementDenialError || error instanceof UnauthorizedProductError) {
        reject();
      }
      throw error;
    }
  });
}

// Do not use hasAccess()/authorizeOrgAccess here: their generic-admin shortcut
// is not flag-service target authority, and validateEntitlement also performs
// TrialUser bookkeeping. Reuse only the verified membership, live delegation
// and read-only entitlement/enrollment primitives; retain their admission checks.
async function authorizeHumanTarget(principal, resources) {
  const { context, authInfo } = requirePrincipal(principal);
  await checkPlatformAccess(async () => {
    const imsOrgId = resources.organization.getImsOrgId();
    const product = context.pathInfo.headers['x-product'];
    const member = authInfo.hasOrganization(imsOrgId) === true;
    const delegated = !member && resources.site && product
      && await AccessControlUtil.fromContext(context)
        .hasDelegatedSiteAccess(resources.site, imsOrgId, product);
    if (!member && delegated !== true) {
      reject();
    }
    if (resources.site && product) {
      const tierClient = await TierClient.createForSite(context, resources.site, product);
      const { entitlement, siteEnrollment } = await tierClient.checkValidEntitlement();
      if (!entitlement || !siteEnrollment) {
        reject();
      }
      const tier = entitlement.getTier();
      if (!hasText(tier) || !CUSTOMER_VISIBLE_TIERS.includes(tier)
        || (tier === EntitlementModel.TIERS.FREE_TRIAL
          && !hasText(authInfo.getProfile()?.trial_email))) {
        reject();
      }
    }
  });
}

// Only resource metadata, never flag storage. Always fresh, including known/
// unchanged requests. Commit-time ownership locks remain the MDS writer's job.
export async function resolveContextResources(principal, normalized) {
  const { context } = requirePrincipal(principal);
  const resources = {};
  if (!normalized.organizationId) {
    return resources;
  }
  const { Organization, Site, services } = context.dataAccess ?? {};
  resources.organization = await authorizationLookup(async () => {
    if (!Organization?.findById) {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
    return Organization.findById(normalized.organizationId);
  });
  if (!resources.organization) {
    reject('RESOURCE_NOT_FOUND', 404);
  }
  const imsOrgId = await authorizationLookup(() => {
    if (resources.organization.getId()?.toLowerCase() !== normalized.organizationId) {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
    return resources.organization.getImsOrgId();
  });
  if (typeof imsOrgId !== 'string' || !imsOrgId) {
    reject('AUTHORIZATION_UNAVAILABLE', 503);
  }
  if (normalized.resourceImsOrgId && normalized.resourceImsOrgId !== imsOrgId) {
    reject('INVALID_CONTEXT', 400);
  }
  if (normalized.brandId) {
    if (!services?.postgrestClient?.from) {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
    resources.brand = await authorizationLookup(() => getBrandIdentity(
      normalized.organizationId,
      normalized.brandId,
      services.postgrestClient,
    ));
    if (!resources.brand || resources.brand.status === 'deleted') {
      reject('RESOURCE_NOT_FOUND', 404);
    }
    if (resources.brand.id?.toLowerCase() !== normalized.brandId) {
      reject('AUTHORIZATION_UNAVAILABLE', 503);
    }
  }
  if (normalized.siteId) {
    resources.site = await authorizationLookup(async () => {
      if (!Site?.findById) {
        reject('AUTHORIZATION_UNAVAILABLE', 503);
      }
      return Site.findById(normalized.siteId);
    });
    if (!resources.site) {
      reject('RESOURCE_NOT_FOUND', 404);
    }
    await authorizationLookup(() => {
      if (resources.site.getId()?.toLowerCase() !== normalized.siteId) {
        reject('AUTHORIZATION_UNAVAILABLE', 503);
      }
      if (resources.site.getOrganizationId()?.toLowerCase() !== normalized.organizationId) {
        reject();
      }
    });
  }
  if (resources.site && resources.brand) {
    const membership = await authorizationLookup(() => getBrandSiteMembership(
      normalized.organizationId,
      normalized.brandId,
      services.postgrestClient,
    ));
    if (!membership || ![membership.baseSiteId, ...membership.siteIds]
      .some((id) => id?.toLowerCase() === normalized.siteId)) {
      reject();
    }
  }
  return resources;
}

/**
 * readCapabilities is trusted deployment policy, not targeting/product headers.
 * A brand/site without an approved applicable permission mapping fails closed.
 * authorizeGlobal is a separately approved human global authority (no default).
 * names is the complete selection, not the conditional client's known validators.
 */
export function createContextAuthorizer({
  authorizeCapability = createCapabilityAuthorizer(),
  authorizeService = createServiceAuthorizer(),
  readCapabilities = {},
  authorizeGlobal,
} = {}) {
  return async function authorizeContext(principal, input, { names = [] } = {}) {
    requirePrincipal(principal);
    const normalized = normalizeContext(input);
    if (principal.kind === 'human') {
      if ((normalized.viewerImsOrgId && normalized.viewerImsOrgId !== principal.viewerImsOrgId)
        || (normalized.userKey && normalized.userKey !== principal.subjectId)) {
        reject();
      }
    }
    if (principal.kind === 'technical_account') {
      await authorizeService(principal, { action: 'evaluate.all', names });
      if (!normalized.organizationId) {
        await authorizeService(principal, { action: 'evaluate.global', names });
      }
    }
    const resources = await resolveContextResources(principal, normalized);
    if (principal.kind === 'technical_account') {
      return { context: normalized, resources };
    }
    if (!resources.organization) {
      if (typeof authorizeGlobal !== 'function') {
        reject();
      }
      if (await authorizationLookup(() => authorizeGlobal(principal)) !== true) {
        reject();
      }
    } else {
      await authorizeHumanTarget(principal, resources);
      for (const scope of ['organization', 'brand', 'site']) {
        if (resources[scope] && (scope !== 'organization' || readCapabilities[scope])) {
          if (!readCapabilities[scope]) {
            reject('POLICY_UNMAPPED');
          }
          // eslint-disable-next-line no-await-in-loop
          await authorizeCapability(principal, resources, readCapabilities[scope], scope);
        }
      }
    }
    return { context: normalized, resources };
  };
}
