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

/**
 * @param {string} message
 * @param {number} status
 * @param {string} code
 * @param {unknown} [cause]
 */
export function createBrandTargetError(message, status, code, cause) {
  return Object.assign(new Error(message, { cause }), {
    status, code, retryable: status === 503, brandTargetError: true,
  });
}

/** @param {unknown} error */
export function isBrandTargetError(error) {
  return error !== null && typeof error === 'object'
    && Reflect.get(error, 'brandTargetError') === true;
}
