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
// Federated (enterprise SSO) users carry a domain auth source, e.g.
// `E8213D675A3974260A495D83@worldbankgroup.org`. That form is accepted only when the
// ident is exactly a 24-char uppercase hex IMS GUID and the domain is lowercase LDH
// labels with an alphabetic TLD, so ordinary email addresses stay rejected and no
// form-body metacharacters (`&`, `=`, `%`, `+`) can reach the IMS client. A domain
// starting with a 16+ hex label is excluded so a malformed hex-org suffix such as
// `...495fcd.ee` cannot slip through as a "domain".
export const IMS_ID_RE = /^(?:[A-Za-z0-9]+@(?:AdobeID|AdobeOrg|Email|AdobeServices|[0-9a-fA-F]{16,40}(?:\.[a-z])?)|[0-9A-F]{24}@(?![0-9a-f]{16,}\.)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63})$/;

// Known internal/demo IMS orgs used to classify OAE opt-in requests.
// Keep workflow policy in callers; membership is not an authorization grant.
const INTERNAL_IMS_ORGS = new Set([
  '908936ED5D35CC220A495CD4@AdobeOrg', // Sites Internal
  '42A126776407096B0A495E50@AdobeOrg', // AEM Reference Demo Shared
  '907136ED5D35CBF50A495CD4@AdobeOrg', // Foundation Internal
  '05791F3F677F1AE80A495CB0@AdobeOrg', // AEM Sites Trial
  '021654A663AF3D5A0A495FD4@AdobeOrg', // adobe-tucker-elliott
  '632645F86160D2940A495E6D@AdobeOrg', // Assets Essentials Beta Org 1
  'EE9332B3547CC74E0A4C98A1@AdobeOrg', // Adobe Inc.
  '812B47145DC5A2450A495C14@AdobeOrg', // Adobe Experience Cloud Skyline
  '3B962FB55F5F922E0A495C88@AdobeOrg', // Odin
  '38931D6666E3ECDA0A495E80@AdobeOrg', // AEM Showcase
  '7B4A0E7A5D6E2CA10A495EE1@AdobeOrg', // Cloud Manager Development Team
  '920B81666AA009DC0A495E1C@AdobeOrg', // AEM Agentic Internal
  '475E2C48636D18D80A495E04@AdobeOrg', // AEM Trials Internal
  'BB7E22B968FF91110A495F8C@AdobeOrg', // Commerce Internal PreProd v2
  'EF691E8E6320DCB30A495CC0@AdobeOrg', // Adobe Production Test - Adobe Prod TAMs
  '1D6D216A680B59D70A495E79@AdobeOrg', // AEM EMEA Showcase
  'AD64216A6810A3830A495C89@AdobeOrg', // AEM JAPAC Showcase
  'EE071D6965BBA62B0A495CAB@AdobeOrg', // Adobe Demo Hub
  '8EBB33FE5E43BA110A495EF8@AdobeOrg', // Adobe Demo System
  '0E061E2D61F93F260A495FD6@AdobeOrg', // Adobe Demo System Shared
  '77C920686809469C0A495FE5@AdobeOrg', // Adobe Commerce Optimizer Internal
  '20BC21DB696622C60A495EE0@AdobeOrg', // Adobe Showcase
  'B38037C6616D082D0A495C36@AdobeOrg', // Assets Essentials Beta 2
  '708E423B67F3C2050A495C27@AdobeOrg', // AEM XSC Showcase
  '5A4521B65E37CAFC0A495FA6@AdobeOrg', // AEM Forms Internal01
  '86BD1D525E2224130A495CBB@AdobeOrg', // ScreensInternal
]);

/**
 * Checks exact membership in the known internal/demo IMS org list.
 * A false result means unlisted, not verified as a customer organization.
 *
 * @param {unknown} imsOrgId - IMS org ID, not a SpaceCat organization UUID.
 * @returns {boolean} Whether the IMS org ID is known internal/demo.
 */
export function isKnownInternalImsOrg(imsOrgId) {
  return INTERNAL_IMS_ORGS.has(imsOrgId);
}
