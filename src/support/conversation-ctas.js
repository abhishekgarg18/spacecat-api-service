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

import { createHmac } from 'node:crypto';
import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import AccessControlUtil from './access-control-util.js';
import { resolveCallerImsUserId } from './utils.js';
import { requirePostgrest } from './postgrest-availability.js';
import { createWriterPostgrestClient } from './data-access.js';
import { readFeatureFlag } from './feature-flags-storage.js';
import { getBrandIdentity, listSiteIdsForBrands } from './brands-storage.js';
import { listViewableResourceIds, resolveSubjectGroupIds } from './state-access-mapping-utils.js';
import { isLlmoFacsEnforced } from './facs-site-visibility.js';
import {
  CTA_UUID_RE,
  findCtaDefinition,
  resolveConversationCta,
} from './conversation-cta-catalog.js';

export class CtaError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

// Only bounded identifiers from storage errors may reach logs; never row details or payloads.
export function ctaFailureMetadata(error) {
  const cause = error?.cause?.error ?? error?.cause ?? error;
  const storageCode = typeof cause?.code === 'string'
    && /^(?:[A-Z0-9]{5}|PGRST[0-9]{3})$/.test(cause.code) ? cause.code : undefined;
  const rawConstraint = cause?.constraint ?? cause?.constraint_name
    ?? (storageCode && typeof cause?.message === 'string'
      ? cause.message.match(/\bconstraint "([a-z][a-z0-9_]{0,62})"/)?.[1] : undefined);
  const constraint = typeof rawConstraint === 'string'
    && /^(?:conversation_cta_offers|service_requests)_[a-z0-9_]{1,40}$/.test(rawConstraint)
    ? rawConstraint : undefined;
  return {
    ...(storageCode ? { storageCode } : {}),
    ...(constraint ? { constraint } : {}),
  };
}

export function ctaErrorResponse(error, context) {
  const known = error instanceof CtaError;
  if (!known || error.status >= 500) {
    const errorClass = error?.cause ? 'storage' : 'internal';
    context?.log?.warn('Conversation CTA request failed', {
      code: known ? error.code : 'CTA_UNAVAILABLE',
      errorClass: known ? 'contract' : errorClass,
      ...ctaFailureMetadata(error),
    });
  }
  return createResponse(
    {
      code: known ? error.code : 'CTA_UNAVAILABLE',
      ...(known && error.code === 'INVALID_REQUEST'
        && ['contact.name', 'contact.email', 'brief', 'consent.locale'].includes(error.field)
        ? { field: error.field } : {}),
    },
    known ? error.status : 503,
    { 'cache-control': 'no-store' },
  );
}

export function requireCtaUser(context) {
  const auth = context.attributes?.authInfo;
  if (auth?.isAuthenticated?.() !== true) {
    throw new CtaError(401, 'UNAUTHENTICATED');
  }
  if (
    !['ims', 'jwt'].includes(auth.getType?.())
    || auth.isS2SConsumer?.()
    || context.s2sConsumer
    || auth.getProfile?.()?.is_s2s_consumer === true
  ) {
    throw new CtaError(403, 'END_USER_REQUIRED');
  }
  const callerId = resolveCallerImsUserId(context);
  if (!callerId) {
    throw new CtaError(401, 'UNAUTHENTICATED');
  }
  return callerId;
}

export async function authorizeCtaOrganization(context, { allowDisabled = false } = {}) {
  const callerId = requireCtaUser(context);
  const rawOrganizationId = context.params?.organizationId;
  const organizationId = typeof rawOrganizationId === 'string'
    ? rawOrganizationId.toLowerCase() : rawOrganizationId;
  if (!CTA_UUID_RE.test(organizationId)) {
    throw new CtaError(400, 'INVALID_ORGANIZATION');
  }
  const organization = await context.dataAccess.Organization.findById(organizationId);
  if (!organization) {
    throw new CtaError(404, 'NOT_FOUND');
  }
  const access = AccessControlUtil.fromContext(context);
  if (!(await access.hasAccess(organization))) {
    throw new CtaError(403, 'FORBIDDEN');
  }
  if (context.env?.CONVERSATION_CTAS_ENABLED !== 'true') {
    if (allowDisabled) {
      return {
        organization, organizationId, access, enabled: false,
      };
    }
    throw new CtaError(403, 'CTA_DISABLED');
  }
  if (
    requirePostgrest(context, { errorMessage: 'CTA storage unavailable' })
    || !context.env?.ABV_ID_HASH_SALT
  ) {
    throw new CtaError(503, 'CTA_UNAVAILABLE');
  }
  const actorHash = createHmac('sha256', context.env.ABV_ID_HASH_SALT)
    .update(`conversation_cta:${organizationId}:${callerId}`)
    .digest('hex');
  return {
    enabled: true,
    organization,
    organizationId,
    actorHash,
    access,
    client: createWriterPostgrestClient(context, context.log),
  };
}

