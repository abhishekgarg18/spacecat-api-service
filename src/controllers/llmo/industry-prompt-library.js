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

import {
  badRequest, forbidden, internalServerError, notFound, ok,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { Entitlement as EntitlementModel } from '@adobe-aem-sites/spacecat-shared-data-access';
import { UnauthorizedProductError } from '../../support/errors.js';
import { EntitlementDenialError } from '../../support/entitlement-denial-error.js';

// Constant private key in the environment's S3 bucket (VULN-40361). The key never comes from
// the request: every caller gets a URL for this one object, and only after the org check.
export const INDUSTRY_PROMPT_LIBRARY_KEY = 'workspace/llmo/prompt-library/llmo-industry-prompt-library.xlsx';

// The UI downloads the bytes right after this call, so the URL only needs to live briefly.
export const INDUSTRY_PROMPT_LIBRARY_URL_TTL_SECONDS = 5 * 60;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

/**
 * GET /v2/orgs/:spaceCatId/prompt-library/industry
 *
 * Returns a short-lived presigned URL for the Industry Prompt Library workbook. The caller
 * must belong to the organization and hold an LLMO entitlement for it (`x-product: LLMO`);
 * admins are allowed by `hasAccess`. When FACS is enforced for the org and defers to the
 * controller (`context.attributes.facs.enabled`), the caller also needs `llmo/can_view`, as in
 * the other org-level LLMO handlers (Custom Views, recipes).
 *
 * @param {object} context - Universal request context.
 * @param {object} accessControlUtil - The controller's AccessControlUtil instance.
 * @returns {Promise<Response>} `{ presignedUrl, expiresAt }`.
 */
export async function handleIndustryPromptLibrary(context, accessControlUtil) {
  const { log, s3 } = context;
  const { spaceCatId } = context.params ?? {};

  if (!isValidUUID(spaceCatId)) {
    return badRequest('Organization ID must be a valid UUID');
  }

  try {
    const organization = await context.dataAccess.Organization.findById(spaceCatId);
    if (!organization) {
      return notFound('Organization not found');
    }

    let allowed;
    try {
      allowed = await accessControlUtil.hasAccess(
        organization,
        '',
        EntitlementModel.PRODUCT_CODES.LLMO,
      );
    } catch (error) {
      if (error instanceof UnauthorizedProductError || error instanceof EntitlementDenialError) {
        return forbidden('LLMO access is required to download the Industry Prompt Library');
      }
      throw error;
    }
    if (!allowed) {
      return forbidden('Only users belonging to the organization can download the Industry Prompt Library');
    }
    // The route has no ReBAC resource, so facsWrapper defers here when the JWT lacks
    // llmo/can_view; membership and entitlement alone don't grant the read.
    const { attributes } = context;
    if (attributes?.facs?.enabled && !attributes.authInfo?.hasFacsPermission?.('llmo/can_view')) {
      return forbidden('LLMO read capability is required to download the Industry Prompt Library');
    }

    if (!s3?.s3Client || !s3.s3Bucket) {
      log.error('Industry Prompt Library: S3 storage is not configured for this environment');
      return internalServerError('The Industry Prompt Library is temporarily unavailable');
    }

    // Taken before signing, so the reported expiry is never later than the signature's.
    const expiresAt = Date.now() + INDUSTRY_PROMPT_LIBRARY_URL_TTL_SECONDS * 1000;
    const command = new s3.GetObjectCommand({
      Bucket: s3.s3Bucket,
      Key: INDUSTRY_PROMPT_LIBRARY_KEY,
    });
    const presignedUrl = await s3.getSignedUrl(s3.s3Client, command, {
      expiresIn: INDUSTRY_PROMPT_LIBRARY_URL_TTL_SECONDS,
    });

    return ok({
      presignedUrl,
      expiresAt: new Date(expiresAt).toISOString(),
    }, NO_STORE);
  } catch (error) {
    log.error(`Industry Prompt Library: request failed for org ${spaceCatId}`, error);
    return internalServerError('The Industry Prompt Library is temporarily unavailable');
  }
}
