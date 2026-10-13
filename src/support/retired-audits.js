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
 * SpaceCat V1 audits replaced by Mystique V2 scheduled scans. These must not be
 * auto-enabled on onboarding or triggered manually (Slack `run audit`, `GET /trigger`).
 */
export const RETIRED_AUDITS = Object.freeze([
  'broken-backlinks',
  'broken-backlinks-auto-suggest',
]);

export const isRetiredAudit = (auditType) => RETIRED_AUDITS.includes(auditType);
