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

export const SCRAPE_AGE_URL = 'https://scrape-age.example/page';

export function scrapeJobAgeFixture() {
  const jobs = ['default', 'form'].map((processingType, index) => ({
    id: `08936000-0000-4000-8000-00000000000${index + 1}`,
    base_url: 'https://scrape-age.example',
    processing_type: processingType,
    status: 'COMPLETE',
  }));
  const now = Date.now();
  const urls = jobs.flatMap((job) => [1, 14, 29].map((days) => ({
    scrape_job_id: job.id,
    url: SCRAPE_AGE_URL,
    processing_type: job.processing_type,
    status: 'COMPLETE',
    path: `scrapes/${job.processing_type}/${days}.json`,
    created_at: new Date(now - days * 24 * 60 * 60 * 1000).toISOString(),
  })));
  return { jobs, urls };
}
