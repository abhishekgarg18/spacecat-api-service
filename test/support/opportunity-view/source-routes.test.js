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
 * The view re-asserts authorization by evaluating the REAL native route behind each read: the
 * suggestion feed answers to `GET .../suggestions`, each stored source to its own route. Those
 * routes are strings, and a rename on the native side would leave a stale string here that
 * resolves to NO capability, which for an S2S caller means no capability check at all and for a
 * FACS caller means an unmapped route. Neither failure is visible in any other test, because both
 * look like a route that simply has nothing to check.
 *
 * So every route the source layer constructs has to resolve in both maps. The strings come from
 * `SOURCE_ROUTES`, which is built from the same constants the reads use.
 */

import { expect } from 'chai';
import { resolveRouteCapability } from '@adobe/spacecat-shared-http-utils/src/auth/route-utils.js';
import { SOURCE_ROUTES } from '../../../src/support/opportunity-view/sources.js';
import routeRequiredCapabilities, { INTERNAL_ROUTES } from '../../../src/routes/required-capabilities.js';
import facsCapabilities from '../../../src/routes/facs-capabilities.js';

const SITE_ID = '33333333-3333-4333-b333-333333333333';
const LLMO_ROUTES = facsCapabilities.PRODUCTS_ROUTES.LLMO;

const resolve = (method, path, map) => {
  const capability = resolveRouteCapability({
    pathInfo: { method, suffix: `/sites/${SITE_ID}/${path}` },
  }, map);
  return (Array.isArray(capability) ? capability : [capability]).filter(Boolean);
};

describe('Opportunity-view source routes stay bound to the native routes', () => {
  it('declares every route the source layer re-asserts', () => {
    // Nine: the suggestion feed, the four prerender/commerce/experiment routes, the agentic hits
    // RPC, and all three sheet path lengths the citations reads use.
    expect(SOURCE_ROUTES).to.have.lengthOf(9);
  });

  SOURCE_ROUTES.forEach(([method, path]) => {
    const route = `${method} /sites/:siteId/${path}`;

    /*
     * Either the route declares an S2S capability, or it is on the deliberate
     * `INTERNAL_ROUTES` list of routes not exposed to S2S at all. Both are correct; what must
     * never happen is a route that is on neither list, because then the source's S2S check has
     * nothing to resolve and no record of why.
     */
    it(`${route} is either S2S-capability-mapped or deliberately not exposed to S2S`, () => {
      const accepted = resolve(method, path, routeRequiredCapabilities);
      const internal = INTERNAL_ROUTES.includes(route);
      expect(accepted.length > 0 || internal, route).to.equal(true);
      // Never both: the disjointness is what makes the decision readable.
      expect(accepted.length > 0 && internal, route).to.equal(false);
    });

    it(`${route} resolves an LLMO FACS capability`, () => {
      // Pattern resolution, not a key lookup: some of these routes carry path parameters.
      expect(resolve(method, path, LLMO_ROUTES), route).to.not.be.empty;
    });
  });
});
