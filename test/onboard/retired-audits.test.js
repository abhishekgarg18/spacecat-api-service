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

import { readFileSync } from 'fs';
import { expect } from 'chai';

import { PLG_CONFIG_HANDLERS } from '../../src/controllers/plg/plg-onboarding/site-setup.js';

// V1 audits retired in favour of Mystique V2 scheduled scans. Onboarding must
// never auto-enable them again (manual runs are not covered here). To retire
// another audit, add it here and remove it from PLG_CONFIG_HANDLERS and
// static/onboard/profiles.json.
const RETIRED_V1_AUDITS = [
  'broken-backlinks',
  'broken-backlinks-auto-suggest',
];

describe('Retired V1 audits are not auto-enabled by onboarding', () => {
  const profiles = JSON.parse(
    readFileSync(new URL('../../static/onboard/profiles.json', import.meta.url), 'utf8'),
  );

  RETIRED_V1_AUDITS.forEach((auditType) => {
    it(`PLG_CONFIG_HANDLERS does not include ${auditType}`, () => {
      expect(PLG_CONFIG_HANDLERS).to.not.include(auditType);
    });

    Object.entries(profiles).forEach(([profileName, profile]) => {
      it(`onboard profile "${profileName}" does not include ${auditType}`, () => {
        expect(Object.keys(profile.audits || {})).to.not.include(auditType);
      });
    });
  });
});
