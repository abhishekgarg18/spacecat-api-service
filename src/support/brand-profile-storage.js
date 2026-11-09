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
import { hasText, isNonEmptyObject } from '@adobe-aem-sites/spacecat-shared-utils';
import { resolveBrandExecutionTarget } from './brand-execution-target.js';
import { createBrandTargetError } from './brand-target-error.js';
import { readPrimarySiteExecutionBinding } from './brands-storage.js';

export async function readBrandProfile(context, site, brandId) {
  const target = await resolveBrandExecutionTarget(context, site, {
    brandId, allowUnboundSite: true,
  });
  if (!target.brandId) {
    return site.getConfig()?.getBrandProfile?.() ?? null;
  }
  const normalizedBrandId = target.brandId.toLowerCase();
  const { s3 } = context;
  if (!s3?.s3Client || !hasText(s3.s3Bucket)) {
    throw createBrandTargetError('Brand profile storage is unavailable.', 503, 'brand_profile_storage_unavailable');
  }
  // Match the resolved ID sent by brand-profile-trigger; S3 keys are case-sensitive.
  const Key = `brand_profiles/org_${target.organizationId}/brand_${target.brandId}/profile.json`;
  let response;
  let missing = false;
  try {
    response = await s3.s3Client.send(new s3.GetObjectCommand({ Bucket: s3.s3Bucket, Key }));
  } catch (error) {
    if (error.name !== 'NoSuchKey') {
      throw createBrandTargetError('Brand profile storage is unavailable.', 503, 'brand_profile_storage_unavailable', { cause: error });
    }
    missing = true;
  }
  if (!response && !missing) {
    throw createBrandTargetError('Brand profile storage returned no response.', 503, 'brand_profile_storage_unavailable');
  }
  if (response) {
    let body;
    try {
      body = await response.Body.transformToString();
    } catch (error) {
      throw createBrandTargetError('Brand profile storage is unavailable.', 503, 'brand_profile_storage_unavailable', { cause: error });
    }
    let record;
    try {
      record = JSON.parse(body);
    } catch (error) {
      throw createBrandTargetError('Stored brand profile JSON is invalid.', 409, 'brand_profile_identity_mismatch', { cause: error });
    }
    // Org/site provenance stays exact; brand UUID matching follows the resolver's casing rule.
    if (!isNonEmptyObject(record) || record.schemaVersion !== 1 || !hasText(record.executionId)
      || !isNonEmptyObject(record.profile)
      || !hasText(record.brandId) || record.brandId.toLowerCase() !== normalizedBrandId
      || ['organizationId', 'siteId'].some((key) => record[key] !== target[key])) {
      throw createBrandTargetError('Stored brand profile identity is invalid.', 409, 'brand_profile_identity_mismatch');
    }
    return record.profile;
  }
  const pg = context.dataAccess.services.postgrestClient;
  let binding;
  try {
    binding = await readPrimarySiteExecutionBinding(target.organizationId, target.siteId, pg);
  } catch (error) {
    throw createBrandTargetError('Brand target validation is unavailable.', 503, 'brand_target_lookup_unavailable', { cause: error });
  }
  if (binding.count !== 1 || binding.brand?.status !== 'active'
    || binding.brand.id?.toLowerCase() !== normalizedBrandId) {
    return null;
  }
  return site.getConfig()?.getBrandProfile?.() ?? null;
}
