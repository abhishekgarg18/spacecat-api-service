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
import {
  resetPostgres,
  seedFlatModeBrandFixture,
  seedDefaultMarketFlatFixture,
  seedActivationDuplicateNameFixture,
  seedActivationSiteConflictFixture,
  seedSentimentAnalysisProjectFixture,
  seedBrandReviewCandidatesFixture,
} from './seed.js';
import {
  resetSemrushMocks, setUmMockQuota, dumpUmMock, dumpPeMock, putPeBenchmark,
} from './setup.js';
import serenityTests from '../shared/tests/serenity.js';
import projectConfigurationIntegrationTests from '../shared/tests/serenity-project-configuration.js';
import projectCreateWorkspaceIntegrationTests from '../shared/tests/serenity-project-create-workspace.js';

serenityTests(() => ctx.httpClient, resetPostgres, resetSemrushMocks, {
  // Both mock dumps assert activation's persisted vendor state. The quota control remains for
  // future metered-write coverage after the allocator's flag-ON IT moved with SITES-49206.
  setUmMockQuota,
  dumpUmMock,
  dumpPeMock,
  putPeBenchmark,
  // Brand Presence elements IT: BRAND_1's project mapping + a flat-mode ORG_1 brand.
  seedBrandPresenceProject: seedSentimentAnalysisProjectFixture,
  seedFlatModeBrand: seedFlatModeBrandFixture,
  seedDefaultMarketFlat: seedDefaultMarketFlatFixture,
  seedActivationDuplicateName: seedActivationDuplicateNameFixture,
  seedActivationSiteConflict: seedActivationSiteConflictFixture,
  reviewCandidates: seedBrandReviewCandidatesFixture,
});

projectConfigurationIntegrationTests(
  () => ctx.httpClient,
  resetPostgres,
  seedSentimentAnalysisProjectFixture,
  () => ctx,
);

projectCreateWorkspaceIntegrationTests(() => ctx.httpClient, resetPostgres);
