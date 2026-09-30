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

import { createHash, createHmac } from 'node:crypto';
import { internalServerError, ok } from '@adobe/spacecat-shared-http-utils';
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

describe('handleOverviewRecommendationFeedback', () => {
  const EVENT_ID = '11111111-1111-4111-8111-111111111111';
  const BRAND_ID = '22222222-2222-4222-8222-222222222222';
  const ORG_ID = '33333333-3333-4333-8333-333333333333';
  const SITE_ID = '44444444-4444-4444-8444-444444444444';

  let handleOverviewRecommendationFeedback;
  let handleOverviewRecommendationDismissals;
  let sandbox;
  let s3Send;
  let getBrandById;
  let brandBelongsToSite;
  let context;
  let site;

  const httpUtils = {
    accepted: (body) => ({ status: 202, json: async () => body }),
    badRequest: (message) => ({ status: 400, json: async () => ({ message }) }),
    notFound: (message) => ({ status: 404, json: async () => ({ message }) }),
    internalServerError,
    ok,
    createResponse: (body, status) => ({ status, json: async () => body }),
  };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    s3Send = sandbox.stub().resolves({});
    getBrandById = sandbox.stub().resolves({
      id: BRAND_ID,
      name: 'Sample Brand',
      baseSiteId: SITE_ID,
      siteIds: [SITE_ID],
    });
    brandBelongsToSite = sandbox.stub().callsFake((brand, siteId) => (
      brand?.baseSiteId === siteId
      || (Array.isArray(brand?.siteIds) && brand.siteIds.includes(siteId))
    ));

    const mod = await esmock('../../../src/controllers/llmo/overview-feedback.js', {
      '@adobe/spacecat-shared-http-utils': httpUtils,
      '../../../src/support/brands-storage.js': { brandBelongsToSite, getBrandById },
    });
    handleOverviewRecommendationFeedback = mod.handleOverviewRecommendationFeedback;
    handleOverviewRecommendationDismissals = mod.handleOverviewRecommendationDismissals;

    site = {
      getId: () => SITE_ID,
      getOrganizationId: () => ORG_ID,
    };
    context = {
      request: { url: `https://example.com/dismissals?brandId=${BRAND_ID}` },
      data: {
        eventId: EVENT_ID,
        brandId: BRAND_ID,
        action: 'dismiss',
        source: 'prompt_strategy',
        reason: 'not_relevant',
        note: 'This recommendation is not relevant to our current goals.',
        recommendation: {
          id: 'recommendation-1',
          title: 'Expand coverage for high-volume topics',
          description: 'Add prompts for topics with strong search demand.',
          impactMetrics: [
            { value: '12', label: 'suggested prompts' },
            { value: '45K', label: 'monthly search volume' },
          ],
          recommendedAction: 'Review and add the suggested prompts.',
          destination: `/org/${ORG_ID}/insights/prompt-research?siteId=${SITE_ID}`,
        },
      },
      dataAccess: {
        Organization: {
          findById: sandbox.stub().resolves({
            getName: () => 'Sample Customer',
            getImsOrgId: () => 'ABC@AdobeOrg',
          }),
        },
        Entitlement: {
          findByOrganizationIdAndProductCode: sandbox.stub().resolves({
            getTier: () => 'PAID',
          }),
        },
        services: {
          postgrestClient: { from: sandbox.stub() },
        },
      },
      attributes: {
        authInfo: {
          getProfile: () => ({
            user_id: 'user-123@AdobeID',
            email: 'user-123@AdobeID',
            sub: 'user-123@AdobeID',
          }),
        },
      },
      env: {
        ABV_LEARNING_DATA_BUCKET: 'learning-bucket',
        ABV_ID_HASH_SALT: 'shared-secret',
      },
      log: {
        info: sandbox.stub(),
        warn: sandbox.stub(),
        error: sandbox.stub(),
      },
      s3: {
        s3Client: { send: s3Send },
        PutObjectCommand: function PutObjectCommand(input) {
          this.input = input;
          this.type = 'put';
        },
        GetObjectCommand: function GetObjectCommand(input) {
          this.input = input;
          this.type = 'get';
        },
        ListObjectsV2Command: function ListObjectsV2Command(input) {
          this.input = input;
          this.type = 'list';
        },
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('writes an encrypted, contextual Overview dismissal record', async () => {
    const result = await handleOverviewRecommendationFeedback(context, site);

    expect(result.status).to.equal(202);
    expect(s3Send).to.have.been.calledThrice;
    expect(s3Send.firstCall.args[0].input.Key).to.equal(
      `product_feedback/overview/idempotency/${EVENT_ID}.json`,
    );
    const command = s3Send.secondCall.args[0];
    expect(command.input).to.include({
      Bucket: 'learning-bucket',
      ContentType: 'application/json',
      ServerSideEncryption: 'AES256',
      IfNoneMatch: '*',
    });
    expect(command.input.Key).to.match(
      new RegExp(`^product_feedback/overview/recommendation/dismiss/prompt_strategy/paid/\\d{4}-\\d{2}-\\d{2}/\\d{17}_${EVENT_ID}\\.json$`),
    );
    const record = JSON.parse(command.input.Body);
    expect(record).to.deep.include({
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'overview',
      feedbackScope: 'recommendation',
      action: 'dismiss',
      source: 'prompt_strategy',
      reason: 'not_relevant',
      note: 'This recommendation is not relevant to our current goals.',
      organizationId: ORG_ID,
      customerName: 'Sample Customer',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Sample Brand',
      tier: 'paid',
      recommendation: context.data.recommendation,
    });
    expect(record.abv_id).to.equal(`abv_${createHmac('sha256', 'shared-secret')
      .update('user-123@AdobeID')
      .digest('hex')
      .slice(0, 12)}`);
    const markerCommand = s3Send.thirdCall.args[0];
    const marker = JSON.parse(markerCommand.input.Body);
    expect(markerCommand.input).to.include({
      IfNoneMatch: '*',
      ServerSideEncryption: 'AES256',
      ContentType: 'application/json',
    });
    expect(markerCommand.input.Key).to.equal(
      `product_feedback/overview/dismissal_state/${ORG_ID}/${SITE_ID}/${BRAND_ID}/prompt_strategy/${createHash('sha256').update(record.recommendation.id).digest('hex')}.json`,
    );
    expect(marker).to.deep.equal({
      schemaVersion: 1,
      organizationId: ORG_ID,
      siteId: SITE_ID,
      brandId: BRAND_ID,
      source: record.source,
      recommendationId: record.recommendation.id,
      dismissedAt: record.timestamp,
      dismissedByAbvId: record.abv_id,
    });
  });

  it('accepts a dismissal without an optional reason or note', async () => {
    const result = await handleOverviewRecommendationFeedback({
      ...context,
      data: {
        ...context.data,
        reason: undefined,
        note: undefined,
      },
    }, site);

    expect(result.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    expect(record).not.to.have.property('reason');
    expect(record).not.to.have.property('note');
  });

  it('redacts secrets from the note and recommendation snapshot', async () => {
    const result = await handleOverviewRecommendationFeedback({
      ...context,
      data: {
        ...context.data,
        note: `Token Bearer ${'a'.repeat(20)}`,
        recommendation: {
          ...context.data.recommendation,
          description: 'Credential AKIAABCDEFGHIJKLMNOP',
        },
      },
    }, site);

    expect(result.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    expect(record.note).to.contain('[[REDACTED:bearer_token]]');
    expect(record.recommendation.description).to.contain('[[REDACTED:aws_access_key]]');
    expect(context.log.info).to.have.been.calledWithMatch('overview_feedback.scrub_hit_total');
  });

  it('rejects invalid request-level fields before writing', async () => {
    const invalidRequests = [
      { ...context.data, eventId: 'bad' },
      { ...context.data, brandId: 'bad' },
      { ...context.data, action: 'hide' },
      { ...context.data, source: 'other' },
      { ...context.data, reason: 'no_reason' },
      { ...context.data, note: 42 },
      { ...context.data, unexpected: true },
    ];

    const results = await Promise.all(invalidRequests.map((data) => (
      handleOverviewRecommendationFeedback({ ...context, data }, site)
    )));

    expect(results.map((result) => result.status)).to.deep.equal([
      400, 400, 400, 400, 400, 400, 400,
    ]);
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects an overlong note', async () => {
    const result = await handleOverviewRecommendationFeedback({
      ...context,
      data: { ...context.data, note: 'x'.repeat(501) },
    }, site);

    expect(result.status).to.equal(413);
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects malformed or unbounded recommendation snapshots', async () => {
    const invalidSnapshots = [
      null,
      { ...context.data.recommendation, id: '' },
      { ...context.data.recommendation, title: 'x'.repeat(4001) },
      { ...context.data.recommendation, description: 42 },
      { ...context.data.recommendation, impactMetrics: 'not-an-array' },
      {
        ...context.data.recommendation,
        impactMetrics: Array.from({ length: 9 }, () => ({ value: '1', label: 'metric' })),
      },
      {
        ...context.data.recommendation,
        impactMetrics: [{ value: '1', label: '' }],
      },
      { ...context.data.recommendation, recommendedAction: '' },
      { ...context.data.recommendation, destination: 'https://example.com' },
      { ...context.data.recommendation, destination: '//example.com/path' },
      { ...context.data.recommendation, unexpected: true },
    ];

    const results = await Promise.all(invalidSnapshots.map((recommendation) => (
      handleOverviewRecommendationFeedback({
        ...context,
        data: { ...context.data, recommendation },
      }, site)
    )));

    expect(results.every((result) => result.status === 400)).to.be.true;
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects a brand that is missing or not linked to the site', async () => {
    getBrandById.onFirstCall().resolves(null);
    getBrandById.onSecondCall().resolves({
      id: BRAND_ID,
      name: 'Sample Brand',
      baseSiteId: '55555555-5555-4555-8555-555555555555',
      siteIds: [],
    });

    const missing = await handleOverviewRecommendationFeedback(context, site);
    const unlinked = await handleOverviewRecommendationFeedback(context, site);

    expect(missing.status).to.equal(404);
    expect(unlinked.status).to.equal(400);
    expect(s3Send).not.to.have.been.called;
  });

  it('fails closed when shared storage configuration is missing', async () => {
    const result = await handleOverviewRecommendationFeedback({
      ...context,
      env: { ...context.env, ABV_ID_HASH_SALT: undefined },
    }, site);

    expect(result.status).to.equal(500);
    expect(s3Send).not.to.have.been.called;
  });

  it('fails closed with a standard error when PostgREST brand lookup is unavailable', async () => {
    const message = 'Overview feedback is temporarily unavailable';
    await Promise.all([undefined, {}].map(async (postgrestClient) => {
      const result = await handleOverviewRecommendationFeedback({
        ...context,
        dataAccess: {
          ...context.dataAccess,
          services: { postgrestClient },
        },
      }, site);

      expect(result.status).to.equal(500);
      expect(result.headers.get('x-error')).to.equal(message);
      expect((await result.json()).message).to.equal(message);
    }));

    expect(context.log.error).to.have.been.calledWith(
      'Overview feedback requires PostgREST brand lookup',
    );
    expect(getBrandById).not.to.have.been.called;
    expect(s3Send).not.to.have.been.called;
  });

  it('returns a generic error when the S3 write fails', async () => {
    s3Send.rejects(new Error('secret bucket detail'));

    const result = await handleOverviewRecommendationFeedback(context, site);

    expect(result.status).to.equal(500);
    expect((await result.json()).message).to.equal('Unable to submit Overview feedback');
  });

  it('treats the same event id and recommendation identity as an idempotent retry', async () => {
    const markerRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'overview',
      feedbackScope: 'recommendation',
      action: 'dismiss',
      source: 'prompt_strategy',
      id: EVENT_ID,
      timestamp: '2026-09-15T23:59:59.000Z',
      recommendation: context.data.recommendation,
      abv_id: `abv_${createHmac('sha256', 'shared-secret')
        .update('user-123@AdobeID')
        .digest('hex')
        .slice(0, 12)}`,
      organizationId: ORG_ID,
      customerName: 'Sample Customer',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Sample Brand',
      tier: 'paid',
    };
    s3Send.callsFake((command) => {
      if (command.type === 'put' && command.input.Key.includes('/idempotency/')) {
        const error = new Error('already exists');
        error.name = 'PreconditionFailed';
        return Promise.reject(error);
      }
      if (command.type === 'get') {
        return Promise.resolve({
          Body: {
            transformToString: () => Promise.resolve(JSON.stringify(markerRecord)),
          },
        });
      }
      return Promise.resolve({});
    });

    const result = await handleOverviewRecommendationFeedback(context, site);

    expect(result.status).to.equal(202);
    expect(s3Send.thirdCall.args[0].input.Key).to.equal(
      `product_feedback/overview/recommendation/dismiss/prompt_strategy/paid/2026-09-15/20260915235959000_${EVENT_ID}.json`,
    );
  });

  it('heals marker failure after an event write, including the event-already-exists path', async () => {
    const objects = new Map();
    let failMarker = true;
    s3Send.callsFake(async (command) => {
      const { Key: key, Body: body } = command.input;
      if (command.type === 'get') {
        return { Body: { transformToString: async () => objects.get(key) } };
      }
      if (key.includes('/dismissal_state/') && failMarker) {
        failMarker = false;
        throw new Error('marker write failed');
      }
      if (objects.has(key)) {
        throw Object.assign(new Error('exists'), { name: 'PreconditionFailed' });
      }
      objects.set(key, body);
      return {};
    });
    const first = await handleOverviewRecommendationFeedback(context, site);
    expect(first.status).to.equal(500);
    expect(objects.size).to.equal(2);
    const event = [...objects.entries()].find(([key]) => key.includes('/recommendation/'))[1];
    const retry = await handleOverviewRecommendationFeedback({
      ...context,
      data: { ...context.data, note: 'A changed retry note', reason: 'other' },
    }, site);
    expect(retry.status).to.equal(202);
    expect(objects.size).to.equal(3);
    expect([...objects.entries()].find(([key]) => key.includes('/recommendation/'))[1])
      .to.equal(event);
    const marker = JSON.parse([...objects.entries()]
      .find(([key]) => key.includes('/dismissal_state/'))[1]);
    expect(marker.dismissedAt).to.equal(JSON.parse(event).timestamp);
    expect(marker.dismissedByAbvId).to.equal(JSON.parse(event).abv_id);
    expect(context.log.error).to.have.been.calledWithMatch('Failed to materialize Overview');
  });

  it('treats an existing operational marker as success without overwriting it', async () => {
    s3Send.callsFake(async (command) => {
      if (command.input.Key.includes('/dismissal_state/')) {
        throw Object.assign(new Error('exists'), { $metadata: { httpStatusCode: 412 } });
      }
      return {};
    });
    expect((await handleOverviewRecommendationFeedback(context, site)).status).to.equal(202);
    expect(s3Send.thirdCall.args[0].input.IfNoneMatch).to.equal('*');
  });

  it('does not materialize a dismissal when the event write fails', async () => {
    s3Send.onSecondCall().rejects(new Error('event write failed'));
    expect((await handleOverviewRecommendationFeedback(context, site)).status).to.equal(500);
    expect(s3Send).to.have.been.calledTwice;
  });

  describe('dismissal reads', () => {
    const prefix = `product_feedback/overview/dismissal_state/${ORG_ID}/${SITE_ID}/${BRAND_ID}/`;
    const markerKey = (marker) => `${prefix}${marker.source}/${createHash('sha256')
      .update(marker.recommendationId).digest('hex')}.json`;
    const markerRecord = (overrides = {}) => ({
      schemaVersion: 1,
      organizationId: ORG_ID,
      siteId: SITE_ID,
      brandId: BRAND_ID,
      source: 'prompt_strategy',
      recommendationId: 'recommendation-1',
      dismissedAt: '2026-09-30T12:00:00.000Z',
      dismissedByAbvId: 'abv_123456abcdef',
      ...overrides,
    });

    it('returns all empty source arrays without needing a feedback salt or caller identity', async () => {
      const result = await handleOverviewRecommendationDismissals({
        ...context,
        attributes: {},
        env: { ABV_LEARNING_DATA_BUCKET: 'learning-bucket' },
      }, site);
      expect(result.status).to.equal(200);
      expect(result.headers.get('cache-control')).to.equal('private, no-store');
      expect(await result.json()).to.deep.equal({
        dismissals: { prompt_strategy: [], brand_claim: [], opportunity: [] },
      });
      expect(s3Send.firstCall.args[0].input.Prefix).to.equal(prefix);
    });

    it('reads every listing page and groups and deduplicates valid markers', async () => {
      const markers = ['prompt_strategy', 'brand_claim', 'opportunity']
        .map((source) => markerRecord({ source }));
      const bodies = new Map(markers.map((marker) => [markerKey(marker), JSON.stringify(marker)]));
      s3Send.callsFake(async (command) => {
        if (command.type === 'get') {
          return { Body: { transformToString: async () => bodies.get(command.input.Key) } };
        }
        return command.input.ContinuationToken ? {
          Contents: markers.map((marker) => ({ Key: markerKey(marker) })),
          IsTruncated: false,
        } : {
          Contents: [{ Key: markerKey(markers[0]) }],
          IsTruncated: true,
          NextContinuationToken: 'next-page',
        };
      });
      const result = await handleOverviewRecommendationDismissals(context, site);
      expect(await result.json()).to.deep.equal({
        dismissals: {
          prompt_strategy: ['recommendation-1'],
          brand_claim: ['recommendation-1'],
          opportunity: ['recommendation-1'],
        },
      });
      const lists = s3Send.getCalls().filter(({ args }) => args[0].type === 'list');
      expect(lists).to.have.length(2);
      expect(lists[1].args[0].input).to.include({
        Prefix: prefix, ContinuationToken: 'next-page',
      });
    });

    it('skips malformed markers and mismatched envelopes without exposing their contents', async () => {
      const invalidOverrides = [
        { schemaVersion: 2 }, { organizationId: BRAND_ID }, { siteId: BRAND_ID },
        { brandId: SITE_ID }, { source: 'other' }, { recommendationId: null },
        { recommendationId: '' }, { recommendationId: 'wrong-id' },
        { dismissedAt: 'invalid' }, { dismissedAt: '2026-02-30T12:00:00.000Z' },
        { dismissedByAbvId: 'raw-user@example.com' }, { unexpected: 'secret prose' },
      ];
      const bodies = new Map(invalidOverrides.map((overrides, index) => {
        const marker = markerRecord({ recommendationId: `invalid-${index}` });
        return [markerKey(marker), JSON.stringify({ ...marker, ...overrides })];
      }));
      bodies.set(markerKey(markerRecord({ recommendationId: 'bad-json' })), '{secret prose');
      bodies.set(markerKey(markerRecord({ recommendationId: 'null-body' })), 'null');
      bodies.set(
        markerKey(markerRecord({ recommendationId: 'valid' })),
        JSON.stringify(markerRecord({ recommendationId: 'valid' })),
      );
      s3Send.callsFake(async (command) => (command.type === 'list' ? {
        Contents: [
          ...bodies.keys(),
          `${prefix}invalid.json`,
          `${prefix}prompt_strategy/nested/${'a'.repeat(64)}.json`,
          'other-tenant/key.json',
        ]
          .map((Key) => ({ Key })),
      } : { Body: { transformToString: async () => bodies.get(command.input.Key) } }));
      const result = await handleOverviewRecommendationDismissals(context, site);
      expect((await result.json()).dismissals.prompt_strategy).to.deep.equal(['valid']);
      expect(context.log.warn.callCount).to.equal(17);
      expect(context.log.warn.getCalls().map(({ args }) => args.join(' ')).join(' '))
        .not.to.include('secret prose');
    });

    it('fails explicitly for missing read configuration or PostgREST lookup', async () => {
      for (const changes of [
        { env: {} }, { s3: {} }, { dataAccess: { services: {} } },
      ]) {
        const readContext = { ...context, ...changes };
        // eslint-disable-next-line no-await-in-loop
        const result = await handleOverviewRecommendationDismissals(readContext, site);
        expect(result.status).to.equal(500);
        expect(result.headers.get('x-error'))
          .to.equal('Overview dismissals are temporarily unavailable');
      }
      expect(s3Send).not.to.have.been.called;
      expect(context.log.error.callCount).to.equal(3);
    });

    it('returns errors for failed listings or marker reads, not partial success', async () => {
      s3Send.rejects(new Error('private storage detail'));
      expect((await handleOverviewRecommendationDismissals(context, site)).status).to.equal(500);
      s3Send.resetBehavior();
      s3Send.callsFake(async (command) => {
        if (command.type === 'get') {
          throw new Error('private storage detail');
        }
        return { Contents: [{ Key: markerKey(markerRecord()) }] };
      });
      const result = await handleOverviewRecommendationDismissals(context, site);
      expect(result.status).to.equal(500);
      expect((await result.json()).message).not.to.include('private storage detail');
      expect(context.log.error).to.have.been.calledWithMatch('Failed to read Overview dismissals');
    });

    it('rejects truncated listings with missing or repeated continuation tokens', async () => {
      for (const NextContinuationToken of [undefined, 'same-token']) {
        s3Send.resolves({ IsTruncated: true, NextContinuationToken });
        // eslint-disable-next-line no-await-in-loop
        expect((await handleOverviewRecommendationDismissals(context, site)).status).to.equal(500);
      }
    });
  });

  it('rejects an idempotency marker for a different recommendation', async () => {
    const markerRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'overview',
      feedbackScope: 'recommendation',
      action: 'dismiss',
      source: 'prompt_strategy',
      id: EVENT_ID,
      timestamp: '2026-09-15T23:59:59.000Z',
      recommendation: { ...context.data.recommendation, id: 'other-recommendation' },
      abv_id: `abv_${createHmac('sha256', 'shared-secret')
        .update('user-123@AdobeID')
        .digest('hex')
        .slice(0, 12)}`,
      organizationId: ORG_ID,
      siteId: SITE_ID,
      brandId: BRAND_ID,
      tier: 'paid',
    };
    s3Send.callsFake((command) => {
      if (command.type === 'put' && command.input.Key.includes('/idempotency/')) {
        const error = new Error('already exists');
        error.name = 'PreconditionFailed';
        return Promise.reject(error);
      }
      if (command.type === 'get') {
        return Promise.resolve({
          Body: {
            transformToString: () => Promise.resolve(JSON.stringify(markerRecord)),
          },
        });
      }
      return Promise.resolve({});
    });

    const result = await handleOverviewRecommendationFeedback(context, site);

    expect(result.status).to.equal(500);
    expect(s3Send).to.have.been.calledTwice;
  });
});
