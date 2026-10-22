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
import { createRequire } from 'node:module';
import sinon from 'sinon';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';

import {
  BRAND_1_ID,
  ORG_1_ID,
  ORG_1_IMS_ORG_ID,
  ORG_2_ID,
  SITE_1_ID,
  SITE_2_ID,
} from '../seed-ids.js';
import { POSTGREST_WRITER_JWT } from '../postgrest-jwt.js';

const BUCKET = 'spacecat-it-test';
const MINIO_PORT = process.env.IT_MINIO_PORT || '9100';
const PREFIX = 'product_feedback/prompt_strategy/';
const PATH = (organizationId = ORG_1_ID, brandId = BRAND_1_ID) => (
  `/v2/orgs/${organizationId}/brands/${brandId}/prompt-strategy/recommendations/feedback`
);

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

/**
 * Integration tests for the Prompt Strategy card-dismissal feedback endpoint,
 * through the full middleware stack (auth, FACS, site access) into MinIO.
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function promptStrategyFeedbackTests(getHttpClient, resetData) {
  describe('POST /v2/orgs/:spaceCatId/brands/:brandId/prompt-strategy/recommendations/feedback', () => {
    const client = s3();
    const eventIds = new Set();

    const listObjects = async () => {
      const objects = [];
      let ContinuationToken;
      do {
        // eslint-disable-next-line no-await-in-loop
        const page = await client.send(new ListObjectsV2Command({
          Bucket: BUCKET, Prefix: PREFIX, ContinuationToken,
        }));
        objects.push(...(page.Contents || []));
        ContinuationToken = page.NextContinuationToken;
      } while (ContinuationToken);
      return objects.map(({ Key }) => Key);
    };
    const keysFor = async (eventId) => (await listObjects()).filter((key) => key.includes(eventId));
    const readRecord = async (eventId) => {
      const [key] = (await keysFor(eventId)).filter((k) => !k.startsWith(`${PREFIX}idempotency/`));
      expect(key, 'stored record').to.be.a('string');
      const object = await client.send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));
      return { key, record: JSON.parse(await object.Body.transformToString()) };
    };
    const submit = (changes = {}, persona = 'user', { organizationId, brandId } = {}) => {
      const body = {
        eventId: crypto.randomUUID(),
        action: 'dismiss',
        source: 'semrush',
        cardId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        promptCount: 12,
        reason: 'already_covered',
        note: 'We already track these topics in our library.',
        cardTitle: 'Own the trail-running conversation',
        priority: 0,
        group: 'Trail running topics',
        ...changes,
      };
      eventIds.add(body.eventId);
      return {
        eventId: body.eventId,
        request: getHttpClient()[persona].post(PATH(organizationId, brandId), body),
      };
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
      const ids = [...eventIds];
      const keys = (await listObjects()).filter((key) => ids.some((id) => key.includes(id)));
      await Promise.all(keys.map((Key) => client.send(
        new DeleteObjectCommand({ Bucket: BUCKET, Key }),
      )));
      eventIds.clear();
    });
    after(() => client.destroy());

    it('stores one dismissal record per card for an authorized viewer', async () => {
      const { eventId, request } = submit();
      const res = await request;

      expect(res.status).to.equal(202);
      expect(res.body.id).to.equal(eventId);
      const { key, record } = await readRecord(eventId);
      expect(key).to.match(new RegExp(`^${PREFIX}semrush/(free|paid)/\\d{4}-\\d{2}-\\d{2}/\\d+_${eventId}\\.json$`));
      expect(record).to.include({
        recordType: 'product_feedback',
        surface: 'prompt_strategy',
        feedbackScope: 'recommendation_dismissal',
        action: 'dismiss',
        source: 'semrush',
        cardId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        promptCount: 12,
        reason: 'already_covered',
        note: 'We already track these topics in our library.',
        cardTitle: 'Own the trail-running conversation',
        priority: 0,
        group: 'Trail running topics',
        id: eventId,
        organizationId: ORG_1_ID,
        siteId: SITE_1_ID,
        brandId: BRAND_1_ID,
      });
      expect(record.abv_id).to.match(/^abv_[a-f0-9]{12}$/);
      // The writer is identifiable by design (id, and email when resolvable).
      expect(record.submitter.userId).to.be.a('string').and.to.not.equal('');
    });

    it('stores a dismissal with neither reason nor note', async () => {
      const { eventId, request } = submit({
        source: 'gsc',
        cardId: 'gsc-brand_awareness',
        reason: undefined,
        note: undefined,
        cardTitle: undefined,
        priority: undefined,
        group: undefined,
      });
      expect((await request).status).to.equal(202);
      const { key, record } = await readRecord(eventId);
      expect(key).to.include(`${PREFIX}gsc/`);
      expect(record).to.not.have.property('reason');
      expect(record).to.not.have.property('note');
    });

    it('stores a retried dismissal once', async () => {
      const body = {
        eventId: crypto.randomUUID(),
        action: 'dismiss',
        source: 'citation_attempt',
        cardId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        promptCount: 4,
      };
      eventIds.add(body.eventId);
      const http = getHttpClient();
      expect((await http.user.post(PATH(), body)).status).to.equal(202);
      expect((await http.user.post(PATH(), body)).status).to.equal(202);
      const keys = await keysFor(body.eventId);
      // One record + one idempotency marker, even after the retry.
      expect(keys.filter((k) => !k.startsWith(`${PREFIX}idempotency/`))).to.have.lengthOf(1);
      expect(keys).to.have.lengthOf(2);
    });

    it('rejects a brand outside the route organization, storing nothing', async () => {
      // ORG_2 is a different org the caller isn't in, so the brand lookup there 404s.
      const otherOrg = submit({}, 'user', { organizationId: ORG_2_ID });
      expect((await otherOrg.request).status).to.equal(404);
      const unknownBrand = submit({}, 'user', { brandId: crypto.randomUUID() });
      expect((await unknownBrand.request).status).to.equal(404);
      const badBrand = submit({}, 'user', { brandId: 'bad' });
      expect((await badBrand.request).status).to.equal(400);
      expect(await keysFor(otherOrg.eventId)).to.have.lengthOf(0);
    });

    it('rejects a brand without a primary site, storing nothing', async () => {
      const brandId = crypto.randomUUID();
      await insertFixture('brands', {
        id: brandId,
        organization_id: ORG_1_ID,
        site_id: null,
        name: 'Pending Brand Without Site',
        status: 'pending',
        origin: 'human',
        updated_by: 'test',
      });
      const { eventId, request } = submit({}, 'user', { brandId });
      expect((await request).status).to.equal(404);
      expect(await keysFor(eventId)).to.have.lengthOf(0);
    });

    it('stores the card prompt texts, redacted and capped like the note', async () => {
      const { eventId, request } = submit({
        prompts: [
          { text: 'best espresso machine for beginners' },
          { text: 'Credential AKIAABCDEFGHIJKLMNOP worth tracking' },
          { text: `  ${'x'.repeat(1100)}  ` },
        ],
      });
      expect((await request).status).to.equal(202);
      const { record } = await readRecord(eventId);
      expect(record.prompts).to.have.lengthOf(3);
      expect(record.prompts[0]).to.deep.equal({ text: 'best espresso machine for beginners' });
      expect(record.prompts[1].text).to.contain('[[REDACTED:aws_access_key]]');
      expect(record.prompts[1].text).to.not.contain('AKIA');
      expect(record.prompts[2].text).to.have.lengthOf(1000);
    });

    it('rejects malformed prompt entries and oversized payloads, storing nothing', async () => {
      const badShape = submit({ prompts: [{ text: 'ok', extra: true }] });
      expect((await badShape.request).status).to.equal(400);
      const blankText = submit({ prompts: [{ text: '   ' }] });
      expect((await blankText.request).status).to.equal(400);
      const oversized = submit({
        prompts: Array.from({ length: 500 }, (_, i) => ({ text: `prompt ${i} ${'x'.repeat(2500)}` })),
      });
      expect((await oversized.request).status).to.equal(400);
      expect(await keysFor(badShape.eventId)).to.have.lengthOf(0);
      expect(await keysFor(oversized.eventId)).to.have.lengthOf(0);
    });

    it('rejects invalid input without storing anything', async () => {
      const badSource = submit({ source: 'other' });
      expect((await badSource.request).status).to.equal(400);
      const badReason = submit({ reason: 'no_reason' });
      expect((await badReason.request).status).to.equal(400);
      const badCount = submit({ promptCount: 0 });
      expect((await badCount.request).status).to.equal(400);
      const unknownField = submit({ unexpected: true });
      expect((await unknownField.request).status).to.equal(400);
      expect(await keysFor(badSource.eventId)).to.have.lengthOf(0);
    });

    describe('FACS brand-scoped feedback', () => {
      let sandbox;

      beforeEach(async () => {
        sandbox = sinon.createSandbox();
        // Stub the wrapper's client, which may differ from the top-level version.
        const require = createRequire(import.meta.resolve('@adobe-aem-sites/spacecat-shared-http-utils'));
        const { default: LaunchDarklyClient } = await import(
          require.resolve('@adobe-aem-sites/spacecat-shared-launchdarkly-client')
        );
        sandbox.stub(LaunchDarklyClient, 'createFrom').returns({
          init: async () => {},
          isFlagEnabledForIMSOrg: async () => true,
        });
        sandbox.stub(process.env, 'FACS_EXCEPTION_INTERNAL_ORGS').value('');
      });

      afterEach(() => sandbox.restore());

      const otherBrandId = crypto.randomUUID();
      const grantBrand1Only = async () => {
        await insertFixture('brands', {
          id: otherBrandId,
          organization_id: ORG_1_ID,
          site_id: SITE_2_ID,
          name: 'Other Fixture Brand',
          status: 'active',
          origin: 'human',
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
      };

      it('denies feedback for a brand the caller holds no grant on, storing nothing', async () => {
        await grantBrand1Only();
        const { eventId, request } = submit({}, 'user', { brandId: otherBrandId });
        expect((await request).status).to.equal(403);
        expect(await keysFor(eventId)).to.have.lengthOf(0);
      });

      it('allows feedback for the granted brand', async () => {
        await grantBrand1Only();
        const { eventId, request } = submit();
        expect((await request).status).to.equal(202);
        expect((await readRecord(eventId)).record.brandId).to.equal(BRAND_1_ID);
      });

      it('preserves the admin bypass without a per-brand grant', async () => {
        const { request } = submit({}, 'admin');
        expect((await request).status).to.equal(202);
      });
    });
  });
}
