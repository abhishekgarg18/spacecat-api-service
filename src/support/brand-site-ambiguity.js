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

import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';

import {
  BRAND_SITE_AMBIGUOUS_CODE,
  BRAND_SITE_AMBIGUOUS_MESSAGE,
} from './brands-storage.js';

export function createBrandSiteAmbiguityResponse() {
  return createResponse({
    message: BRAND_SITE_AMBIGUOUS_MESSAGE,
    code: BRAND_SITE_AMBIGUOUS_CODE,
  }, 409, { 'x-error': cleanupHeaderValue(BRAND_SITE_AMBIGUOUS_MESSAGE) });
}
