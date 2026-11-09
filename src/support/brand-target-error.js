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

const BRAND_LOOKUP_ERROR_CATEGORIES = new Set(['postgrest_failure', 'incomplete_binding']);
const BRAND_LOOKUP_CAUSE_NAMES = new Set([
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError',
]);

/**
 * Internal details for brand_target_invalid; they do not change status or retry policy.
 * IMPLICIT_BRAND_INACTIVE requires an existing, non-active implicit primary binding.
 */
export const BRAND_TARGET_REASONS = Object.freeze({
  IMPLICIT_BRAND_INACTIVE: 'implicit_brand_inactive',
});

/** @deprecated Use BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE. */
export const { IMPLICIT_BRAND_INACTIVE } = BRAND_TARGET_REASONS;

/**
 * @param {string} message Display-safe authored text; private backend details belong in cause.
 * @param {number} status
 * @param {string} code
 * @param {object} [options]
 * @param {unknown} [options.cause]
 * @param {typeof BRAND_TARGET_REASONS[keyof typeof BRAND_TARGET_REASONS]} [options.reason]
 */
export function createBrandTargetError(message, status, code, options = {}) {
  if (options instanceof Error) {
    throw new TypeError('Pass error causes as { cause }, not a positional Error.', { cause: options });
  }
  const { cause, reason } = options;
  return Object.assign(new Error(message, { cause }), {
    status,
    code,
    retryable: status === 503,
    brandTargetError: true,
    ...(reason === undefined ? {} : { reason }),
  });
}

/**
 * Only createBrandTargetError may set this display-safety marker.
 * Never set it on objects derived from external JSON.
 * @param {unknown} error
 */
export function isBrandTargetError(error) {
  return error !== null && typeof error === 'object'
    && Reflect.get(error, 'brandTargetError') === true;
}

/** @param {Error} error */
export function getBrandTargetErrorMessage(error) {
  return isBrandTargetError(error) ? error.message : 'Unexpected failure; check service logs';
}

/**
 * @param {Error} error
 * @param {'full onboarding' | 'Defaults'} operation
 */
export function getBrandTargetRecoveryHint(error, operation) {
  return isBrandTargetError(error)
    && Reflect.get(error, 'reason') === BRAND_TARGET_REASONS.IMPLICIT_BRAND_INACTIVE
    ? `Contact the service owner for existing-brand recovery; do not retry ${operation} with a brand UUID.`
    : '';
}

/**
 * @param {Error} error
 * @returns {'info' | 'error'}
 */
export function getBrandTargetErrorLogLevel(error) {
  return isBrandTargetError(error) && !Reflect.get(error, 'retryable') ? 'info' : 'error';
}

/**
 * @param {ReturnType<typeof createBrandTargetError>} error
 * @returns {string} Brand-free allowlisted lookup diagnostics, or empty for terminal errors.
 */
export function getBrandTargetErrorDiagnostic(error) {
  if (!error.retryable) {
    return '';
  }
  const { cause } = error;
  const isObject = cause !== null && (typeof cause === 'object' || typeof cause === 'function');
  const category = isObject
    ? Reflect.get(cause, 'brandLookupCategory') : undefined;
  const name = isObject
    ? Reflect.get(cause, 'name') : undefined;
  return ` errorCategory=${BRAND_LOOKUP_ERROR_CATEGORIES.has(category) ? category : 'unknown'} causeName=${BRAND_LOOKUP_CAUSE_NAMES.has(name) ? name : 'unknown'}`;
}
