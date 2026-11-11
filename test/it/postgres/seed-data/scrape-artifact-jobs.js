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

// Two scrape jobs on SITE_1's host (LLMO-8475). SITE_1's prerender status (seeded in
// MinIO by the scrape-files suite) records only the first, so the second stands for a
// job of another site on the same host.
export const SITE_1_RECORDED_JOB_ID = '08947500-0000-4000-8000-000000000001';
export const SITE_1_COHOST_JOB_ID = '08947500-0000-4000-8000-000000000002';

export function scrapeArtifactJobsFixture() {
  return [SITE_1_RECORDED_JOB_ID, SITE_1_COHOST_JOB_ID].map((id) => ({
    id,
    // composeBaseURL of SITE_1's host, as the scrape client records it.
    base_url: 'https://site1.example.com',
    processing_type: 'default',
    status: 'COMPLETE',
  }));
}
