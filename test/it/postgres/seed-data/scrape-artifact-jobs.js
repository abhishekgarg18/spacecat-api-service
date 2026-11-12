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

// Two scrape jobs on SITE_1's host (LLMO-8475), and one on a third-party host. SITE_1's
// prerender status (seeded in MinIO by the scrape-files suite) records only the first,
// so the second stands for a job of another site on the same host.
export const SITE_1_RECORDED_JOB_ID = '08947500-0000-4000-8000-000000000001';
export const SITE_1_COHOST_JOB_ID = '08947500-0000-4000-8000-000000000002';
// An operator job on a third-party host (e.g. Brand Claims fact checking).
export const THIRD_PARTY_JOB_ID = '08947500-0000-4000-8000-000000000003';

export function scrapeArtifactJobsFixture() {
  return [
    // composeBaseURL of SITE_1's host, as the scrape client records it.
    { id: SITE_1_RECORDED_JOB_ID, base_url: 'https://site1.example.com' },
    { id: SITE_1_COHOST_JOB_ID, base_url: 'https://site1.example.com' },
    { id: THIRD_PARTY_JOB_ID, base_url: 'https://third-party.example.org' },
  ].map((job) => ({ ...job, processing_type: 'default', status: 'COMPLETE' }));
}
