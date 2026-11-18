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

import { normalizeImsOrgId } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

/*
 * Server-side evaluation of the LLMO UI's LaunchDarkly flags, for read models that must show what
 * the UI shows for the same tenant (Opportunity View cards, the geo-experiment report).
 */

/**
 * The LaunchDarkly multi-context the LLMO UI sends: the environment, the routed organization with
 * its IMS org as `identityProviderId` (RFC project-elmo-ui#109, Decision 1), the site and the
 * session viewer (LLMO-8782). Optional parts are left out when absent, as the UI leaves them out.
 *
 * @param {object} input
 * @param {string} input.environment `AWS_ENV`.
 * @param {string} input.organizationId The routed organization id.
 * @param {string} [input.imsOrgId] The routed organization's IMS org.
 * @param {{ key: string, name: string, baseUrl: string }} [input.site] The site context.
 * @param {string|null} [input.viewerImsOrgId] The session viewer's IMS org.
 * @returns {object} The LaunchDarkly multi-context.
 */
export function buildLlmoUiFlagContext({
  environment, organizationId, imsOrgId, site, viewerImsOrgId,
}) {
  return {
    kind: 'multi',
    environment: { key: environment, name: environment },
    organization: {
      key: organizationId,
      name: organizationId,
      // The targeting values are `<id>@AdobeOrg`.
      ...(hasText(imsOrgId) && { identityProviderId: normalizeImsOrgId(imsOrgId) }),
    },
    ...(site && { site }),
    ...(viewerImsOrgId && { viewer: { key: viewerImsOrgId, identityProviderId: viewerImsOrgId } }),
  };
}

/**
 * Evaluates flags for one context. A flag LaunchDarkly cannot answer reads as off, as in the UI
 * (`!!flags[key]`), and is listed in `unavailable`: `LaunchDarklyClient.variation` returns the
 * default on any SDK failure and for a flag LaunchDarkly does not define, so the default `null`
 * is the "unavailable" signal for both.
 *
 * @param {object} context The request context (`env`, `log`).
 * @param {object} ldContext The context from `buildLlmoUiFlagContext`.
 * @param {string[]} flagKeys LaunchDarkly flag keys.
 * @returns {Promise<{ values: Record<string, boolean>, unavailable: string[] }>}
 */
export async function evaluateLlmoUiFlags(context, ldContext, flagKeys) {
  let results;
  try {
    if (!hasText(context.env?.AWS_ENV)) {
      throw new Error('AWS_ENV is required');
    }
    const client = LaunchDarklyClient.createFrom(context);
    // Settled one by one: a flag that fails reads as off without taking the others with it.
    const settled = await Promise.allSettled(flagKeys.map((key) => (
      client.variation(key, ldContext, null))));
    results = settled.map((result) => (result.status === 'fulfilled' ? result.value : null));
  } catch (error) {
    context.log?.warn?.(`[llmo-ui-flags] Flags unavailable: ${error.message}`);
    results = flagKeys.map(() => null);
  }
  const values = Object.fromEntries(flagKeys.map((key, i) => [key, results[i] === true]));
  const unavailable = flagKeys.filter((key, i) => typeof results[i] !== 'boolean');
  if (unavailable.length > 0) {
    context.log?.warn?.(`[llmo-ui-flags] Flags read as off: ${unavailable.join(', ')}`);
  }
  return { values, unavailable };
}
