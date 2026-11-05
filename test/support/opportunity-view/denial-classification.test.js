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
 * `failureState` decides, for every failure of an access check, whether it is a DENIAL of this
 * caller (403 for the whole view) or an OUTAGE (a degraded 200). It makes that call from a list of
 * error class names, which is a second list that has to stay in step with the one place that
 * throws them.
 *
 * That drift has already caused the bug once: when `access-control-util.js` gained
 * `EntitlementDenialError`, the unset-tier denial stopped matching the message this used to look
 * for and silently became an outage, so an org with no tier read a partial 200 where the contract
 * promises a 403. A new denial class upstream would do the same thing again, and no behavioural
 * test would notice, because the new class simply is not thrown in any fixture.
 *
 * So this reads the upstream source and requires every error class it throws to be classified
 * ON PURPOSE: either listed as a denial, or named here as a deliberate outage. A new class is a
 * failure until someone decides which it is.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { DENIAL_ERROR_NAMES } from '../../../src/support/opportunity-view/sources.js';

const SOURCE = fileURLToPath(new URL('../../../src/support/access-control-util.js', import.meta.url));

/*
 * Deliberately NOT denials. A bare `Error` from an access check is a wiring or infrastructure
 * failure ("Missing context", "Missing entity"), which must stay an outage: classifying it as a
 * denial would answer 403 for a service fault and hide it from error alerting.
 * `StateLayerUnavailableError` (LLMO-8808) means the capability store could not be read, so the
 * caller was never evaluated; org write gates answer it with a 503, never a 403.
 */
const DELIBERATE_OUTAGES = ['Error', 'StateLayerUnavailableError'];

describe('Access-check failures are classified on purpose', () => {
  const thrown = [...new Set([...readFileSync(SOURCE, 'utf8')
    .matchAll(/throw new ([A-Za-z]*Error)\(/g)].map(([, name]) => name))].sort();

  it('finds the upstream throws at all, so this test cannot pass vacuously', () => {
    expect(thrown).to.include('EntitlementDenialError');
    expect(thrown).to.include('UnauthorizedProductError');
    expect(thrown.length).to.be.greaterThan(2);
  });

  thrown.forEach((name) => {
    it(`classifies ${name} as a denial or a deliberate outage`, () => {
      const classified = DENIAL_ERROR_NAMES.includes(name) || DELIBERATE_OUTAGES.includes(name);
      expect(
        classified,
        `${name} is thrown by access-control-util.js but neither listed in DENIAL_ERROR_NAMES nor `
        + 'named as a deliberate outage. Decide which it is: a denial answers 403 for the whole '
        + 'view, an outage degrades it to a 200 with a warning.',
      ).to.equal(true);
    });
  });

  it('lists no denial class the upstream no longer throws', () => {
    DENIAL_ERROR_NAMES.forEach((name) => {
      expect(thrown, `${name} is listed as a denial but nothing throws it any more`)
        .to.include(name);
    });
  });
});
