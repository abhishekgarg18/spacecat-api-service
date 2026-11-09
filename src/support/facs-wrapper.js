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

import { badRequest, createResponse, facsWrapper } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { SiteBrandDataError } from './site-brand-data.js';

/**
 * The shared boolean resolver seam turns every exception into 403. Preserve
 * selected-brand validation/transient errors without ever admitting the handler.
 */
export default function apiFacsWrapper(fn, options) {
  const errors = new WeakMap();
  const resolvers = Object.fromEntries(Object.entries(options.secondaryResolvers)
    .map(([key, resolver]) => [key, async (context, args) => {
      try {
        return await resolver(context, args);
      } catch (error) {
        if (!(error instanceof SiteBrandDataError)) {
          throw error;
        }
        errors.set(context, error.status === 400
          ? badRequest(error.message)
          : createResponse({ message: error.message }, error.status));
        return false;
      }
    }]));
  const protectedHandler = facsWrapper(fn, {
    ...options, secondaryResolvers: resolvers,
  });
  return async (request, context) => {
    try {
      const response = await protectedHandler(request, context);
      const errorResponse = errors.get(context);
      if (errorResponse) {
        context.log?.info?.({
          tag: 'facs', reason: 'typed-secondary-error', status: errorResponse.status,
        }, 'FACS API adapter substituted typed secondary error response');
      }
      return errorResponse ?? response;
    } finally {
      errors.delete(context);
    }
  };
}
