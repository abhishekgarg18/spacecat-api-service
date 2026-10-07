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

import { expect } from 'chai';
import { makeSpacecatRequest } from './utils/request-helpers.js';

const SITE_ID = '11111111-1111-4111-b111-111111111111';
const OPPORTUNITY_ID = '22222222-2222-4222-a222-222222222222';
const FIX_ID = '33333333-3333-4333-b333-333333333333';

describe('Fix revert - E2E Tests', function fixRevertSuite() {
  this.timeout(30000);

  describe('Auth wiring', () => {
    it('returns 401 without a session token', async () => {
      const response = await makeSpacecatRequest({
        path: `/sites/${SITE_ID}/opportunities/${OPPORTUNITY_ID}/fixes/revert`,
        method: 'POST',
        body: { fixIds: [FIX_ID] },
        skipAuth: true,
      });

      expect(response.status).to.equal(401);
    });
  });
});
