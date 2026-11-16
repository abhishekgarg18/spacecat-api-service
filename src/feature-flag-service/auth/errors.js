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

export class AuthorizationError extends Error {
  constructor(code, status) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function reject(code = 'FORBIDDEN', status = 403) {
  throw new AuthorizationError(code, status);
}

// Do not turn an outage into nonmembership, a missing resource, or a flag value.
// In particular, do not log downstream errors that might contain tokens/context.
export async function authorizationLookup(fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof AuthorizationError) {
      throw error;
    }
    return reject('AUTHORIZATION_UNAVAILABLE', 503);
  }
}

// PostgreSQL text cannot carry actual U+0000. Do not trim or decode again:
// ordinary controls/Unicode and the literal six characters \u0000 stay intact.
export const text = (value) => typeof value === 'string' && value.length > 0
  && !value.includes('\u0000');
