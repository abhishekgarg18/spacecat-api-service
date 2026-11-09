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

// @ts-check

const ADMISSION_ERRORS = new Map([
  ['brand_binding_changed', ['brand_stale_write', 409, 'The brand changed; reload before retrying.']],
  ['brand_stale_write', ['brand_stale_write', 409, 'The brand changed; reload before retrying.']],
  ['brand_name_conflict', ['brand_name_conflict', 409, 'A brand with this name already exists in this organization.']],
  ['brand_not_found', ['brand_not_found', 404, 'Brand not found.']],
  ['brand_site_org_mismatch', ['brand_site_org_mismatch', 409, 'The primary site does not belong to this organization.']],
  ['primary_site_organization_mismatch', ['brand_site_org_mismatch', 409, 'The primary site does not belong to this organization.']],
  ['primary_site_not_found', ['brand_site_org_mismatch', 409, 'The primary site does not belong to this organization.']],
  ['shared_sites_not_enabled', ['shared_sites_not_enabled', 409, 'Shared primary sites are not enabled for this organization.']],
  ['shared_site_not_eligible', ['shared_site_not_eligible', 409, 'The brands are not eligible to share this primary site.']],
  ['shared_site_qualification_unavailable', ['shared_site_qualification_unavailable', 503, 'Shared primary-site qualification is unavailable.']],
]);
const PUBLIC_ADMISSION_CODES = new Set([
  ...[...ADMISSION_ERRORS.values()].map(([code]) => code),
  'shared_site_admission_unavailable',
]);

/** @param {unknown} error */
export function isPrimarySiteAdmissionError(error) {
  return error instanceof Error
    && 'code' in error && typeof error.code === 'string'
    && 'status' in error && typeof error.status === 'number'
    && PUBLIC_ADMISSION_CODES.has(error.code)
    && [404, 409, 503].includes(error.status);
}

/**
 * @typedef {object} BindingParameters
 * @property {string} organizationId
 * @property {string} brandId
 * @property {string|null} siteId
 * @property {string} status
 * @property {string|null} [expectedUpdatedAt]
 * @property {string|null} [qualificationRevision]
 * @property {string|null} [environment]
 * @property {Record<string, unknown>} [metadata]
 * @property {string} [updatedBy]
 * @property {string} [operation]
 * @property {string} [select]
 * @property {boolean} [provisioning]
 * @property {import('@supabase/postgrest-js').PostgrestClient} postgrestClient
 * @property {{warn: Function, error: Function}} log
 */

/** @param {BindingParameters} params */
function rpcParameters(params) {
  return {
    p_organization_id: params.organizationId,
    p_brand_id: params.brandId,
    p_site_id: params.siteId,
    p_status: params.status,
    p_expected_updated_at: params.expectedUpdatedAt ?? null,
    p_qualification_revision: params.qualificationRevision ?? null,
    p_environment: params.environment ?? null,
    p_metadata: params.metadata ?? {},
  };
}

/**
 * @param {Pick<BindingParameters,
 * 'organizationId'|'brandId'|'siteId'|'log'> & {diagnostic?: string}} params
 * @param {unknown} cause
 * @returns {Error}
 */
export function primarySiteAdmissionError(params, cause) {
  let message = '';
  let causeCode = '';
  if (typeof cause === 'object' && cause !== null && 'message' in cause) {
    message = String(cause.message);
  }
  if (typeof cause === 'object' && cause !== null
    && 'code' in cause && typeof cause.code === 'string') {
    causeCode = cause.code;
  }
  const missingCapability = ['PGRST202', '42883', 'RPC_CLIENT_UNAVAILABLE'].includes(causeCode);
  const known = missingCapability ? undefined : ADMISSION_ERRORS.get(message);
  const [code, status, publicMessage] = known ?? [
    'shared_site_admission_unavailable', 503,
    missingCapability ? 'Primary-site admission capability is unavailable.'
      : 'Primary-site admission is temporarily unavailable.',
  ];
  const details = {
    organizationId: params.organizationId,
    brandId: params.brandId,
    siteId: params.siteId,
    code,
    causeCode: causeCode.slice(0, 64),
  };
  if (status === 503 && code !== 'shared_site_qualification_unavailable') {
    params.log.error(`[llmo-8301] ${params.diagnostic ?? 'primary-site admission unavailable'}`, details);
  } else {
    params.log.warn(
      `[llmo-8301] primary-site ${code === 'shared_site_qualification_unavailable' ? 'qualification unavailable' : 'admission rejected'}`,
      details,
    );
  }
  return Object.assign(new Error(String(publicMessage)), {
    code, status, retryable: status === 503 && !missingCapability && causeCode !== '22023',
  });
}

/** @param {BindingParameters} params */
export async function admitPrimarySiteBinding(params) {
  if (typeof params.postgrestClient?.rpc !== 'function') {
    throw primarySiteAdmissionError(params, Object.assign(
      new Error('Transactional admission client is unavailable'),
      { code: 'RPC_CLIENT_UNAVAILABLE' },
    ));
  }
  let result;
  try {
    result = await params.postgrestClient.rpc('wrpc_admit_brand_primary_binding', {
      ...rpcParameters(params),
      p_provisioning: params.provisioning === true,
    });
  } catch (error) {
    throw primarySiteAdmissionError(params, error);
  }
  if (result.error) {
    throw primarySiteAdmissionError(params, result.error);
  }
  const version = result.data?.expected_updated_at;
  const revision = result.data?.qualification_revision;
  const validVersion = version === null
    || (typeof version === 'string' && !Number.isNaN(Date.parse(version)));
  const validRevision = revision === null
    || (typeof revision === 'string' && revision.trim().length > 0);
  if (result.data?.admitted !== true || !validVersion || !validRevision) {
    throw primarySiteAdmissionError(params, new Error('Incomplete primary-site admission result'));
  }
  return result.data;
}

/** @param {BindingParameters} params */
export async function writePrimarySiteBinding(params) {
  if (typeof params.postgrestClient?.rpc !== 'function') {
    throw primarySiteAdmissionError(params, Object.assign(
      new Error('Transactional binding client is unavailable'),
      { code: 'RPC_CLIENT_UNAVAILABLE' },
    ));
  }
  let result;
  try {
    result = await params.postgrestClient.rpc('wrpc_write_brand_primary_binding', {
      ...rpcParameters(params),
      p_updated_by: params.updatedBy ?? 'system',
      p_operation: params.operation,
    }).select(params.select ?? '*').maybeSingle();
  } catch (error) {
    throw primarySiteAdmissionError(params, error);
  }
  if (result.error && !['23505', '23514'].includes(result.error.code)) {
    throw primarySiteAdmissionError(params, result.error);
  }
  return { data: result.data, error: result.error };
}
