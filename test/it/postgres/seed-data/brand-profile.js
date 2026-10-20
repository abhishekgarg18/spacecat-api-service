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
import {
  BRAND_1_ID, FACS_OTHER_BRAND_ID, FACS_LLMO_VIEWER_SUBJECT,
  FACS_LLMO_OTHER_BRAND_SUBJECT, FACS_PROFILE_OWNER_SUBJECT,
  ORG_1_ID, ORG_1_IMS_ORG_ID, SITE_1_ID, UNBOUND_PROFILE_SITE_ID,
} from '../../shared/seed-ids.js';
import { facsListReadsBrands } from './facs-list-reads.js';

export const profileBrands = facsListReadsBrands;
export const profileSites = [{
  id: UNBOUND_PROFILE_SITE_ID,
  organization_id: ORG_1_ID,
  base_url: 'https://aso-profile.example.com',
  name: 'Unbound ASO Profile Test',
  delivery_type: 'aem_edge',
  config: { brandProfile: { main_profile: { tone_attributes: { primary: ['old-tone'] } } } },
}];
// B's links do not make it primary at A's site or the unbound ASO site.
export const profileBrandSites = [SITE_1_ID, UNBOUND_PROFILE_SITE_ID].map((siteId) => ({
  organization_id: ORG_1_ID,
  brand_id: FACS_OTHER_BRAND_ID,
  site_id: siteId,
  paths: ['/'],
  updated_by: 'seed',
}));
export const profileMappings = [
  [FACS_PROFILE_OWNER_SUBJECT, BRAND_1_ID, ['llmo/can_view', 'llmo/can_onboard']],
  [FACS_LLMO_VIEWER_SUBJECT, BRAND_1_ID, ['llmo/can_view']],
  [FACS_LLMO_OTHER_BRAND_SUBJECT, FACS_OTHER_BRAND_ID, ['llmo/can_view', 'llmo/can_onboard']],
].map(([subjectId, brandId, capabilities]) => ({
  subject_type: 'user',
  subject_id: subjectId,
  resource_type: 'brand',
  resource_id: brandId,
  ims_org_id: ORG_1_IMS_ORG_ID,
  product: 'LLMO',
  granted_capabilities: capabilities,
  created_by: 'seed',
})).concat([
  [FACS_PROFILE_OWNER_SUBJECT, ['aso/can_view', 'aso/can_edit']],
  [FACS_LLMO_VIEWER_SUBJECT, ['aso/can_view']],
].map(([subjectId, capabilities]) => ({
  subject_type: 'user',
  subject_id: subjectId,
  resource_type: 'site',
  resource_id: UNBOUND_PROFILE_SITE_ID,
  ims_org_id: ORG_1_IMS_ORG_ID,
  product: 'ASO',
  granted_capabilities: capabilities,
  created_by: 'seed',
})));
