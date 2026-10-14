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

import { ElementsTransportError } from '../elements/errors.js';

/**
 * The data source never answered: a rejected `fetch` (connection refused or reset, DNS, TLS) or
 * a response body that failed mid-stream. There is no HTTP status, so it maps to 502
 * `upstreamError` with no upstream status; being an {@link ElementsTransportError} it is logged
 * as an upstream failure, with the underlying reason kept in `cause` for the server-side log.
 */
export class SeoNetworkError extends ElementsTransportError {
  /**
   * @param {unknown} cause - what `fetch` (or the body read) rejected with.
   * @param {object} [requestInfo] - same descriptor as {@link ElementsTransportError}.
   */
  constructor(cause, requestInfo = {}) {
    const reason = cause?.cause?.code ?? cause?.code ?? cause?.message ?? 'unknown';
    super(undefined, `Data source request failed: ${reason}`, undefined, requestInfo);
    this.name = 'SeoNetworkError';
    this.cause = cause;
  }
}
