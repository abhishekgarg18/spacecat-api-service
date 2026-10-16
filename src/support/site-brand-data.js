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

import { hasText, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

export class SiteBrandDataError extends Error {
  constructor(message, status, options) {
    super(message, options);
    this.status = status;
  }
}

/**
 * Read bodyData's parsed selectors, not a second interpretation of the URL.
 * Arrays (including duplicate/bracket query parameters) must never select a target.
 */
export function selectedBrandId(data = {}, { modelPrecedence = false } = {}) {
  const { brandId, model } = data;
  if (modelPrecedence && model !== undefined
    && (typeof model !== 'string' || !/^[\w.-]+$/.test(model))) {
    throw new SiteBrandDataError('Invalid model parameter', 400);
  }
  if (brandId !== undefined && brandId !== null
    && (typeof brandId !== 'string' || (hasText(brandId) && !isValidUUID(brandId)))) {
    throw new SiteBrandDataError('Invalid brandId parameter: expected a UUID', 400);
  }
  return (modelPrecedence && model) || !hasText(brandId) ? null : brandId.toLowerCase();
}
