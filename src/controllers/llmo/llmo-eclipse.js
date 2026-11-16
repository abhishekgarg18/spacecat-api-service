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
  badRequest, forbidden, internalServerError, createResponse,
} from '@adobe-aem-sites/spacecat-shared-http-utils';
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { cleanupHeaderValue } from '@adobe/helix-shared-utils';
import {
  withBrandPresenceAuth,
  shouldApplyFilter,
  parseFilterDimensionsParams,
  defaultDateRange,
  parsePaginationParams,
  validateSiteBelongsToOrg,
  validateModel,
} from './llmo-brand-presence.js';
import { llmoSourceErrorResponse } from './llmo-source.js';
import { cachedOk } from '../../support/cached-response.js';
import { readHlxOwnedUrls } from '../../support/hlx-url-citations.js';
import { ErrorWithStatusCode } from '../../support/utils.js';

export function createEclipseUrlInspectorOwnedUrlsHandler(getOrgAndValidateAccess) {
  return (context) => withBrandPresenceAuth(
    context,
    getOrgAndValidateAccess,
    'eclipse-url-inspector-owned-urls',
    async (ctx, client) => {
      if (!isValidUUID(ctx.params.brandId)) {
        return badRequest('HLX citations require a concrete brand UUID');
      }
      const params = parseFilterDimensionsParams(ctx);
      if (!isValidUUID(params.siteId)) {
        return badRequest('A valid siteId is required for HLX citations');
      }
      if (!await validateSiteBelongsToOrg(client, ctx.params.spaceCatId, params.siteId)) {
        return forbidden('Site does not belong to the organization');
      }
      let model = null;
      if (shouldApplyFilter(params.model)) {
        const validated = validateModel(params.model);
        if (!validated.valid) {
          return badRequest(validated.error);
        }
        model = validated.model;
      }
      const defaults = defaultDateRange();
      const pagination = parsePaginationParams(ctx, { defaultPageSize: 50 });
      try {
        return cachedOk(await readHlxOwnedUrls(ctx, client, {
          ...params,
          model,
          startDate: params.startDate || defaults.startDate,
          endDate: params.endDate || defaults.endDate,
        }, pagination));
      } catch (error) {
        ctx.log.error('Eclipse URL Inspector HLX citations failed', error);
        if (error instanceof ErrorWithStatusCode) {
          const message = cleanupHeaderValue(error.message);
          return createResponse({ message }, error.status, { 'x-error': message });
        }
        return llmoSourceErrorResponse(error)
          || internalServerError('Internal error processing HLX citations');
      }
    },
  );
}
