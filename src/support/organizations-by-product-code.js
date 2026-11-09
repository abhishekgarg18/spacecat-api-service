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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

/**
 * Collects the DISTINCT organizations that own at least one site enrolled (onboarded) for the
 * given product code. Pages through Site.allByEnrollmentFiltered - a single
 * sites -> site_enrollments!inner -> entitlements!inner query per page, range-paginated -
 * rather than SiteEnrollment.allSiteIdsByProductCode, which is unpaginated and would silently
 * truncate at the PostgREST row cap as enrollments grow.
 *
 * Extracted from organizations.js's own private closure (OrganizationsController's
 * getByProductCode/getByAccessMapSheet) so a second caller - the bulk feature-flag endpoint in
 * feature-flags.js - can enumerate the same org set without a second, drifting copy of this
 * pagination logic.
 * @param {object} dataAccess - Request's `dataAccess`, providing `Site`/`Organization` models.
 * @param {string} productCode - Product code (already validated/uppercased by the caller).
 * @returns {Promise<Array<object>>} Raw Organization model instances (not DTO'd).
 */
export const fetchOrganizationsForProductCode = async (dataAccess, productCode) => {
  const { Site, Organization } = dataAccess;
  const PAGE_SIZE = 1000;
  const orgIds = new Set();
  let cursor;
  do {
    // eslint-disable-next-line no-await-in-loop
    const { data: sites, cursor: nextCursor } = await Site.allByEnrollmentFiltered(
      { productCode },
      { limit: PAGE_SIZE, cursor, returnCursor: true },
    );
    sites.forEach((site) => {
      const orgId = site.getOrganizationId();
      if (hasText(orgId)) {
        orgIds.add(orgId);
      }
    });
    cursor = nextCursor;
  } while (cursor);

  if (orgIds.size === 0) {
    return [];
  }

  const { data: organizations } = await Organization.batchGetByKeys(
    [...orgIds].map((organizationId) => ({ organizationId })),
  );
  return organizations;
};