export async function verifyCtaScope(context, auth, input) {
  const brandId = typeof input.brandId === 'string' ? input.brandId.toLowerCase() : input.brandId;
  const siteId = typeof input.siteId === 'string' ? input.siteId.toLowerCase() : input.siteId;
  if (
    (brandId !== undefined && !CTA_UUID_RE.test(brandId))
    || (siteId !== undefined && !CTA_UUID_RE.test(siteId))
  ) {
    throw new CtaError(400, 'INVALID_SCOPE');
  }
  const facs = context.attributes?.facs;
  const authInfo = context.attributes?.authInfo;
  const facsMarked = facs?.enabled || authInfo?.getProfile?.()?.facs_enabled === true;
  const needsBrandGrant = facsMarked
    && !auth.access.hasAdminAccess()
    && !authInfo?.hasFacsPermission?.('llmo/can_view')
    && await isLlmoFacsEnforced(context);
  // A brand grant cannot authorize organization-wide (brandless) context.
  if (needsBrandGrant && !brandId) {
    throw new CtaError(403, 'FORBIDDEN');
  }
  const scope = {
    organizationId: auth.organizationId,
    organizationName: auth.organization.getName(),
  };
  const brand = brandId
    ? await getBrandIdentity(auth.organizationId, brandId, auth.client) : undefined;
  if (brandId) {
    if (!brand || (brand.status ?? 'active') !== 'active') {
      throw new CtaError(409, 'SCOPE_UNAVAILABLE');
    }
    if (needsBrandGrant) {
      const visible = await listViewableResourceIds(auth.client, {
        imsOrgId: auth.organization.getImsOrgId(),
        product: 'LLMO',
        resourceType: 'brand',
        resourceIds: [brandId],
        subjectId: facs?.subjectId ?? authInfo.getProfile?.()?.sub,
        subjectGroupIds: resolveSubjectGroupIds(context, { requireComplete: true }),
        requireComplete: true,
      });
      if (!visible.has(brandId)) {
        throw new CtaError(409, 'SCOPE_UNAVAILABLE');
      }
    }
    scope.brandId = brandId;
    scope.brandName = brand.name;
  }
  if (siteId) {
    const site = await context.dataAccess.Site.findById(siteId);
    if (
      !site
      || site.getOrganizationId() !== auth.organizationId
      || !(await auth.access.hasAccess(site))
    ) {
      throw new CtaError(409, 'SCOPE_UNAVAILABLE');
    }
    // The verified primary-site identity is already scoped to this organization.
    // Linked sites still require membership; the shared listing omits null-status owners.
    if (brand && brand.baseSiteId !== siteId) {
      const sites = await listSiteIdsForBrands(auth.organizationId, [brandId], auth.client);
      if (!sites.has(siteId)) {
        throw new CtaError(409, 'SCOPE_UNAVAILABLE');
      }
    }
    scope.siteId = siteId;
  }
  return scope;
}

export function serviceRequestsEnabled(context) {
  return context?.env?.SERVICE_REQUESTS_ENABLED === 'true'
    && /^[CG][A-Z0-9]+$/.test(context?.env?.SERVICE_REQUEST_SLACK_CHANNEL_ID || '');
}

