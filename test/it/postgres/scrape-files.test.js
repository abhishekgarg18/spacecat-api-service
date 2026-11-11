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
import { resetPostgres, seedScrapeArtifactJobsFixture } from './seed.js';
import scrapeFilesTests from '../shared/tests/scrape-files.js';

// Job-keyed artifacts are bound through scrape_jobs rows, so this suite seeds two jobs
// on SITE_1's host; the objects themselves live in MinIO.
scrapeFilesTests(() => ctx.httpClient, async () => {
  await resetPostgres();
  await seedScrapeArtifactJobsFixture();
}, resetPostgres);
