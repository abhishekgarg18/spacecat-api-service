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

/*
 * The two families that consume native sources: page suggestions (optional agentic hits) and
 * prerender (four REQUIRED stored sources, the experiments one included).
 *
 * Page suggestions is covered through three types on purpose, because the family's per-type
 * suggestion-status set is the thing most likely to regress silently: `toc` loads the default
 * three, `meta-tags` also loads IN_PROGRESS, and commerce also loads OUTDATED. The fixtures are
 * sized so the loaded-vs-stored difference is visible in the row count.
 *
 * Prerender additionally proves the required-source contract end to end: its scrape status comes
 * from S3, and the headline score is a number when that object exists and `null` when it does not,
 * rather than a fabricated zero.
 */

import {
  S3Client, HeadBucketCommand, CreateBucketCommand, PutObjectCommand, DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import { expect } from 'chai';
import { SITE_1_ID } from '../seed-ids.js';

const TOC_ID = 'b4111111-1111-4111-b111-111111111111';
const META_ID = 'b5111111-1111-4111-b111-111111111111';
const COMMERCE_ID = 'b7111111-1111-4111-b111-111111111111';
const PRERENDER_ID = 'b8111111-1111-4111-b111-111111111111';
// The prerender fixture owns this site; see seed-data/opportunity-view-prerender.js.
const PRERENDER_SITE_ID = 'b9111111-1111-4111-b111-111111111111';
// The suggestion the fixture's IN_PROGRESS experiment covers.
const EXPERIMENT_SUGGESTION_ID = '5e000002-0000-4000-8000-000000000002';

// Must match S3_SCRAPER_BUCKET in test/it/env.js and the key prerenderStatus reads.
const SCRAPER_BUCKET = 'dummy-scraper-bucket';
const STATUS_KEY = `prerender/scrapes/${PRERENDER_SITE_ID}/status.json`;
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';

/** Two already-optimized pages and one deployed at the edge, keyed to the fixture URLs. */
const SCRAPE_STATUS = {
  scrapeForbidden: false,
  pages: [
    { url: 'https://www.example.test/page/item-02', needsPrerender: false, scrapingStatus: 'success' },
    { url: 'https://www.example.test/page/item-03', needsPrerender: false, scrapingStatus: 'success' },
    { url: 'https://www.example.test/page/item-04', needsPrerender: true, isDeployedAtEdge: true },
  ],
};

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' },
  });
}

async function ensureBucket(client) {
  try {
    await client.send(new HeadBucketCommand({ Bucket: SCRAPER_BUCKET }));
  } catch (error) {
    const missing = error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404;
    if (!missing) {
      throw error;
    }
    await client.send(new CreateBucketCommand({ Bucket: SCRAPER_BUCKET }));
  }
}

const path = (id) => `/sites/${SITE_1_ID}/opportunity-views/${id}`;

