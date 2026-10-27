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

import {
  ORG_1_ID, ORG_2_ID, BRAND_1_ID, NON_EXISTENT_BRAND_ID,
} from '../seed-ids.js';
import {
  EARNINGS_QUERY, STORE_OPENING_QUERY,
} from '../../postgres/seed-data/brand-semantic-embedding.js';

/**
 * Shared IT for `POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search`, against the
 * real `rpc_brand_semantic_search` and BRAND_1's seeded index (see
 * postgres/seed-data/brand-semantic-embedding.js). Query vectors are seeded as cache hits, so no
 * embedding call is made.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Re-seeds the baseline plus the brand index fixture
 */
export default function brandSemanticIndexTests(getHttpClient, resetData) {
  describe('POST /v2/orgs/:spaceCatId/brands/:brandId/semantic-index/search', () => {
    const path = (orgId = ORG_1_ID, brandId = BRAND_1_ID) => `/v2/orgs/${orgId}/brands/${brandId}/semantic-index/search`;

    before(() => resetData());

    it('user: matches each query against topics and claims, best first', async () => {
      const res = await getHttpClient().user.post(path(), {
        queries: [STORE_OPENING_QUERY, EARNINGS_QUERY, '   '],
        targets: ['topic', 'claim'],
        minScore: 0.5,
      });

      expect(res.status).to.equal(200);
      expect(res.body.results).to.have.length(1);
      const [result] = res.body.results;
      expect(result.queryIndex).to.equal(0);
      expect(result.topics).to.have.length(1);
      expect(result.topics[0]).to.include({ source: 'semrush', sourceId: null });
      expect(result.topics[0].metadata).to.deep.equal({ displayText: 'Retail store locations', promptCount: 14 });
      expect(Object.keys(result.topics[0].metadata)[0]).to.equal('displayText');
      expect(result.topics[0].score).to.be.closeTo(1, 1e-6);
      expect(result.claims).to.have.length(1);
      expect(result.claims[0]).to.include({ source: 's3', sourceId: 'cluster-17' });
      expect(result.claims[0].metadata.displayText).to.equal('The brand is opening new stores in Europe');
      expect(result.claims[0].score).to.be.closeTo(0.8, 1e-6);
      expect(res.body.unmatchedQueryIndexes).to.deep.equal([1, 2]);
      expect(res.body.index.topic).to.include({ indexed: true, count: 2 });
      expect(res.body.index.claim).to.include({ indexed: true, count: 1 });
      expect(res.body.index.topic.lastUpdatedAt).to.be.a('string');
    });

    it('user: returns only the requested target and honors k and minScore', async () => {
      const res = await getHttpClient().user.post(path(), {
        queries: [STORE_OPENING_QUERY],
        targets: ['claim'],
        k: 1,
        minScore: 0.9,
      });

      expect(res.status).to.equal(200);
      expect(res.body.results).to.deep.equal([]);
      expect(res.body.unmatchedQueryIndexes).to.deep.equal([0]);
      expect(Object.keys(res.body.index)).to.deep.equal(['claim']);
    });

    it('user: k caps the matches per target', async () => {
      const res = await getHttpClient().user.post(path(), {
        queries: [STORE_OPENING_QUERY],
        targets: ['topic'],
        k: 1,
        minScore: 0,
      });

      expect(res.status).to.equal(200);
      expect(res.body.results[0].topics).to.have.length(1);
      expect(res.body.results[0].topics[0]).to.include({ source: 'semrush', sourceId: null });
    });

    // Needs a data-service image with the selector-aware rpc_brand_semantic_search.
    // "Mobile banking app" is orthogonal to the query (score exactly 0), so only the selectors
    // can put it ahead of, or instead of, "Retail store locations".
    it('user: filter keeps matching entries and prioritize ranks them first', async () => {
      const prioritized = await getHttpClient().user.post(path(), {
        queries: [STORE_OPENING_QUERY],
        targets: ['topic'],
        k: 1,
        minScore: 0,
        prioritize: { topic: { promptCount: 3 } },
      });
      const filtered = await getHttpClient().user.post(path(), {
        queries: [STORE_OPENING_QUERY],
        targets: ['topic'],
        minScore: 0,
        filter: { topic: { promptCount: 3 } },
      });

      expect(prioritized.status).to.equal(200);
      expect(prioritized.body.results[0].topics.map((t) => t.metadata.displayText))
        .to.deep.equal(['Mobile banking app']);
      expect(filtered.status).to.equal(200);
      expect(filtered.body.results[0].topics.map((t) => t.metadata.displayText))
        .to.deep.equal(['Mobile banking app']);
    });

    // The fixture seeds the same rows for another brand: a leak would double every count.
    it('user: searches only the requested brand', async () => {
      const res = await getHttpClient().user.post(path(), {
        queries: [STORE_OPENING_QUERY],
        targets: ['topic', 'claim'],
        minScore: 0,
      });

      expect(res.status).to.equal(200);
      expect(res.body.results[0].topics).to.have.length(2);
      expect(res.body.results[0].claims).to.have.length(1);
      expect(res.body.index.topic.count).to.equal(2);
      expect(res.body.index.claim.count).to.equal(1);
    });

    it('user: 400 when targets is missing or unknown', async () => {
      const missing = await getHttpClient().user.post(path(), { queries: [STORE_OPENING_QUERY] });
      expect(missing.status).to.equal(400);
      const unknown = await getHttpClient().user.post(path(), {
        queries: [STORE_OPENING_QUERY], targets: ['prompt'],
      });
      expect(unknown.status).to.equal(400);
    });

    it('user: 404 for a brand not in the organization', async () => {
      const res = await getHttpClient().user.post(path(ORG_1_ID, NON_EXISTENT_BRAND_ID), {
        queries: [STORE_OPENING_QUERY], targets: ['topic'],
      });
      expect(res.status).to.equal(404);
    });

    it('user: 403 for an organization the user cannot access', async () => {
      const res = await getHttpClient().user.post(path(ORG_2_ID, BRAND_1_ID), {
        queries: [STORE_OPENING_QUERY], targets: ['topic'],
      });
      expect(res.status).to.equal(403);
    });
  });
}
