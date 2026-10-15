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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';
import { codePointLength, sanitizeGuidanceText } from '../support/brand-guidance.js';

const EMAIL_NAME_MAX_LENGTH = 100;
const EMAIL_NAME_LINK_PATTERN = /(?:\b[a-z][a-z\d+.-]*:|www\.|(?:[\p{L}\p{N}-]+\.)+(?:[\p{L}]{2,}|xn--[a-z\d-]+)|(?:\d{1,3}\.){3}\d{1,3}|@)/iu;

/**
 * Normalizes a display name; null requests a caller-owned generic fallback.
 * HTML escaping remains the caller's responsibility.
 * @param {unknown} value
 * @returns {string|null}
 */
export function sanitizeEmailDisplayName(value) {
  if (typeof value !== 'string' || !hasText(value)) {
    return null;
  }
  const name = sanitizeGuidanceText(value.normalize('NFKC').replace(/\s+/gu, ' '))
    .replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  // Fold combining marks only in the link probe, preserving legitimate display names.
  const linkProbe = name.normalize('NFKD').replace(/\p{M}/gu, '')
    .replace(/[\u3002\uFF0E\uFF61]/gu, '.');
  if (!hasText(name)
    || codePointLength(name) > EMAIL_NAME_MAX_LENGTH
    || EMAIL_NAME_LINK_PATTERN.test(linkProbe)) {
    return null;
  }
  return name;
}