export default function opportunityViewPageTests(getHttpClient, seeders) {
  describe('GET .../opportunity-views/{id}: lean page suggestions', () => {
    /*
     * Each type loads a different status set; the row count is where that shows. meta-tags is also
     * the one type that opens a row per duplicate tag issue, so `urls` counts rows while `pages`
     * counts distinct pages: two of these nine pages carry two rows each.
     */
    [
      ['toc loads the default three statuses', TOC_ID, 'toc', 'pageToc', 12, 8,
        { urls: 8, items: 8, buckets: { current: 0, fixed: 8, ignored: 0 } }],
      ['meta-tags also loads IN_PROGRESS', META_ID, 'meta-tags', 'pageMeta', 13, 11,
        {
          urls: 11, pages: 9, items: 11, buckets: { current: 11, fixed: 0, ignored: 0 },
        }],
      ['commerce also loads OUTDATED', COMMERCE_ID, 'commerce-product-page-enrichment',
        'pageCommerce', 12, 12,
        { urls: 12, items: 12, buckets: { current: 0, fixed: 12, ignored: 0 } }],
    ].forEach(([label, id, type, seeder, stored, visible, summary]) => {
      describe(label, () => {
        before(() => seeders[seeder]());

        it(`projects ${visible} of ${stored} stored suggestions`, async () => {
          const res = await getHttpClient().user.get(path(id));
          expect(res.status).to.equal(200);
          expect(res.headers.get('cache-control')).to.equal('no-store');
          expect(res.body.type).to.equal(type);
          expect(res.body.opportunityId).to.equal(id);
          // The opportunity's own date never runs ahead of asOf, which also covers the suggestions.
          expect(res.body.opportunityStatus).to.equal('NEW');
          expect(res.body.opportunityUpdatedAt).to.be.a('string');
          expect(res.body.opportunityUpdatedAt <= res.body.asOf).to.equal(true);
          expect(res.body.rows).to.have.lengthOf(visible);
          expect(res.body.summary).to.deep.equal(summary);
          const serialized = JSON.stringify(res.body);
          expect(serialized).to.not.include('not public');
          expect(serialized).to.not.include('private-seeder');
        });

        it('classifies every row into buckets and keeps traffic numeric or null', async () => {
          const res = await getHttpClient().user.get(path(id));
          expect(res.status).to.equal(200);
          // No agentic hits exist for these URLs in the harness, and the lookup succeeds with an
          // empty result, so traffic is a known value rather than a degraded one. The contract is
          // that it is never a string and never NaN.
          expect(res.body.warnings).to.equal(undefined);
          res.body.rows.forEach((row) => {
            expect(row.url, row.id).to.be.a('string');
            expect(row.traffic === null || Number.isFinite(row.traffic), row.id).to.equal(true);
            expect(row.buckets, row.id).to.be.an('array');
            row.buckets.forEach((bucket) => expect(['current', 'fixed', 'ignored']).to.include(bucket));
            expect(row.suggestions, row.id).to.be.an('array');
          });
          expect(new Set(res.body.rows.map((row) => row.id)).size)
            .to.equal(res.body.rows.length);
        });
      });
    });
  });

  /*
   * Prerender is the only family whose stored sources are ALL required, so it is where that
   * contract gets proved end to end rather than only in unit tests.
   *
   * Its fixture owns a site, enrolled in ORG_1's LLMO entitlement and carrying no
   * `llmo.dataFolder`, which reproduces the captured tenant's real state: the deployed-URL sheet
   * is empty, verified through the API's own proxy as `{ total: 0, data: [] }`. The suite seeds
   * the third source, the scrape status, into MinIO.
   *
   * The two clients take different paths on purpose. An admin bypasses the entitlement check, so
   * all three sources resolve and the full projection is exercised. The ordinary user cannot
   * complete the LLMO-scoped check in this harness, because ORG_1's LLMO entitlement is
   * FREE_TRIAL and the IT user has no trial profile (`ValidationError: emailId is required`), so
   * the sheet source degrades. That is a harness gap rather than a contract, but it gives the one
   * place where real source degradation is observable over real HTTP, which is worth asserting:
   * an OUTAGE degrades to a partial 200 that names the source and nulls only its fields.
   *
   * No 503 is reachable here, so `x-opportunity-view-failure` is pinned by the controller suites
   * rather than over HTTP: for both IT clients every source either resolves or degrades, and the
   * one scope-gated parameter (`storeView`) answers 400 for an unknown store because the commerce
   * config resolves fine. Observing a 503 would mean failing a container mid-suite.
   */
  describe('GET .../opportunity-views/{id}: lean prerender', () => {
    const PRERENDER_PATH = `/sites/${PRERENDER_SITE_ID}/opportunity-views/${PRERENDER_ID}`;
    let client;

    before(async () => {
      client = s3();
      await ensureBucket(client);
      await seeders.prerender();
    });

    describe('admin: every required source resolves', () => {
      before(() => client.send(new PutObjectCommand({
        Bucket: SCRAPER_BUCKET,
        Key: STATUS_KEY,
        Body: JSON.stringify(SCRAPE_STATUS),
        ContentType: 'application/json',
      })));

      it('serves the complete view with a scored headline', async () => {
        const res = await getHttpClient().admin.get(PRERENDER_PATH);
        expect(res.status).to.equal(200);
        expect(res.headers.get('cache-control')).to.equal('no-store');
        expect(res.body.type).to.equal('prerender');
        expect(res.body.opportunityId).to.equal(PRERENDER_ID);
        expect(res.body.opportunityStatus).to.equal('NEW');
        expect(res.body.opportunityUpdatedAt).to.be.a('string');
        expect(res.body.opportunityUpdatedAt <= res.body.asOf).to.equal(true);
        // The experiments source resolved too, against the seeded GeoExperiment record.
        expect(res.body.warnings ?? []).to.not.include('experiments-unavailable');
        // The scrape status resolved, so the headline is a real score rather than a null.
        expect(res.body.summary.avgLlmVisibilityScore).to.be.a('number');
        expect(res.body.summary.avgLlmVisibilityScore).to.be.within(0, 100);
        expect(res.body.rows).to.be.an('array').that.is.not.empty;
        const serialized = JSON.stringify(res.body);
        expect(serialized).to.not.include('not public');
        expect(serialized).to.not.include('private-seeder');
        ['updatedBy', 'runbook', 'privatePrompt'].forEach((key) => {
          expect(serialized, key).to.not.include(`"${key}"`);
        });
      });

      it('keeps edge deployment a per-suggestion boolean, distinct from the tier label', async () => {
        const res = await getHttpClient().admin.get(PRERENDER_PATH);
        expect(res.status).to.equal(200);
        expect(res.body.rows.length).to.be.greaterThan(0);
        res.body.rows.forEach((row) => {
          expect(row.url, row.id).to.be.a('string');
          (row.suggestions ?? []).forEach((suggestion) => {
            expect(suggestion.edgeDeployed, row.id).to.be.a('boolean');
          });
        });
      });

      it('gives every row its tab membership and tallies them all in summary.buckets', async () => {
        const res = await getHttpClient().admin.get(PRERENDER_PATH);
        expect(res.status).to.equal(200);
        res.body.rows.forEach((row) => expect(row.buckets, row.id).to.be.an('array'));
        // Every class counts, including the domain row; a page-only tally would be one short.
        ['current', 'fixed', 'ignored'].forEach((bucket) => {
          expect(res.body.summary.buckets[bucket], bucket)
            .to.equal(res.body.rows.filter((row) => row.buckets.includes(bucket)).length);
        });
      });

      it('reconciles a page row with the in-progress experiment record', async () => {
        const res = await getHttpClient().admin.get(PRERENDER_PATH);
        expect(res.status).to.equal(200);
        const row = res.body.rows.find((r) => r.suggestionId === EXPERIMENT_SUGGESTION_ID);
        // Without the record this page is covered by the domain-wide rule and sits in no tab.
        expect(row).to.include({ class: 'page', status: 'NEW', edgeStatus: 'experiment-in-progress' });
        expect(row.buckets).to.deep.equal(['fixed']);
      });

      it('omits aiSummary from page rows with excludeAiSummary=true and changes nothing else', async () => {
        const full = await getHttpClient().admin.get(PRERENDER_PATH);
        const lean = await getHttpClient().admin.get(`${PRERENDER_PATH}?excludeAiSummary=true`);
        expect(full.status).to.equal(200);
        expect(lean.status).to.equal(200);
        const fullPages = full.body.rows.filter((row) => row.class === 'page');
        expect(fullPages).to.not.be.empty;
        fullPages.forEach((row) => expect(row, row.id).to.have.property('aiSummary'));
        expect(fullPages.some((row) => typeof row.aiSummary === 'string' && row.aiSummary.length > 0))
          .to.equal(true);
        lean.body.rows.forEach((row) => expect(row, row.id).to.not.have.property('aiSummary'));
        const strip = (row) => {
          const { aiSummary: _, ...rest } = row;
          return rest;
        };
        expect(lean.body.rows).to.deep.equal(full.body.rows.map(strip));
        expect(lean.body.summary).to.deep.equal(full.body.summary);
        expect(lean.body.report).to.deep.equal(full.body.report);
      });

      it('keeps the default view with excludeAiSummary=false and rejects any other value', async () => {
        const full = await getHttpClient().admin.get(PRERENDER_PATH);
        const explicit = await getHttpClient().admin.get(`${PRERENDER_PATH}?excludeAiSummary=false`);
        expect(explicit.status).to.equal(200);
        expect(explicit.body.rows).to.deep.equal(full.body.rows);
        for (const query of ['excludeAiSummary=yes', 'excludeAiSummary=', 'excludeAiSummary=true&excludeAiSummary=true']) {
          // eslint-disable-next-line no-await-in-loop
          const res = await getHttpClient().admin.get(`${PRERENDER_PATH}?${query}`);
          expect(res.status, query).to.equal(400);
        }
      });

      it('marks the rows that have a summary and carries the tab scores and the deploy list', async () => {
        const full = await getHttpClient().admin.get(PRERENDER_PATH);
        const lean = await getHttpClient().admin.get(`${PRERENDER_PATH}?excludeAiSummary=true`);
        expect(full.status).to.equal(200);
        const pages = full.body.rows.filter((row) => row.class === 'page');
        pages.forEach((row) => expect(row.hasAiSummary, row.id)
          .to.equal(typeof row.aiSummary === 'string' && row.aiSummary.length > 0));
        expect(pages.some((row) => row.hasAiSummary)).to.equal(true);
        // The flag survives the opt-out: it is how a lean client knows which rows expand.
        expect(lean.body.rows.filter((row) => row.class === 'page').map((row) => row.hasAiSummary))
          .to.deep.equal(pages.map((row) => row.hasAiSummary));
        full.body.rows.forEach((row) => expect(row, row.id).to.have.property('highImpactTabScores'));
        // Every source resolves for the admin, so the list is known rather than null. The fixture's
        // domain-wide deployment covers every page, so no page row has a Current score and the
        // list is empty; the unit tests hold a non-empty one.
        expect(full.body.summary.isDomainWideDeployed).to.equal(true);
        expect(pages.some((row) => typeof row.highImpactTabScores?.current === 'number'))
          .to.equal(false);
        expect(full.body.report.highImpactDeploySuggestionIds).to.deep.equal([]);
      });

      it('mode=summary answers the complete view\'s summary and nothing else', async () => {
        const full = await getHttpClient().admin.get(PRERENDER_PATH);
        const res = await getHttpClient().admin.get(`${PRERENDER_PATH}?mode=summary&excludeAiSummary=true`);
        expect(res.status).to.equal(200);
        expect(res.body).to.include({ type: 'prerender', mode: 'summary', opportunityId: PRERENDER_ID });
        expect(res.body.summary).to.deep.equal(full.body.summary);
        expect(res.body).to.not.have.any.keys('rows', 'report');
        // It reads no traffic, so it never reports a traffic code.
        (res.body.warnings ?? []).forEach((code) => expect(code).to.not.match(/^traffic-/));
      });

      it('mode=ai-summary-matches returns exactly the page rows whose summary contains the text', async () => {
        const full = await getHttpClient().admin.get(PRERENDER_PATH);
        const target = full.body.rows.find((row) => row.class === 'page' && row.hasAiSummary);
        const word = target.aiSummary.split(/\s+/).find((part) => part.length > 5) ?? target.aiSummary;
        const text = word.toUpperCase();
        const res = await getHttpClient().admin.get(
          `${PRERENDER_PATH}?mode=ai-summary-matches&aiSummaryContains=${encodeURIComponent(text)}`,
        );
        expect(res.status).to.equal(200);
        expect(res.body).to.include({ type: 'prerender', mode: 'ai-summary-matches' });
        const expected = full.body.rows
          .filter((row) => row.class === 'page' && typeof row.aiSummary === 'string'
            && row.aiSummary.toLowerCase().includes(text.toLowerCase()))
          .map((row) => row.id)
          .sort();
        expect(res.body.rowIds).to.deep.equal(expected);
        expect(res.body.rowIds).to.include(target.id);
      });

      it('rejects a search text without its mode, the mode without a text, and an unknown mode', async () => {
        for (const query of ['aiSummaryContains=copy', 'mode=ai-summary-matches',
          'mode=summary&aiSummaryContains=copy', 'mode=cards', 'mode=summary&mode=full']) {
          // eslint-disable-next-line no-await-in-loop
          const res = await getHttpClient().admin.get(`${PRERENDER_PATH}?${query}`);
          expect(res.status, query).to.equal(400);
        }
      });

      it('nulls the score when the scrape has not run, rather than inventing a zero', async () => {
        await client.send(new DeleteObjectCommand({ Bucket: SCRAPER_BUCKET, Key: STATUS_KEY }));
        const res = await getHttpClient().admin.get(PRERENDER_PATH);
        // A missing object is a known "not scraped yet", not an outage: the source resolves to
        // null, the view stays complete, and the score it cannot compute is null.
        expect(res.status).to.equal(200);
        expect(res.body.summary.avgLlmVisibilityScore).to.equal(null);
        expect(res.body.rows).to.be.an('array').that.is.not.empty;
      });
    });

    describe('a stored source that fails for this caller', () => {
      /*
       * Real degradation, not a mock: this org's LLMO entitlement is a FREE_TRIAL and the IT user
       * has no trial profile, so the deployed-prerender read fails for it where the admin reads it
       * fine. The view still answers, names the source it could not read, and nulls exactly what
       * that source fed. A genuine 0 next to it is left alone, which is the whole point of the
       * null/zero distinction.
       */
      it('degrades to a partial 200 that names the source and nulls only its fields', async () => {
        const res = await getHttpClient().user.get(PRERENDER_PATH);
        expect(res.status).to.equal(200);
        expect(res.body.warnings, JSON.stringify(res.body.warnings))
          .to.deep.equal(['prerender-deployment-unavailable']);
        // Membership is UNKNOWN, never a guessed "not deployed" ...
        expect(res.body.summary.buckets.current).to.equal(null);
        expect(res.body.summary.buckets.fixed).to.equal(null);
        // ... while the counts that source never fed keep their real values.
        expect(res.body.summary.buckets.ignored).to.equal(0);
        // Domain and path rows read their stored facts, so only page rows can be unknown.
        res.body.rows.filter((row) => row.class !== 'page')
          .forEach((row) => expect(row.buckets, row.id).to.be.an('array'));
        expect(res.body.summary.isDomainWideDeployed).to.equal(true);
        expect(res.body.rows).to.be.an('array').that.is.not.empty;
      });

      it('names the same degraded source, and nulls the same counts, in mode=summary', async () => {
        const res = await getHttpClient().user.get(`${PRERENDER_PATH}?mode=summary`);
        expect(res.status).to.equal(200);
        expect(res.body.warnings).to.deep.equal(['prerender-deployment-unavailable']);
        expect(res.body.summary.buckets.current).to.equal(null);
        expect(res.body.summary.buckets.fixed).to.equal(null);
      });

      it('serves the summary search to the same user: the failed lookup is an outage, not a denial', async () => {
        const res = await getHttpClient().user.get(
          `${PRERENDER_PATH}?mode=ai-summary-matches&aiSummaryContains=a`,
        );
        expect(res.status).to.equal(200);
        expect(res.body).to.include({ type: 'prerender', mode: 'ai-summary-matches' });
        expect(res.body.rowIds).to.be.an('array').that.is.not.empty;
      });

      it('still answers 400 for a malformed query, decided before any source is read', async () => {
        const res = await getHttpClient().user.get(`${PRERENDER_PATH}?limit=10`);
        expect(res.status).to.equal(400);
      });

      it('answers 404 for an opportunity that does not belong to the requested site', async () => {
        const res = await getHttpClient().admin.get(
          `/sites/${SITE_1_ID}/opportunity-views/${PRERENDER_ID}`,
        );
        expect(res.status).to.equal(404);
      });
    });
  });
}
