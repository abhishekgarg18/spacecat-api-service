/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import dataAccessV3, { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';

/**
 * Creates a recovery-only primary reader using the supported internal ALB topology.
 * The canonical host routes every method to the writer; the balanced host offloads GETs.
 * Direct loopback PostgREST instances are used by the local and integration harnesses.
 * Routing authority: spacecat-infrastructure/modules/mysticat_data_service/reader.tf.
 * The full access factory is constructed only for the bounded conflict path,
 * not hot-path middleware.
 * @param {object} context
 * @param {object} [log]
 */
export function createWriterPostgrestClient(context, log = console) {
  const { env = {} } = context;
  if (!env.POSTGREST_URL) {
    throw new Error('POSTGREST_URL is not configured for competitor recovery');
  }
  const url = new URL(env.POSTGREST_URL);
  const internal = ['data-svc.internal', 'data-svc-balanced.internal'].includes(url.hostname);
  if (url.protocol !== 'http:' || (internal && url.port)) {
    throw new Error('Writer-consistent PostgREST routing is unsupported for competitor recovery');
  }
  if (url.hostname === 'data-svc-balanced.internal') {
    url.hostname = 'data-svc.internal';
  } else if (!['data-svc.internal', 'localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('Writer-consistent PostgREST routing is unsupported for competitor recovery');
  }
  return createDataAccess({
    postgrestUrl: url.toString().replace(/\/$/, ''),
    postgrestSchema: env.POSTGREST_SCHEMA,
    postgrestApiKey: env.POSTGREST_API_KEY,
  }, log).services.postgrestClient;
}

export default function dataAccess(fn) {
  return async (request, context) => {
    const { env = {} } = context;
    if (!env.POSTGREST_URL) {
      throw new Error('POSTGREST_URL is not configured');
    }
    return dataAccessV3(fn)(request, context);
  };
}
