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

// @ts-check

import { buildLlmoUiFlagContext, evaluateLlmoUiFlags } from '../llmo-ui-flags.js';

/** The LaunchDarkly flag of sub-national markets (spec `abv-sub-national-markets.md`, D6). */
export const SUBNATIONAL_MARKETS_FLAG = 'FT_LLMO-7548';

/**
 * Is the sub-national markets feature on for this organization? Evaluated with the
 * organization context the LLMO UI sends (`key` = the SpaceCat organization ID of the request
 * path, `identityProviderId` = its IMS org), so one targeting rule serves the UI and the API.
 * Not `isFlagEnabledForIMSOrg`, which keys the organization by its IMS org. Any LaunchDarkly
 * failure reads as off, so the feature stays off.
 *
 * @param {any} context - the request context (`env` with `AWS_ENV` and `LD_SDK_KEY`, `log`).
 * @param {{organizationId: string, imsOrgId?: string|null}} organization
 * @returns {Promise<boolean>}
 */
export async function isSubnationalMarketsEnabled(context, { organizationId, imsOrgId }) {
  const ldContext = buildLlmoUiFlagContext({
    environment: context?.env?.AWS_ENV,
    organizationId,
    imsOrgId: imsOrgId ?? undefined,
  });
  const { values } = await evaluateLlmoUiFlags(context, ldContext, [SUBNATIONAL_MARKETS_FLAG]);
  return values[SUBNATIONAL_MARKETS_FLAG] === true;
}
