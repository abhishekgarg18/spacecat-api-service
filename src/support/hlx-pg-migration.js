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

/*
 * The one place that says which sites no longer read Helix `brand-presence` sheets because
 * those flows are served from Postgres. The LLMO data routes refuse them with a 403, and the
 * Opportunity View's citations source asks the same predicate before it reads a sheet. Adding a
 * site means editing this file, so both readers change together.
 */

/** Site IDs for which HLX `brandpresence` sheet data is blocked (PG migration). */
export const HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS = new Set([
  '9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3', // adobe.com Prod
  'c2473d89-e997-458d-a86d-b4096649c12b', // adobe.com Stage
  '59bdf35f-c0d4-4c51-9013-8a5b63d71eeb', // ekremney.com configured to use the adobe data folder for some reason
]);

export const HLX_SHEET_DATA_PG_MIGRATION_FORBIDDEN_MESSAGE = 'Access to HLX sheet data has been blocked for this site due to PG migration';

/**
 * True when HLX sheet data of `sheetType` must not be read for `siteId`: a PG-migrated site
 * asking for the `brand-presence` sheet type. Any other sheet type, or any other site, is open.
 * @param {string|undefined} siteId - The site id.
 * @param {string|undefined} sheetType - The first path segment of the sheet (e.g. brand-presence).
 * @returns {boolean}
 */
export function isHlxSheetDataBlocked(siteId, sheetType) {
  return sheetType === 'brand-presence' && HLX_BRANDPRESENCE_PG_MIGRATION_SITE_IDS.has(siteId);
}
