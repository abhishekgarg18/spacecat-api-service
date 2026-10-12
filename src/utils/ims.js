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

// Only pass IMS-format IDs to the admin profile API. Rejects legacy or malformed
// values that could have been stored before the server-side derivation fix, closing
// the residual PII exfiltration path for pre-fix data.
// The auth source (after `@`) is a named source (AdobeID/AdobeOrg/Email/AdobeServices)
// or a hex org id that may carry a single-letter account-type suffix, e.g.
// `...495fcd.e` for reference/trial orgs — plain emails and system markers stay rejected.
// The hex run is bounded (16-40) to keep this security guard tight: it is the sole
// gate preventing arbitrary stored values from reaching getImsAdminProfile.
export const IMS_ID_RE = /^[A-Za-z0-9]+@(AdobeID|AdobeOrg|Email|AdobeServices|[0-9a-fA-F]{16,40}(?:\.[a-z])?)$/;
