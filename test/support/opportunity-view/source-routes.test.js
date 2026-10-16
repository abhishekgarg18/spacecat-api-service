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
import { findMatchedRouteKey, resolveRouteCapability } from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/route-utils.js';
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

    /*
     * The FACS gate on the view route has already admitted the caller, so a source read can only
     * refuse a caller the view admitted if it asks for more. It asks for exactly the same: the
     * capability and the resource (`:siteId`, through the same secondary resolver) are the view
     * route's own. (The S2S capability differs per source and is documented: an S2S consumer
     * needs `site:read` for the routes that map to it.)
     */
    it(`${route} needs the LLMO FACS capability the view route needs`, () => {
      expect(resolve(method, path, LLMO_ROUTES), route)
        .to.deep.equal(resolve('GET', 'opportunity-views/:opportunityId', LLMO_ROUTES));
    });
  });
});

/*
 * The daily citation reads share ONE allow/deny decision per path shape (`createSheetReader`). That
 * is only sound while every path of a shape resolves the same capability, in both capability maps,
 * and while no path segment can change which resource the FACS wrapper authorizes. Both are facts
 * about the route tables, so they are pinned here, where a change to them shows up.
 */
describe('Opportunity-view sheet reads share one decision per path shape', () => {
  // Values chosen to collide with literals that a future route might add: a data plane name, a week
  // folder, a file name, and the `row` suffix of the PATCH routes.
  const SHAPES = {
    'one segment': [
      'query-index.json', 'deployed-prerender-opportunity-urls.json', 'brand-presence', 'row', 'w40',
    ],
    'two segments': [
      'brand-presence/query-index.json', 'brand-presence/brandpresence-all-w40-2026.json',
      'agentic-traffic/agentictraffic-w40-2026.json', 'w40/row', 'brand-presence/row',
    ],
    'three segments': [
      'brand-presence/w40/brandpresence-all-w40-2026-051026.json', 'brand-presence/w40/query-index.json',
      'agentic-traffic/w40/agentictraffic-w40-2026-051026.json', 'a/b/row', 'brand-presence/brand-presence/w40',
    ],
  };
  const MAPS = {
    'required capabilities': routeRequiredCapabilities,
    ...Object.fromEntries(Object.entries(facsCapabilities.PRODUCTS_ROUTES)
      .map(([product, routes]) => [`${product} FACS routes`, routes])),
  };

  /** Every key of `map` matching the request, found by taking each match out and asking again. */
  const matchingKeys = (map, path) => {
    const remaining = { ...map };
    const context = { pathInfo: { method: 'GET', suffix: `/sites/${SITE_ID}/llmo/data/${path}` } };
    const found = [];
    let key = findMatchedRouteKey(context, remaining);
    while (key) {
      found.push(key);
      delete remaining[key];
      key = findMatchedRouteKey(context, remaining);
    }
    return found;
  };

  it('the three citation path shapes each resolve exactly one route key in every capability map, and different shapes resolve different keys', () => {
    Object.entries(MAPS).forEach(([name, map]) => {
      const keysByShape = Object.entries(SHAPES).map(([shape, paths]) => {
        const resolved = paths.map((path) => matchingKeys(map, path));
        // Every sample of a shape lands on the same one route (or on none, for a map that does not
        // carry the sheet routes at all); a second matching route would make the shape ambiguous.
        resolved.forEach((keys, i) => {
          expect(keys, `${name}: ${shape}: ${paths[i]}`).to.deep.equal(resolved[0]);
          expect(keys.length, `${name}: ${shape}: ${paths[i]}`).to.be.at.most(1);
        });
        return resolved[0];
      });
      const mapped = keysByShape.flat();
      if (name === 'required capabilities' || name === 'LLMO FACS routes') {
        // The maps the view's sources evaluate: all three shapes are present and distinct.
        expect(mapped, name).to.have.lengthOf(3);
        // The three shapes also carry the SAME capability. `citationsSheet` authorizes only the
        // one-segment shape before it answers a PG-migrated site with a degraded 200 (SC-06), which
        // is sound only while the daily shapes need nothing more; a stricter capability on a longer
        // shape would otherwise let that 200 reach a caller the daily route denies.
        expect(new Set(mapped.map((key) => JSON.stringify(map[key]))).size, name).to.equal(1);
      }
      expect(new Set(mapped).size, name).to.equal(mapped.length);
    });
  });

  it('no FACS resource alias is a sheet path param', () => {
    const aliases = Object.values(facsCapabilities.PRODUCTS_FACS_RESOURCE_PARAM_ALIASES)
      .flatMap((product) => Object.values(product).flat());
    const secondary = Object.values(facsCapabilities.PRODUCTS_FACS_SECONDARY_RESOURCE)
      .flatMap(({ aliases: list }) => list);
    ['sheetType', 'week', 'dataSource'].forEach((param) => {
      expect(aliases, param).to.not.include(param);
      expect(secondary, param).to.not.include(param);
      expect(facsCapabilities.FACS_NON_RESOURCE_PARAMS, param).to.include(param);
    });
  });
});
