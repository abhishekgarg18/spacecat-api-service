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
import sinon from 'sinon';
import { S3Client } from '@aws-sdk/client-s3';
import {
  ORG_1_ID, ORG_3_ID, BRAND_CLAIMS_EMPTY_BRAND_ID, BRAND_CLAIMS_EMPTY_WORKSPACE_ID,
  BRAND_CLAIMS_METADATA_PROJECT_ID, SERENITY_ORG_PARENT_WS_ID,
} from '../seed-ids.js';
import { enterpriseTokenUrl, enterpriseTokenResponse } from '../enterprise-elements.js';
import { CLAIMS_METADATA_ELEMENT_ID } from '../../../../src/support/elements/claims-metadata-cache.js';

export default function claimsMetadataTests(ctx, seed) {
  describe('Brand Claims opt-in metadata through HTTP and persistence', () => {
    let sandbox;
    let originalFetch;
    let reads;
    let writes;
    let provider;
    const url = `/v2/orgs/${ORG_1_ID}/brands/${BRAND_CLAIMS_EMPTY_BRAND_ID}`
      + '/serenity/brand-presence/responses?latest=true&metadataOnly=true';

    before(seed);
    beforeEach(() => {
      sandbox = sinon.createSandbox();
      originalFetch = globalThis.fetch;
      reads = sandbox.stub().resolves({
        Body: {
          transformToWebStream: () => new Response(JSON.stringify({
            fetchedAt: new Date().toISOString(),
            projects: [{
              parentWorkspaceId: SERENITY_ORG_PARENT_WS_ID,
              workspaceId: BRAND_CLAIMS_EMPTY_WORKSPACE_ID,
              projectId: BRAND_CLAIMS_METADATA_PROJECT_ID,
              date: '2026-11-13',
            }],
          })).body,
        },
      });
      writes = sandbox.stub().resolves({});
      const originalSend = S3Client.prototype.send;
      sandbox.stub(S3Client.prototype, 'send').callsFake(function send(command, ...args) {
        if (!command.input.Key?.startsWith('semrush/claims-project-metadata/v2/')) {
          return originalSend.call(this, command, ...args);
        }
        return command.constructor.name === 'GetObjectCommand' ? reads(command) : writes(command);
      });
      provider = sandbox.stub().callsFake(() => {
        throw new Error('Unexpected provider request on a fresh metadata snapshot');
      });
      globalThis.fetch = async (input, init) => {
        const target = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
        if (target === enterpriseTokenUrl) {
          return enterpriseTokenResponse(init);
        }
        if (target.includes(`/elements/${CLAIMS_METADATA_ELEMENT_ID}/`)) {
          return provider(input, init);
        }
        return originalFetch(input, init);
      };
    });
    afterEach(() => {
      globalThis.fetch = originalFetch;
      sandbox.restore();
    });

    it('serves the literal owned aggregate day without answer downloads or invented run IDs', async () => {
      const response = await ctx.httpClient.s2sSentimentRead.get(url);
      expect(response.status, JSON.stringify(response.body)).to.equal(200);
      expect(response.body).to.deep.equal({
        available: true,
        date: '2026-11-13',
        model: 'search-gpt',
        markets: [{ geoTargetId: 2840, languageCode: 'en', region: 'US' }],
      });
      expect(response.headers.get('cache-control')).to.equal('no-store');
      const fetchedAt = Date.parse(response.headers.get('x-snapshot-fetched-at'));
      const freshUntil = Date.parse(response.headers.get('x-snapshot-fresh-until'));
      expect(freshUntil - fetchedAt).to.equal(2 * 60 * 60 * 1000);
      expect(reads).to.have.been.calledOnce;
      expect(writes).not.to.have.been.called;
      expect(provider).not.to.have.been.called;
    });

    it('keeps the operation-capable foreign-tenant caller away from cache and provider', async () => {
      const response = await ctx.httpClient.user.get(url.replace(`/orgs/${ORG_1_ID}`, `/orgs/${ORG_3_ID}`));
      expect(response.status).to.equal(403);
      expect(reads).not.to.have.been.called;
      expect(writes).not.to.have.been.called;
      expect(provider).not.to.have.been.called;
    });

    it('retains the existing S2S capability and session authentication gates', async () => {
      const unauthorized = await ctx.httpClient.s2sConsumerReadOnly.get(url);
      expect(unauthorized.status).to.equal(403);
      const unauthenticated = await ctx.httpClient.user.get(url, { Authorization: undefined });
      expect(unauthenticated.status).to.equal(401);
      expect(reads).not.to.have.been.called;
      expect(provider).not.to.have.been.called;
    });

    it('rejects metadata-only HEAD and dated selectors before cache access', async () => {
      const head = await ctx.httpClient.s2sSentimentRead.head(url);
      expect(head.status).to.equal(400);
      const dated = await ctx.httpClient.s2sSentimentRead.get(
        url.replace('latest=true&metadataOnly=true', 'date=2026-11-13&metadataOnly=true'),
      );
      expect(dated.status).to.equal(400);
      expect(reads).not.to.have.been.called;
      expect(provider).not.to.have.been.called;
    });
  });
}
