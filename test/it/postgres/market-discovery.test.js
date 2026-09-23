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

import { ctx } from './harness.js';
import { resetPostgres } from './seed.js';
import { startBrand24Mock } from '../shared/helpers/brand24-mock.js';
import marketDiscoveryTests from '../shared/tests/market-discovery.js';

// Same port `BRAND24_BASE_URL` points at in env.js. Owned here rather than by the harness
// because this is the only suite that needs the vendor mock.
const MOCK_PORT = process.env.IT_BRAND24_MOCK_PORT || '8445';

let brand24Mock;

before(async () => {
  brand24Mock = await startBrand24Mock(MOCK_PORT);
});

after(async () => {
  if (brand24Mock) {
    await brand24Mock.stop();
    brand24Mock = null;
  }
});

marketDiscoveryTests(() => ctx.httpClient, resetPostgres, () => brand24Mock);
