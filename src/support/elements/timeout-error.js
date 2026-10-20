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

// A separate module only because the repo's lint rule allows one class per file
// (max-classes-per-file); it belongs to the ElementsTransportError family in errors.js.
import { ElementsTransportError } from './errors.js';

/**
 * A 504 {@link ElementsTransportError} raised when SpaceCat aborts an upstream call at
 * its own `timeoutMs` budget. It is a subclass, so existing handlers treat it as any other
 * transport failure. Callers that fall back on their own timeout can tell it apart from a
 * real 504 returned by Semrush, which stays a plain ElementsTransportError (LLMO-8522).
 */
export class ElementsTimeoutError extends ElementsTransportError {
  /**
   * @param {number} timeoutMs - the budget that was exceeded.
   * @param {string} message
   * @param {object} [requestInfo] - see {@link ElementsTransportError}.
   */
  constructor(timeoutMs, message, requestInfo = {}) {
    super(504, message, undefined, requestInfo);
    this.name = 'ElementsTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}
