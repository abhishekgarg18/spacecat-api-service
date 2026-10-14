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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import sinon from 'sinon';
import { createSeoSession } from '../../../../src/support/seo/session.js';
import { parseSeoQuery } from '../../../../src/support/seo/query.js';
import { resolveScope } from '../../../../src/support/seo/scope-resolver.js';
import { brandHosts } from '../../../../src/support/seo/domain-utils.js';
import { SEO_OPERATIONS } from '../../../../src/support/seo/operations/index.js';
import {
  ENV, IMS_TOKEN, PROJECT_BRAND, WORKSPACE_ID, createFakeUpstream, makeBrand,
} from '../seo-fixtures.js';

export const NOW = new Date('2026-10-14T12:00:00Z');
export const DATES = 'startDate=2026-09-15&endDate=2026-10-13';
export const BRAND_PROJECT = `projectId=${PROJECT_BRAND}`;

/**
 * Runs one operation end to end (query parsing, scope resolution, legs) against a fake
 * upstream, i.e. everything the controller does after authorisation.
 *
 * @returns {Promise<{ result: object, upstream: object, query: object, resolved: object, log: object }>}
 */
export async function execute(operation, queryString, options = {}) {
  const upstream = options.upstream ?? createFakeUpstream(options.upstreamOptions);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = upstream.fetch;
  const log = { error: sinon.stub(), info: sinon.stub() };
  try {
    const { spec, run } = SEO_OPERATIONS[operation];
    const query = parseSeoQuery(`https://api.example.com/seo/${operation}?${queryString}`, spec, { now: NOW });
    const session = createSeoSession({ env: ENV, imsToken: IMS_TOKEN, workspaceId: WORKSPACE_ID });
    const resolved = await resolveScope({
      session, hosts: brandHosts(makeBrand()), query, spec, limitToBrand: options.limitToBrand === true,
    });
    const result = await run({
      session, query, resolved, log, reqCtx: { operation },
    });
    return {
      result, upstream, query, resolved, log,
    };
  } finally {
    globalThis.fetch = originalFetch;
  }
}

/** The element ids called, sorted (legs run in parallel, so order is not part of the contract). */
export const calledIds = (upstream) => upstream.elementCalls().map((c) => c.elementId).sort();

/** The body sent to one element (the first call to it). */
export const bodyFor = (upstream, elementId) => upstream.elementCalls().find((c) => c.elementId === elementId)?.body;

/** A response override that makes one element answer an HTTP error. */
export const httpError = (status, message = 'x') => ({ status, body: { message } });
