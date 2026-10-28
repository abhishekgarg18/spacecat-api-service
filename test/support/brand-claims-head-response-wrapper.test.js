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

import { expect } from 'chai';
import { Response } from '@adobe/fetch';
import { brandClaimsHeadResponseWrapper } from '../../src/support/brand-claims-head-response-wrapper.js';
import { ensureFetchResponseWrapper } from '../../src/support/ensure-fetch-response-wrapper.js';
import routeRequiredCapabilities from '../../src/routes/required-capabilities.js';

const path = 'https://api.example.com/v2/orgs/org/brands/brand/serenity/brand-presence/responses';

describe('brandClaimsHeadResponseWrapper', () => {
  it('matches the HEAD route registered for brand:read', async () => {
    const registeredRoute = Object.entries(routeRequiredCapabilities)
      .find(([route, capability]) => route.startsWith('HEAD /v2/orgs/')
        && route.endsWith('/serenity/brand-presence/responses')
        && capability === 'brand:read')?.[0];
    expect(registeredRoute).to.be.a('string');
    const routePath = registeredRoute.slice('HEAD '.length)
      .replace(':spaceCatId', 'org')
      .replace(':brandId', 'brand');
    const handler = brandClaimsHeadResponseWrapper(async () => new Response('result'));
    const response = await handler(
      { method: 'HEAD', url: `https://api.example.com/api/ci${routePath}` },
      {},
    );
    expect(await response.text()).to.equal('');
    expect(response.headers.get('cache-control')).to.equal('no-store');

    const denied = brandClaimsHeadResponseWrapper(async () => new Response('denied', {
      status: 403,
      headers: { 'x-response-row-count': '12' },
    }));
    const deniedResponse = await denied(
      { method: 'HEAD', url: `https://api.example.com/api/ci${routePath}` },
      { pathInfo: { suffix: routePath } },
    );
    expect(deniedResponse.status).to.equal(403);
    expect(await deniedResponse.text()).to.equal('');
    expect(deniedResponse.headers.get('x-response-row-count')).to.equal(null);
    expect(deniedResponse.headers.get('cache-control')).to.equal('no-store');
  });

  it('strips a middleware error body and count without losing diagnostic headers', async () => {
    const handler = brandClaimsHeadResponseWrapper(async () => new Response('{"error":"denied"}', {
      status: 403,
      headers: {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'x-response-row-count': '9',
        'retry-after': '30',
      },
    }));
    const response = await handler({ method: 'HEAD', url: path }, {});
    expect(response.status).to.equal(403);
    expect(await response.text()).to.equal('');
    expect(response.headers.get('x-response-row-count')).to.equal(null);
    expect(response.headers.get('content-type')).to.equal(null);
    expect(response.headers.get('content-encoding')).to.equal(null);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    expect(response.headers.get('retry-after')).to.equal('30');
  });

  it('keeps a successful HEAD count', async () => {
    const original = new Response('result', {
      headers: { 'x-response-row-count': '0' },
    });

    it('removes all readiness metadata on failures returned by inner wrappers', async () => {
      const handler = brandClaimsHeadResponseWrapper(async () => new Response('denied', {
        status: 403,
        headers: {
          'x-response-row-count': '1',
          'x-response-available': 'true',
          'x-latest-execution-day': '2026-10-27',
          'x-snapshot-fetched-at': '2026-10-28T00:00:00Z',
        },
      }));
      const response = await handler({ method: 'HEAD', url: path }, {});
      for (const name of [
        'x-response-row-count', 'x-response-available', 'x-latest-execution-day', 'x-snapshot-fetched-at',
      ]) {
        expect(response.headers.get(name)).to.equal(null);
      }
      expect(await response.text()).to.equal('');
    });
    const handler = brandClaimsHeadResponseWrapper(async () => original);
    const head = await handler({ method: 'HEAD', url: path }, {});
    expect(head.headers.get('x-response-row-count')).to.equal('0');
    expect(head.headers.get('cache-control')).to.equal('no-store');
    expect(await head.text()).to.equal('');
  });

  it('leaves GET requests unchanged', async () => {
    const original = new Response('result');
    const handler = brandClaimsHeadResponseWrapper(async () => original);
    expect(await handler({ method: 'GET', url: path }, {})).to.equal(original);
  });

  it('leaves HEAD requests to unrelated paths unchanged', async () => {
    const original = new Response('result');
    const handler = brandClaimsHeadResponseWrapper(async () => original);
    const response = await handler({ method: 'HEAD', url: 'https://api.example.com/elsewhere' }, {});
    expect(response).to.equal(original);
  });

  it('normalizes the router-accepted trailing slash on both success and errors', async () => {
    const successHandler = brandClaimsHeadResponseWrapper(async () => new Response('result', {
      headers: { 'content-type': 'application/json', 'x-response-row-count': '0' },
    }));
    const success = await successHandler({ method: 'HEAD', url: `${path}/` }, {});
    expect(success.status).to.equal(200);
    expect(success.headers.get('x-response-row-count')).to.equal('0');
    expect(success.headers.get('cache-control')).to.equal('no-store');
    expect(success.headers.get('content-type')).to.equal(null);
    expect(await success.text()).to.equal('');

    const handler = brandClaimsHeadResponseWrapper(async () => new Response('denied', {
      status: 403,
      headers: { 'content-type': 'text/plain', 'x-response-row-count': '9' },
    }));
    const response = await handler({ method: 'HEAD', url: `${path}/` }, {});
    expect(response.status).to.equal(403);
    expect(await response.text()).to.equal('');
    expect(response.headers.get('cache-control')).to.equal('no-store');
    expect(response.headers.get('content-type')).to.equal(null);
    expect(response.headers.get('x-response-row-count')).to.equal(null);
  });

  it('matches the router suffix even when the raw URL has another prefix', async () => {
    const handler = brandClaimsHeadResponseWrapper(async () => new Response('result', {
      headers: { 'x-response-row-count': '1' },
    }));
    const response = await handler(
      { method: 'HEAD', url: 'https://api.example.com/api/v1/rewritten' },
      { pathInfo: { suffix: new URL(path).pathname } },
    );
    expect(response.headers.get('x-response-row-count')).to.equal('1');
    expect(response.headers.get('cache-control')).to.equal('no-store');
    expect(await response.text()).to.equal('');
  });

  it('matches a prefixed raw URL if the router suffix is unavailable', async () => {
    const handler = brandClaimsHeadResponseWrapper(async () => new Response('denied', {
      status: 401,
      headers: { 'content-type': 'application/json' },
    }));
    const response = await handler(
      { method: 'HEAD', url: `https://api.example.com/api/v1${new URL(path).pathname}/` },
      {},
    );
    expect(response.status).to.equal(401);
    expect(await response.text()).to.equal('');
    expect(response.headers.get('content-type')).to.equal(null);
    expect(response.headers.get('cache-control')).to.equal('no-store');
  });

  it('prefers a matching router suffix even when the raw URL is malformed', async () => {
    const handler = brandClaimsHeadResponseWrapper(async () => new Response('denied', {
      status: 401,
      headers: { 'content-type': 'application/json' },
    }));
    const response = await handler(
      { method: 'HEAD', url: 'not-a-url' },
      { pathInfo: { suffix: new URL(path).pathname } },
    );
    expect(response.status).to.equal(401);
    expect(await response.text()).to.equal('');
    expect(response.headers.get('content-type')).to.equal(null);
    expect(response.headers.get('cache-control')).to.equal('no-store');
  });

  it('falls back to the raw URL when the router suffix does not match', async () => {
    const handler = brandClaimsHeadResponseWrapper(async () => new Response('denied', {
      status: 403,
    }));
    const response = await handler(
      { method: 'HEAD', url: `https://api.example.com/api/ci${new URL(path).pathname}` },
      { pathInfo: { suffix: '/not-the-response-feed' } },
    );
    expect(response.status).to.equal(403);
    expect(await response.text()).to.equal('');
    expect(response.headers.get('cache-control')).to.equal('no-store');
  });

  it('leaves unrelated requests alone when their raw URL is malformed', async () => {
    const original = new Response('unchanged');
    const handler = brandClaimsHeadResponseWrapper(async () => original);
    const response = await handler({ method: 'HEAD', url: 'not-a-url' }, {});
    expect(response).to.equal(original);
  });

  it('hands a bodyless error without JSON headers to the HTTP adapter', async () => {
    const handler = ensureFetchResponseWrapper(brandClaimsHeadResponseWrapper(
      async () => new Response('{"error":"denied"}', {
        status: 401,
        headers: { 'content-type': 'application/json', 'x-response-row-count': '9' },
      }),
    ));
    const response = await handler({ method: 'HEAD', url: path }, {});
    expect(response.headers.raw).to.be.a('function');
    expect(response.status).to.equal(401);
    expect(await response.text()).to.equal('');
    expect(response.headers.get('content-type')).to.equal(null);
    expect(response.headers.get('x-response-row-count')).to.equal(null);
    expect(response.headers.get('cache-control')).to.equal('no-store');
  });
});
