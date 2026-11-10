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
  STATE_ACCESS_MAPPINGS_ORG_ID,
  STATE_ACCESS_MAPPINGS_IMS_ORG_ID,
  STATE_ACCESS_MAPPINGS_BRAND_ID,
  STATE_ACCESS_MAPPINGS_WORKSPACE_ID,
  STATE_ACCESS_MAPPINGS_NO_WORKSPACE_BRAND_ID,
  ORG_1_ID,
  MANAGED_BRAND_ID,
  STATE_ACCESS_MAPPINGS_MANAGED_WORKSPACE_ID,
} from '../../shared/seed-ids.js';

export const stateAccessMappingOrganizations = [
  {
    id: STATE_ACCESS_MAPPINGS_ORG_ID,
    name: 'State Access Mapping IT Customer',
    ims_org_id: STATE_ACCESS_MAPPINGS_IMS_ORG_ID,
    semrush_workspace_id: 'b5555555-5555-4555-8555-555555555555',
  },
];

// Suite-local sites keep active brands valid without changing global site counts
// or reusing a primary site already owned by a baseline brand.
export const stateAccessMappingSites = [
  {
    id: 'b5555551-5555-4555-8555-555555555555',
    organization_id: STATE_ACCESS_MAPPINGS_ORG_ID,
    base_url: 'https://state-access-customer.example.com',
    delivery_type: 'other',
    is_live: true,
  },
  {
    id: 'b5555552-5555-4555-8555-555555555555',
    organization_id: ORG_1_ID,
    base_url: 'https://state-access-no-workspace.example.com',
    delivery_type: 'other',
    is_live: true,
  },
  {
    id: 'b5555553-5555-4555-8555-555555555555',
    organization_id: ORG_1_ID,
    base_url: 'https://state-access-managed.example.com',
    delivery_type: 'other',
    is_live: true,
  },
];

export const stateAccessMappingBrands = [
  {
    id: STATE_ACCESS_MAPPINGS_BRAND_ID,
    organization_id: STATE_ACCESS_MAPPINGS_ORG_ID,
    name: 'State Access Mapping IT Brand',
    site_id: stateAccessMappingSites[0].id,
    semrush_sub_workspace_id: STATE_ACCESS_MAPPINGS_WORKSPACE_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  },
  {
    id: STATE_ACCESS_MAPPINGS_NO_WORKSPACE_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'State Access Mapping IT Brand without Semrush workspace',
    site_id: stateAccessMappingSites[1].id,
    semrush_sub_workspace_id: null,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  },
  {
    id: MANAGED_BRAND_ID,
    organization_id: ORG_1_ID,
    name: 'State Access Mapping Managed Brand',
    site_id: stateAccessMappingSites[2].id,
    semrush_sub_workspace_id: STATE_ACCESS_MAPPINGS_MANAGED_WORKSPACE_ID,
    status: 'active',
    origin: 'human',
    regions: ['us'],
    updated_by: 'seed',
  },
];
