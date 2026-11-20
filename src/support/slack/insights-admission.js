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

import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { Entitlement } from '@adobe-aem-sites/spacecat-shared-data-access';

/**
 * Re-checks, at submit time, what the command checked when the picker was posted: the
 * handler must not be deny-listed for the site and the site must be enrolled in ASO.
 * @returns {Promise<string|null>} a user-facing reason, or null when the run is admitted.
 */
export async function getInsightsAdmissionError(site, auditType, lambdaContext) {
  const { dataAccess, log } = lambdaContext;
  const configuration = await dataAccess.Configuration.findLatest();
  if (configuration.isHandlerDisabledForSite(auditType, site)) {
    return `Audit \`${auditType}\` is explicitly disabled for site \`${site.getBaseURL()}\`.`;
  }
  try {
    const tierClient = await TierClient.createForSite(
      lambdaContext,
      site,
      Entitlement.PRODUCT_CODES.ASO,
    );
    const { siteEnrollment } = await tierClient.checkValidEntitlement();
    if (siteEnrollment) {
      return null;
    }
  } catch (error) {
    log.error('Failed to check entitlement for Insights generation:', error);
  }
  return `Site \`${site.getBaseURL()}\` is not entitled for this audit.`;
}
