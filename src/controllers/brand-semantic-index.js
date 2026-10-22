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
 * Brand semantic index: `POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search` matches
 * free-text queries against the brand's indexed Brand Presence topics and Brand Claims clusters
 * (written by the audit-worker `brand-semantic-index` audit). Gated by FACS (`llmo/can_view` on
 * the brand) and `brand:read` for S2S consumers, with the org-access check below as the
 * floor beneath the FACS wrapper. The search itself lives in `support/brand-semantic-search.js`.
 */

import { badRequest, createResponse, notFound } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { isNonEmptyObject, isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';

import { getBrandIdentity } from '../support/brands-storage.js';
import { searchBrandSemanticIndexResponse } from '../support/brand-semantic-search.js';
import { lookupEmbeddingClientFactory, resolveDefaultMinScore } from '../support/lookup-by-topic.js';
import { authorizeOrgAccess } from '../support/org-access.js';
import { requirePostgrest } from '../support/postgrest-availability.js';

const LOG_PREFIX = '[brand-semantic-search]';

/**
 * @param {object} context - Request context (injected).
 * @param {{info: Function, warn: Function, error: Function}} log
 */
function BrandSemanticIndexController(context, log) {
  if (!isNonEmptyObject(context)) {
    throw new Error('Context required');
  }

  /**
   * Semantic search of the brand's index. Body: `{ queries, targets, k?, minScore? }`; see the
   * OpenAPI contract. 404 when the brand is not in the organization or is not active: the rows of
   * an inactive brand are kept but never served.
   */
  const search = async (reqContext) => {
    const { spaceCatId, brandId } = reqContext.params || {};
    if (!isValidUUID(spaceCatId)) {
      return badRequest('Organization ID must be a valid UUID');
    }
    if (!isValidUUID(brandId)) {
      return badRequest('Brand ID must be a valid UUID');
    }
    const access = await authorizeOrgAccess(reqContext, { routeLabel: 'brand-semantic-index-search' });
    if (access.error) {
      return access.error;
    }
    const unavailable = requirePostgrest(reqContext, {
      errorMessage: 'Brand semantic search requires Postgres (DATA_SERVICE_PROVIDER=postgres)',
    });
    if (unavailable) {
      return unavailable;
    }

    const { postgrestClient } = reqContext.dataAccess.services;
    let brand;
    try {
      brand = await getBrandIdentity(spaceCatId, brandId, postgrestClient);
    } catch (e) {
      log.error(`${LOG_PREFIX} brand lookup failed for brand ${brandId}: ${e.message}`, e);
      return createResponse({ message: 'Error searching the brand semantic index' }, 500);
    }
    if (brand?.status !== 'active') {
      return notFound('Brand not found for this organization');
    }

    const getEmbeddingClient = lookupEmbeddingClientFactory(reqContext);
    return searchBrandSemanticIndexResponse(postgrestClient, getEmbeddingClient, {
      brandId,
      body: reqContext.data ?? {},
      defaultMinScore: resolveDefaultMinScore(reqContext.env, log, LOG_PREFIX),
      log,
    });
  };

  return { search };
}

export default BrandSemanticIndexController;
