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
// @ts-check
/** Fixed diagnostic codes only: never retain transport messages, payloads or credentials. */
export class StorageError extends Error {
  /** @param {string} code @param {boolean} [retryable] */
  constructor(code = 'STORAGE_UNAVAILABLE', retryable = false) {
    super(code);
    this.name = 'StorageError';
    this.code = code;
    this.retryable = retryable;
  }
}
/** A failed adapter response is NOT proof that a mutation rolled back.
 * Only a valid acknowledged success/no-op confirms commit; lost/invalid responses
 * remain unknown. The saved Boolean choice is retained solely for authorized
 * downstream recovery, never logged as an error payload.
 */
/** @param {string} code @param {'committed'|'unknown'} outcome
 * @param {import('./contracts.js').Slot} [savedChoice]
 * @param {boolean} [savedChoiceChanged] Private known-ACK change result, not a retry hint.
 */
export function mutationOutcomeError(code, outcome, savedChoice, savedChoiceChanged) {
  return Object.assign(new StorageError(code), {
    outcome,
    ...(savedChoice ? { savedChoice } : {}),
    ...(outcome === 'committed' && savedChoice && typeof savedChoiceChanged === 'boolean'
      ? { savedChoiceChanged } : {}),
  });
}
/** @param {unknown} error @returns {StorageError} */
export function storageError(error) {
  if (error instanceof StorageError) {
    return error;
  }
  if (error && typeof error === 'object' && 'code' in error) {
    if (error.code === '40001' || error.code === '40P01') {
      return new StorageError('STORAGE_UNAVAILABLE', true);
    }
    if (error.code === '57014') {
      return new StorageError('DEADLINE_EXCEEDED');
    }
    if (error.code === '55P03') {
      return new StorageError('STORAGE_UNAVAILABLE', true);
    }
    if (error.code === '22023' && 'message' in error && typeof error.message === 'string'
            && ['INVALID_REQUEST', 'INVALID_CONTEXT', 'DUPLICATE_FLAG_NAME', 'PAYLOAD_TOO_LARGE',
              'WORK_BUDGET_EXCEEDED', 'VALUE_TYPE_MISMATCH', 'INVALID_CONFIGURATION',
              'GROUP_NOT_FOUND', 'INVALID_CAPABILITY'].includes(error.message)) {
      return new StorageError(error.message);
    }
  }
  return new StorageError();
}
