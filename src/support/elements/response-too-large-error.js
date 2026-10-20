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
 * A 502 {@link ElementsTransportError} for an upstream body over the caller's
 * `maxResponseBytes` limit. It is a subclass, so existing handlers treat it as any other
 * transport failure, and callers that use the limit as a size probe can tell it apart
 * without matching the message text (LLMO-8522).
 */
export class ElementsResponseTooLargeError extends ElementsTransportError {
  /**
   * @param {number} limit - the configured byte limit that was exceeded.
   * @param {string} message
   * @param {object} [requestInfo] - see {@link ElementsTransportError}.
   */
  constructor(limit, message, requestInfo = {}) {
    super(502, message, undefined, requestInfo);
    this.name = 'ElementsResponseTooLargeError';
    this.limit = limit;
  }
}
