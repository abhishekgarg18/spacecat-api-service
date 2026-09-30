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
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import sinon from 'sinon';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

import {
  BRAND_1_ID,
  MARKET_SITE_1_ID,
  ORG_1_ID,
  ORG_1_IMS_ORG_ID,
  SITE_1_ID,
  SITE_2_ID,
  SITE_3_ID,
} from '../seed-ids.js';
import { POSTGREST_WRITER_JWT } from '../postgrest-jwt.js';

const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PATH = (siteId) => `/sites/${siteId}/llmo/overview/recommendations/feedback`;

function s3() {
  return new S3Client({
    region: 'us-east-1',
    endpoint: `http://localhost:${MINIO_PORT}`,
    forcePathStyle: true,
    credentials: {
      accessKeyId: 'minioadmin',
      secretAccessKey: 'minioadmin',
    },
  });
}

const recommendation = {
  id: 'recommendation-it-1',
  title: 'Expand coverage for high-volume topics',
  description: 'Add prompts for topics with strong search demand.',
  impactMetrics: [
    { value: '12', label: 'suggested prompts' },
    { value: '45K', label: 'monthly search volume' },
  ],
  recommendedAction: 'Review and add the suggested prompts.',
  destination: '/org/example/insights/prompt-research',
};

export default function overviewFeedbackTests(getHttpClient, resetData, options = {}) {
  describe('Overview recommendation feedback and dismissal state', () => {
    const client = s3();
    const eventIds = new Set();
    const ownedKeys = new Set();
    const prefix = `product_feedback/overview/dismissal_state/${ORG_1_ID}/${SITE_1_ID}/${BRAND_1_ID}/`;
    const stateKey = (id, source = 'prompt_strategy', brandId = BRAND_1_ID, siteId = SITE_1_ID) => (
      `product_feedback/overview/dismissal_state/${ORG_1_ID}/${siteId}/${brandId}/${source}/${createHash('sha256').update(id).digest('hex')}.json`
    );
    const readRecord = async (Key) => {
      const object = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key }));
      return JSON.parse(await object.Body.transformToString());
    };
    const listObjects = async (Prefix) => {
      const objects = [];
      let ContinuationToken;
      do {
        // eslint-disable-next-line no-await-in-loop
        const page = await client.send(new ListObjectsV2Command({
          Bucket: BUCKET, Prefix, ContinuationToken,
        }));
        objects.push(...(page.Contents || []));
        ContinuationToken = page.NextContinuationToken;
      } while (ContinuationToken);
      return objects;
    };
    const dismissalsPath = (siteId = SITE_1_ID, brandId = BRAND_1_ID) => (
      `/sites/${siteId}/llmo/overview/recommendations/dismissals?brandId=${brandId}`
    );
    const submit = (changes = {}, persona = 'user', siteId = SITE_1_ID) => {
      const body = {
        eventId: crypto.randomUUID(),
        brandId: BRAND_1_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        recommendation,
        ...changes,
      };
      eventIds.add(body.eventId);
      ownedKeys.add(`product_feedback/overview/idempotency/${body.eventId}.json`);
      ownedKeys.add(stateKey(body.recommendation.id, body.source, body.brandId, siteId));
      return getHttpClient()[persona].post(PATH(siteId), body);
    };
    const putMarker = async (id, overrides = {}, key = stateKey(id)) => {
      ownedKeys.add(key);
      await client.send(new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        ContentType: 'application/json',
        Body: JSON.stringify({
          schemaVersion: 1,
          organizationId: ORG_1_ID,
          siteId: SITE_1_ID,
          brandId: BRAND_1_ID,
          source: 'prompt_strategy',
          recommendationId: id,
          dismissedAt: '2026-09-30T12:00:00.000Z',
          dismissedByAbvId: 'abv_123456abcdef',
          ...overrides,
        }),
      }));
    };
    const insertFixture = async (table, record) => {
      const response = await fetch(`${process.env.POSTGREST_URL}/${table}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          Authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
        },
        body: JSON.stringify(record),
      });
      expect(response.ok, await response.text()).to.equal(true);
    };

    beforeEach(() => resetData());
    afterEach(async () => {
      const events = await listObjects('product_feedback/overview/recommendation/');
      events.filter(({ Key }) => eventIds.has(Key.match(/_([^/]+)\.json$/)?.[1]))
        .forEach(({ Key }) => ownedKeys.add(Key));
      const keys = [...ownedKeys];
      for (let offset = 0; offset < keys.length; offset += 50) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(keys.slice(offset, offset + 50).map((Key) => client.send(
          new DeleteObjectCommand({ Bucket: BUCKET, Key }),
        )));
      }
      eventIds.clear();
      ownedKeys.clear();
    });
    after(() => client.destroy());

    it('stores an Overview dismissal for an authorized viewer', async () => {
      const eventId = crypto.randomUUID();
      const http = getHttpClient();
      const res = await submit({
        eventId,
        brandId: BRAND_1_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        reason: 'not_relevant',
        note: 'This does not match our current priorities.',
        recommendation,
      });

      expect(res.status).to.equal(202);
      expect(res.body.id).to.equal(eventId);

      const listed = await s3().send(new ListObjectsV2Command({
        Bucket: BUCKET,
        Prefix: 'product_feedback/overview/',
      }));
      const key = listed.Contents?.find((item) => item.Key?.endsWith(`_${eventId}.json`))?.Key;
      expect(key).to.be.a('string');
      const markerKey = `product_feedback/overview/idempotency/${eventId}.json`;
      ownedKeys.add(key);
      ownedKeys.add(markerKey);
      const object = await s3().send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      const record = JSON.parse(await object.Body.transformToString());
      expect(record).to.deep.include({
        recordType: 'product_feedback',
        surface: 'overview',
        feedbackScope: 'recommendation',
        action: 'dismiss',
        source: 'prompt_strategy',
        reason: 'not_relevant',
        siteId: SITE_1_ID,
        brandId: BRAND_1_ID,
        recommendation,
      });
      expect(record.abv_id).to.match(/^abv_[a-f0-9]{12}$/);
      expect(await readRecord(stateKey(recommendation.id))).to.deep.equal({
        schemaVersion: 1,
        organizationId: ORG_1_ID,
        siteId: SITE_1_ID,
        brandId: BRAND_1_ID,
        source: 'prompt_strategy',
        recommendationId: recommendation.id,
        dismissedAt: record.timestamp,
        dismissedByAbvId: record.abv_id,
      });
      const read = await http.enterpriseUser.get(dismissalsPath());
      expect(read.status).to.equal(200);
      expect(read.headers.get('cache-control')).to.equal('private, no-store');
      expect(read.body).to.deep.equal({
        dismissals: {
          prompt_strategy: [recommendation.id], brand_claim: [], opportunity: [],
        },
      });
    });

    it('rejects a site outside the caller organization', async () => {
      const http = getHttpClient();
      const res = await http.user.post(PATH(SITE_3_ID), {
        eventId: crypto.randomUUID(),
        brandId: BRAND_1_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        recommendation,
      });

      expect(res.status).to.equal(403);
    });

    it('rejects a malformed recommendation snapshot', async () => {
      const http = getHttpClient();
      const res = await http.user.post(PATH(SITE_1_ID), {
        eventId: crypto.randomUUID(),
        brandId: BRAND_1_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        recommendation: {
          ...recommendation,
          destination: 'https://external.example.com',
        },
      });

      expect(res.status).to.equal(400);
    });

    it('preserves one immutable event and marker on repeated and concurrent same-event submissions', async () => {
      const eventId = crypto.randomUUID();
      const responses = await Promise.all(Array.from({ length: 8 }, () => submit({ eventId })));
      expect(responses.map(({ status }) => status)).to.deep.equal(Array(8).fill(202));
      const markerKey = `product_feedback/overview/idempotency/${eventId}.json`;
      const original = await readRecord(markerKey);
      const eventObjects = (await listObjects('product_feedback/overview/recommendation/'))
        .filter(({ Key }) => Key.endsWith(`_${eventId}.json`));
      expect(eventObjects).to.have.length(1);
      expect(await readRecord(eventObjects[0].Key)).to.deep.equal(original);
      const state = await readRecord(stateKey(recommendation.id));
      expect(state.dismissedAt).to.equal(original.timestamp);
      const retry = await submit({
        eventId,
        reason: 'other',
        note: 'This retry must not replace the first snapshot.',
        recommendation: { ...recommendation, title: 'Changed retry title' },
      });
      expect(retry.status).to.equal(202);
      expect(await readRecord(eventObjects[0].Key)).to.deep.equal(original);
      expect(await readRecord(stateKey(recommendation.id))).to.deep.equal(state);
      expect(await listObjects(prefix)).to.have.length(1);
    });

    it('preserves the first marker across new dismissal events from another viewer', async () => {
      expect((await submit()).status).to.equal(202);
      const original = await readRecord(stateKey(recommendation.id));
      expect((await submit({ reason: 'other' }, 'enterpriseUser')).status).to.equal(202);
      expect(await readRecord(stateKey(recommendation.id))).to.deep.equal(original);
      const events = (await listObjects('product_feedback/overview/recommendation/'))
        .filter(({ Key }) => [...eventIds].some((id) => Key.endsWith(`_${id}.json`)));
      expect(events).to.have.length(2);
      expect((await readRecord(events[0].Key)).abv_id)
        .not.to.equal((await readRecord(events[1].Key)).abv_id);
    });

    it('heals event-success/marker-failure over the real HTTP and MinIO path', async () => {
      const eventId = crypto.randomUUID();
      await options.withMarkerWriteFailure(stateKey(recommendation.id), async () => {
        const failed = await submit({ eventId, reason: 'not_relevant', note: 'Original note' });
        expect(failed.status).to.equal(500);
        expect(await listObjects(prefix)).to.have.length(0);
        const events = (await listObjects('product_feedback/overview/recommendation/'))
          .filter(({ Key }) => Key.endsWith(`_${eventId}.json`));
        expect(events).to.have.length(1);
        const original = await readRecord(events[0].Key);
        expect((await submit({ eventId, reason: 'other', note: 'Changed retry' })).status)
          .to.equal(202);
        expect(await readRecord(events[0].Key)).to.deep.equal(original);
        const state = await readRecord(stateKey(recommendation.id));
        expect(state.dismissedAt).to.equal(original.timestamp);
        expect(state.dismissedByAbvId).to.equal(original.abv_id);
      });
    });

    it('reads more than 1000 valid markers without truncation', async function pagination() {
      this.timeout(60_000);
      const ids = Array.from({ length: 1001 }, (_, index) => `pagination-${index}`);
      for (let offset = 0; offset < ids.length; offset += 50) {
        // eslint-disable-next-line no-await-in-loop
        await Promise.all(ids.slice(offset, offset + 50).map((id) => putMarker(id)));
      }
      const result = await getHttpClient().user.get(dismissalsPath());
      expect(result.status).to.equal(200);
      expect(result.body.dismissals.prompt_strategy).to.deep.equal(ids.sort());
    });

    it('rejects malformed marker envelopes and isolates source, site, and brand prefixes', async () => {
      const otherBrandId = crypto.randomUUID();
      await putMarker('valid');
      await putMarker('valid', { source: 'brand_claim' }, stateKey('valid', 'brand_claim'));
      await putMarker('bad-site', { siteId: SITE_3_ID });
      await putMarker('bad-brand', { brandId: otherBrandId });
      await putMarker('bad-org', { organizationId: otherBrandId });
      await putMarker('bad-source', { source: 'opportunity' });
      await putMarker('bad-hash', {}, stateKey('different-id'));
      await putMarker(
        'other-brand',
        { brandId: otherBrandId },
        stateKey('other-brand', 'prompt_strategy', otherBrandId),
      );
      await putMarker(
        'other-site',
        { siteId: SITE_2_ID },
        stateKey('other-site', 'prompt_strategy', BRAND_1_ID, SITE_2_ID),
      );
      const malformedKey = stateKey('malformed-json');
      ownedKeys.add(malformedKey);
      await client.send(new PutObjectCommand({
        Bucket: BUCKET, Key: malformedKey, Body: '{invalid-json',
      }));
      const result = await getHttpClient().user.get(dismissalsPath());
      expect(result.status).to.equal(200);
      expect(result.body).to.deep.equal({
        dismissals: { prompt_strategy: ['valid'], brand_claim: ['valid'], opportunity: [] },
      });
    });

    it('enforces site and brand ownership for reads and writes and validates query UUIDs', async () => {
      const http = getHttpClient();
      expect((await http.user.get(dismissalsPath(SITE_3_ID))).status).to.equal(403);
      expect((await http.user.get(dismissalsPath(SITE_2_ID))).status).to.equal(400);
      expect((await http.user.get(dismissalsPath(SITE_1_ID, crypto.randomUUID()))).status)
        .to.equal(404);
      const outsideOrgBrand = 'ac000000-b000-4000-8000-000000000001';
      expect((await http.user.get(dismissalsPath(SITE_1_ID, outsideOrgBrand))).status)
        .to.equal(404);
      expect((await submit({ brandId: outsideOrgBrand })).status).to.equal(404);
      expect((await submit({}, 'user', SITE_2_ID)).status).to.equal(400);
      expect((await http.user.get(dismissalsPath(SITE_1_ID, 'bad'))).status).to.equal(400);
      expect((await http.user.get(dismissalsPath('bad'))).status).to.equal(400);
      expect((await http.user.get(`/sites/${SITE_1_ID}/llmo/overview/recommendations/dismissals`))
        .status).to.equal(400);
    });

    it('accepts linked sites while keeping each brand/site dismissal index separate', async () => {
      const otherBrandId = crypto.randomUUID();
      await insertFixture('brands', {
        id: otherBrandId,
        organization_id: ORG_1_ID,
        site_id: SITE_2_ID,
        name: 'Second Fixture Brand',
        status: 'active',
        origin: 'human',
        updated_by: 'test',
      });
      await insertFixture('brand_sites', {
        organization_id: ORG_1_ID,
        brand_id: BRAND_1_ID,
        site_id: SITE_2_ID,
        paths: ['/'],
        updated_by: 'test',
      });
      expect((await submit()).status).to.equal(202);
      const http = getHttpClient();
      expect((await http.user.get(dismissalsPath(SITE_2_ID))).body.dismissals.prompt_strategy)
        .to.deep.equal([]);
      expect((await submit({}, 'user', SITE_2_ID)).status).to.equal(202);
      expect((await http.user.get(dismissalsPath(SITE_2_ID))).body.dismissals.prompt_strategy)
        .to.deep.equal([recommendation.id]);
      expect((await http.user.get(dismissalsPath(SITE_2_ID, otherBrandId)))
        .body.dismissals.prompt_strategy).to.deep.equal([]);
    });

    describe('FACS brand-scoped dismissals', () => {
      let sandbox;

      beforeEach(async () => {
        sandbox = sinon.createSandbox();
        // Stub the wrapper's client, which may differ from the top-level version.
        const require = createRequire(import.meta.resolve('@adobe/spacecat-shared-http-utils'));
        const { default: LaunchDarklyClient } = await import(
          require.resolve('@adobe/spacecat-shared-launchdarkly-client')
        );
        sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
          isFlagEnabledForIMSOrg: async () => true,
        });
        sandbox.stub(process.env, 'FACS_EXCEPTION_INTERNAL_ORGS').value('');
      });

      afterEach(() => sandbox.restore());

      it('denies GET and POST for another linked brand while allowing the granted brand', async () => {
        const otherBrandId = crypto.randomUUID();
        await insertFixture('brands', {
          id: otherBrandId,
          organization_id: ORG_1_ID,
          site_id: SITE_2_ID,
          name: 'Other Fixture Brand',
          status: 'active',
          origin: 'human',
          updated_by: 'test',
        });
        await insertFixture('brand_sites', {
          organization_id: ORG_1_ID,
          brand_id: otherBrandId,
          site_id: SITE_1_ID,
          paths: ['/'],
          updated_by: 'test',
        });
        await insertFixture('facs_access_mappings', {
          subject_type: 'user',
          subject_id: 'test-user@example.com',
          resource_type: 'brand',
          resource_id: BRAND_1_ID,
          ims_org_id: ORG_1_IMS_ORG_ID,
          product: 'LLMO',
          granted_capabilities: ['llmo/can_view'],
          created_by: 'test',
        });

        const http = getHttpClient();
        expect((await http.user.get(dismissalsPath(SITE_1_ID, otherBrandId))).status)
          .to.equal(403);
        expect((await submit({ brandId: otherBrandId })).status).to.equal(403);
        const trailingSlashPath = dismissalsPath(SITE_1_ID, otherBrandId)
          .replace('/dismissals?', '/dismissals/?');
        expect((await http.user.get(trailingSlashPath)).status).to.equal(403);
        expect((await http.user.post(`${PATH(SITE_1_ID)}/`, {
          eventId: crypto.randomUUID(),
          brandId: otherBrandId,
          action: 'dismiss',
          source: 'prompt_strategy',
          recommendation,
        })).status).to.equal(403);
        expect(await listObjects('product_feedback/overview/dismissal_state/')).to.have.length(0);

        expect((await submit()).status).to.equal(202);
        const allowed = await http.user.get(dismissalsPath());
        expect(allowed.status).to.equal(200);
        expect(allowed.body.dismissals.prompt_strategy).to.deep.equal([recommendation.id]);
      });

      it('denies a backend-only Serenity market mirror for the granted brand', async () => {
        await insertFixture('facs_access_mappings', {
          subject_type: 'user',
          subject_id: 'test-user@example.com',
          resource_type: 'brand',
          resource_id: BRAND_1_ID,
          ims_org_id: ORG_1_IMS_ORG_ID,
          product: 'LLMO',
          granted_capabilities: ['llmo/can_view'],
          created_by: 'test',
        });

        const http = getHttpClient();
        expect((await http.user.get(dismissalsPath(MARKET_SITE_1_ID))).status).to.equal(403);
        expect((await submit({}, 'user', MARKET_SITE_1_ID)).status).to.equal(403);
        expect(await listObjects('product_feedback/overview/dismissal_state/')).to.have.length(0);
      });

      it('preserves the admin bypass without a per-brand grant', async () => {
        expect((await submit({}, 'admin')).status).to.equal(202);
        expect((await getHttpClient().admin.get(dismissalsPath())).status).to.equal(200);
      });
    });
  });
}
