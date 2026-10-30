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
import { resetPostgres, seedFacsListReadsFixture } from './seed.js';
import { createLlmoAdminToken } from '../shared/auth.js';
import { createHttpClient } from '../shared/http-client.js';
import llmoStrategyTests from '../shared/tests/llmo-strategy.js';

let httpClient;

llmoStrategyTests(() => httpClient, async () => {
  await resetPostgres();
  const llmoAdmin = await createLlmoAdminToken({ trialEmail: 'test-llmo-admin@example.com' });
  httpClient = createHttpClient(ctx.baseUrl, { ...ctx.tokens, llmoAdmin });
}, {
  getContext: () => ctx,
  seedFacsFixture: seedFacsListReadsFixture,
});
