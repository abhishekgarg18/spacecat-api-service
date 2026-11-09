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

const writerErrorNames = new Set([
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError',
]);

function writerAccessError(message) {
  return Object.assign(new Error(message), {
    status: 503,
    code: 'shared_site_admission_unavailable',
    retryable: false,
  });
}

/**
 * Creates a writer-consistent client using the supported internal ALB topology.
 * The canonical host routes every method to the writer; the balanced host offloads GETs.
 * Direct loopback PostgREST instances are used by the local and integration harnesses.
 * Routing authority: spacecat-infrastructure/modules/mysticat_data_service/reader.tf.
 * Construct once at the write boundary and reuse for admission, snapshots and persistence.
 * @param {object} context
 * @param {object} [log]
 */
export function createWriterDataAccess(context, log = console) {
  const { env = {} } = context;
  if (!env.POSTGREST_URL) {
    throw writerAccessError('POSTGREST_URL is not configured for writer-consistent access');
  }
  let url;
  try {
    url = new URL(env.POSTGREST_URL);
  } catch {
    throw writerAccessError('Writer-consistent PostgREST routing is unsupported');
  }
  const internal = ['data-svc.internal', 'data-svc-balanced.internal'].includes(url.hostname);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    && ['local', 'test'].includes(env.AWS_ENV);
  if (url.protocol !== 'http:' || (internal && url.port)
    || (!internal && !loopback) || url.username || url.password
    || url.pathname !== '/' || url.search || url.hash) {
    throw writerAccessError('Writer-consistent PostgREST routing is unsupported');
  }
  if (url.hostname === 'data-svc-balanced.internal') {
    url.hostname = 'data-svc.internal';
  }
  try {
    return createDataAccess({
      postgrestUrl: url.toString().replace(/\/$/, ''),
      postgrestSchema: env.POSTGREST_SCHEMA,
      postgrestApiKey: env.POSTGREST_API_KEY,
    }, log);
  } catch (error) {
    const errorName = error instanceof Error && writerErrorNames.has(error.name)
      ? error.name : 'UnknownError';
    log?.error?.('Writer-consistent PostgREST client construction failed', { errorName });
    throw writerAccessError('Writer-consistent PostgREST client is unavailable');
  }
}

export function createWriterPostgrestClient(context, log = console) {
  return createWriterDataAccess(context, log).services.postgrestClient;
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
