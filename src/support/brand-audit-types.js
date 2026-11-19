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

export const OFFSITE_AUDIT_TYPES = [
  'offsite-brand-presence',
  'cited-analysis',
  'reddit-analysis',
  'youtube-analysis',
  'wikipedia-analysis',
  'offsite-linkedin-analysis',
];

// Unlisted types skip brand admission; register every new brand-scoped audit here.
export const BRAND_SCOPED_AUDIT_TYPES = [
  ...OFFSITE_AUDIT_TYPES,
  'brand-claims',
  'llmo-customer-analysis',
];
