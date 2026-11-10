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

import { forbidden, internalServerError, notFound } from '@adobe-aem-sites/spacecat-shared-http-utils';
import AccessControlUtil from './access-control-util.js';
import { EntitlementDenialError } from './entitlement-denial-error.js';
import { UnauthorizedProductError } from './errors.js';

/**
 * Resolves the organization and verifies the caller has access to it.
 * Shared pre-flight of the org- and brand-scoped Semrush read controllers (the Elements
 * controller and the SEO controller).
 * Returns `{ organization }` on success or `{ error: Response }` on failure.
 *
 * @param {object} ctx - Request context.
 * @param {object} [options]
 * @param {string} [options.routeLabel] - names the route in the `[s2s]` / `[acl]` audit lines
 *   when the request carries no path suffix; each caller passes its own.
 * @param {string} [options.productCode] - additionally requires access to the named product.
 */
export async function authorizeOrgAccess(ctx, { routeLabel = 'unknown-route', productCode } = {}) {
  const spaceCatId = ctx?.params?.spaceCatId;
  const Organization = ctx?.dataAccess?.Organization;
  if (!Organization || typeof Organization.findById !== 'function') {
    return { error: internalServerError('Organization data-access not available') };
  }
  const organization = await Organization.findById(spaceCatId);
  if (!organization) {
    return { error: notFound(`Organization not found: ${spaceCatId}`) };
  }
  const accessControl = AccessControlUtil.fromContext(ctx);
  const log = ctx?.log;
  const requestId = ctx?.invocation?.id || 'unknown';
  const route = `${ctx?.pathInfo?.method || 'GET'} ${ctx?.pathInfo?.suffix || routeLabel}`;
  const isS2SConsumer = AccessControlUtil.isS2SConsumer(ctx);

  // Unchanged from the existing S2S auth flow: hasAccess() already handles admins
  // (hasAdminReadAccess()) and org membership via the JWT's own `tenants` claim - the SAME
  // check used for human session tokens. An S2S consumer issued a per-request,
  // customer-scoped token (its `tenants` claim naming the org) passes through here exactly
  // like a regular user; Layer 1 (required-capabilities.js) already gated entry to the route
  // on brand:read. Routes using a shared upstream identity can additionally require
  // product access, including entitlement validation, through the same access-control helper.
  let granted;
  let productDenied = false;
  let productDenialType;
  try {
    granted = productCode
      ? await accessControl.hasAccess(organization, '', productCode)
      : await accessControl.hasAccess(organization);
  } catch (error) {
    if (!(error instanceof EntitlementDenialError || error instanceof UnauthorizedProductError)) {
      throw error;
    }
    productDenied = true;
    productDenialType = error instanceof UnauthorizedProductError
      ? 'unauthorized-product' : 'entitlement-denied';
    granted = false;
  }
  if (isS2SConsumer) {
    const clientId = ctx?.s2sConsumer?.getClientId?.() || 'n/a';
    const consumerId = ctx?.s2sConsumer?.getId?.() || 'n/a';
    if (granted) {
      // Audit trail for S2S reads (READALL_CAPABILITY_DESIGN.md): log clientId, consumerId,
      // the org granted, and requestId on every successful S2S pass.
      log?.info(`[s2s] ${route} granted clientId=${clientId} consumerId=${consumerId} organizationId=${spaceCatId} requestId=${requestId}`);
    } else {
      log?.info(`[acl] Denied ${route} - reason=${productDenied ? 'no-product-access' : 'no-org-access'} clientId=${clientId} consumerId=${consumerId} requestId=${requestId}${productDenied ? ` denialType=${productDenialType}` : ''}`);
    }
  }
  if (!granted) {
    return {
      error: forbidden(productDenied
        ? 'User does not have access to this product'
        : 'User does not have access to this organization'),
    };
  }
  return { organization };
}