export async function ctaEligibility(auth, definition, context) {
  if (definition?.action.type === 'service_request'
    && !serviceRequestsEnabled(context)) {
    return false;
  }
  return (
    definition?.audience === 'llmo-org'
    && (await readFeatureFlag({
      organizationId: auth.organizationId,
      product: 'LLMO',
      flagName: definition.eligibilityFlag,
      postgrestClient: auth.client,
    })) === true
  );
}

export async function ctaQuery(query) {
  const { data, error } = await query;
  if (error) {
    throw Object.assign(new Error('CTA storage unavailable'), { cause: error });
  }
  return data;
}

export function callerOffers(auth) {
  return auth.client
    .from('conversation_cta_offers')
    .select('*')
    .eq('organization_id', auth.organizationId)
    .eq('actor_hash', auth.actorHash);
}

export function requestReceipt(row) {
  return {
    requestId: row.id,
    serviceId: row.service_id,
    status: row.status,
    createdAt: row.created_at,
  };
}

export async function offerRequest(auth, offerId) {
  return ctaQuery(
    auth.client
      .from('service_requests')
      .select('id,service_id,status,created_at,payload_hash')
      .eq('organization_id', auth.organizationId)
      .eq('actor_hash', auth.actorHash)
      .eq('cta_offer_id', offerId)
      .maybeSingle(),
  );
}

export async function hasOpenServiceRequest(auth, serviceId, brandId) {
  let query = auth.client.from('service_requests').select('id')
    .eq('organization_id', auth.organizationId)
    .eq('actor_hash', auth.actorHash)
    .eq('service_id', serviceId)
    .in('status', ['NEW', 'CONTACTED']);
  query = brandId ? query.eq('brand_id', brandId) : query.is('brand_id', null);
  return Boolean(await ctaQuery(query.maybeSingle()));
}

export async function loadCtaOffer(
  context,
  auth,
  offerId,
  verifiedScope,
  { relativeUrls = true } = {},
) {
  if (typeof offerId !== 'string' || !CTA_UUID_RE.test(offerId)) {
    throw new CtaError(400, 'INVALID_OFFER');
  }
  const offer = await ctaQuery(callerOffers(auth).eq('id', offerId).maybeSingle());
  if (!offer) {
    throw new CtaError(404, 'NOT_FOUND');
  }
  // Historical IDs are immutable even if a live resource is deleted or reassigned.
  const snapshot = offer.scope_snapshot;
  if (
    !snapshot
    || snapshot.organizationId !== auth.organizationId
    || (snapshot.brandId || null) !== offer.brand_id
    || (snapshot.siteId || null) !== offer.site_id
  ) {
    throw new CtaError(409, 'SCOPE_UNAVAILABLE');
  }
  // Evaluation may reuse its freshly authorized scope, but never for different stored IDs.
  const scope = verifiedScope
    && verifiedScope.organizationId === snapshot.organizationId
    && (verifiedScope.brandId || null) === offer.brand_id
    && (verifiedScope.siteId || null) === offer.site_id
    ? verifiedScope : await verifyCtaScope(context, auth, snapshot);
  const definition = findCtaDefinition(offer.cta_id, offer.cta_version);
  const eligible = definition && (await ctaEligibility(auth, definition, context));
  const cta = eligible
    ? resolveConversationCta(offer, scope, context.env.ABV_CTA_UI_ORIGIN, { relativeUrls }) : null;
  return {
    offer,
    scope,
    definition,
    cta,
  };
}

export function ctaStaffAuditActor(context) {
  if (!context.env?.ABV_ID_HASH_SALT) {
    throw new CtaError(503, 'CTA_UNAVAILABLE');
  }
  return createHmac('sha256', context.env.ABV_ID_HASH_SALT)
    .update(`service_request_staff:${requireCtaUser(context)}`).digest('hex');
}

export function requireCtaStaff(context) {
  requireCtaUser(context);
  if (!AccessControlUtil.fromContext(context).hasAdminAccess()) {
    throw new CtaError(403, 'FORBIDDEN');
  }
  if (requirePostgrest(context, { errorMessage: 'Staff queue unavailable' })) {
    throw new CtaError(503, 'CTA_UNAVAILABLE');
  }
  return context.dataAccess.services.postgrestClient;
}
