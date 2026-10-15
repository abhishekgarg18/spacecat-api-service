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

import { hasText } from '@adobe-aem-sites/spacecat-shared-utils';

/**
 * Org id -> Semrush SEO workspace id, for orgs that are NOT migrated to the Serenity plane.
 *
 * TEMPORARY, and a code constant on purpose (owner decision: the ABV MCP team owns it; it is not
 * configuration). This is the single place the org-to-workspace hardcode lives (grep for
 * `SEO_WORKSPACE_OVERRIDES`). It exists because the demo org is a classic-plane org: setting
 * `semrushWorkspaceId` / `semrushSubWorkspaceId` on it would flip that org's ABV UI onto the
 * Serenity plane. REMOVE THE ENTRY when the org is migrated to Serenity (a one-line change plus
 * a deploy): the stored ids, resolved below, take over from then on. Removal trigger: the
 * org's migration to the Serenity plane.
 *
 * Self-retiring: an entry applies only while its org has NO `semrushWorkspaceId` of its own. The
 * moment the org has one (the migration happened) the override is ignored, the org's own
 * workspace is used and a warning, at most once per process, says the entry is to be removed.
 *
 * Only the SEO read surface (`src/controllers/seo.js`) reads this map. It deliberately does not
 * go through `resolveBrandWorkspace` / `isSerenityActiveForBrand`, which gate on the brand's
 * plane.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const SEO_WORKSPACE_OVERRIDES = Object.freeze({
  'ab77da71-d537-488f-a884-f95ccaf00ca3': '50a9f60b-0922-4531-9dc7-f80205d34766',
});

/** Overrides already reported as redundant, so the warning is logged once per process. */
const reportedRedundantOverrides = new Set();

const sameId = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/**
 * Where the resolved workspace comes from, which decides how many of its projects a brand may
 * read: a `brand` workspace belongs to the brand (every project is the brand's own); an
 * `override` or `org` workspace is shared by several brands, so only the projects of the
 * brand's own domains are selectable (see `project-scope.js`).
 * @typedef {'brand'|'override'|'org'} SeoWorkspaceSource
 */

/**
 * Resolves the Semrush workspace the SEO surface reads for an org and brand, in this order:
 *  1. the brand's own sub-workspace (`semrushSubWorkspaceId`) - source `brand` - unless it is the
 *     org's own workspace, which is a misconfiguration (the Serenity surfaces answer 409
 *     `workspaceMisconfigured` for it): that workspace is shared with every brand of the org, so
 *     it is never treated as the brand's own and resolution falls through;
 *  2. the {@link SEO_WORKSPACE_OVERRIDES} entry of the org, only while the org has no workspace
 *     of its own - source `override`;
 *  3. the org's workspace (`semrushWorkspaceId`) - source `org`.
 *
 * SEO availability is "this org has an SEO workspace": it does not depend on the brand's plane.
 *
 * @param {string} organizationId - SpaceCat organization UUID.
 * @param {{ semrushSubWorkspaceId?: string|null }|null} brand - Brand in V2 config shape.
 * @param {{ getSemrushWorkspaceId?: () => string|null|undefined }|null} organization
 * @param {object} [options]
 * @param {{ warn?: Function }} [options.log] - receives the redundant-override warning.
 * @returns {{ workspaceId: string, source: SeoWorkspaceSource }|null} the workspace and where
 *   it came from, or null when none resolves (-> `seoNotAvailable`).
 */
export function resolveSeoWorkspace(organizationId, brand, organization, { log } = {}) {
  const orgWorkspace = organization?.getSemrushWorkspaceId?.();
  const orgHasWorkspace = hasText(orgWorkspace);

  const subWorkspace = brand?.semrushSubWorkspaceId;
  if (hasText(subWorkspace) && !(orgHasWorkspace && sameId(subWorkspace, orgWorkspace))) {
    return { workspaceId: subWorkspace, source: 'brand' };
  }

  const orgKey = String(organizationId ?? '').toLowerCase();
  const override = SEO_WORKSPACE_OVERRIDES[orgKey];
  if (hasText(override)) {
    if (!orgHasWorkspace) {
      return { workspaceId: override, source: 'override' };
    }
    if (!reportedRedundantOverrides.has(orgKey)) {
      reportedRedundantOverrides.add(orgKey);
      log?.warn?.(`SEO_WORKSPACE_OVERRIDES entry ignored, remove it ${JSON.stringify({
        event: 'seo-workspace-override-redundant',
        organizationId: orgKey,
        reason: 'the organization has its own semrushWorkspaceId',
      })}`);
    }
  }
  return orgHasWorkspace ? { workspaceId: orgWorkspace, source: 'org' } : null;
}
