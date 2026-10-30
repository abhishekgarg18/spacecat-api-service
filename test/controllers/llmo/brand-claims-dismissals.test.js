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

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { PRODUCT_FEEDBACK_UUID_V4_RE } from '../../../src/support/product-feedback.js';

use(sinonChai);
use(chaiAsPromised);

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const SITE_ID = '44444444-4444-4444-8444-444444444444';
const REPORT_ID = 'r-0123456789abcdef';
const CLAIM_KEY = 'c-fedcba9876543210';
const TIMESTAMP = '2026-10-29T12:00:00.000Z';

const httpUtils = {
  ok: (body, headers) => ({ status: 200, headers, json: async () => body }),
  badRequest: (message) => ({ status: 400, json: async () => ({ message }) }),
  internalServerError: (message) => ({ status: 500, json: async () => ({ message }) }),
  createResponse: (body, status) => ({ status, json: async () => body }),
};

describe('Brand Claims dismissals handlers', () => {
  let mod;
  let stubs;
  let context;
  const site = { getId: () => SITE_ID, getOrganizationId: () => ORG_ID };
  const brand = { id: BRAND_ID, name: 'Sample Brand' };

  before(async function loadModule() {
    this.timeout(10000);
    stubs = {};
    mod = await esmock('../../../src/controllers/llmo/brand-claims-dismissals.js', {
      '@adobe-aem-sites/spacecat-shared-http-utils': httpUtils,
      '../../../src/controllers/llmo/brand-claims.js': {
        authorizeExplicitBrand: (...args) => stubs.authorizeExplicitBrand(...args),
        loadBrandClaimsReport: (...args) => stubs.loadBrandClaimsReport(...args),
      },
      '../../../src/support/claim-dismissal.js': {
        readDismissedClaimKeysForReport: (...args) => stubs.readDismissed(...args),
        setClaimDismissalState: (...args) => stubs.setState(...args),
      },
      '../../../src/support/product-feedback.js': {
        PRODUCT_FEEDBACK_UUID_V4_RE,
        storeProductFeedback: (...args) => stubs.store(...args),
        validateProductFeedbackStorage: (...args) => stubs.validateStorage(...args),
      },
    });
  });

  const cluster = (overrides = {}) => ({
    claim_key: CLAIM_KEY,
    claim_text: '  Acme ships worldwide  ',
    claim_fingerprint: 'f-1111111111111111',
    cluster_id: 'cluster-7',
    ...overrides,
  });

  beforeEach(() => {
    stubs.authorizeExplicitBrand = sinon.stub().resolves({ denied: null, brand });
    stubs.loadBrandClaimsReport = sinon.stub().resolves({
      denied: null,
      brand,
      report: { report_id: REPORT_ID, clusters: [cluster()] },
    });
    stubs.readDismissed = sinon.stub().resolves([]);
    stubs.setState = sinon.stub().resolves({
      isDismissed: true, reason: 'inaccurate', decidedAt: '2026-10-29T12:00:00+00:00',
    });
    stubs.store = sinon.stub().resolves({ status: 202 });
    stubs.validateStorage = sinon.stub().returns(null);
    const noMarker = Object.assign(new Error('missing'), { name: 'NoSuchKey' });
    context = {
      log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      dataAccess: { services: { postgrestClient: { from: () => {} } } },
      env: { ABV_LEARNING_DATA_BUCKET: 'learning-bucket' },
      s3: {
        s3Client: { send: sinon.stub().rejects(noMarker) },
        GetObjectCommand: function GetObjectCommand(input) { this.input = input; },
      },
      data: {},
    };
  });

  describe('handleBrandClaimsDismissals (read)', () => {
    const read = (data) => mod.handleBrandClaimsDismissals({ ...context, data }, site);

    it('returns the report\'s currently dismissed claims, uncached', async () => {
      stubs.readDismissed.resolves([
        {
          claim_key: CLAIM_KEY,
          reason: 'inaccurate',
          claim_text: 'Acme ships worldwide',
          claim_fingerprint: 'f-1111111111111111',
          decided_at: TIMESTAMP,
        },
        { claim_key: 'c-0000000000000000', decided_at: TIMESTAMP },
      ]);
      const result = await read({ brandId: BRAND_ID.toUpperCase(), reportId: REPORT_ID });

      expect(result.status).to.equal(200);
      expect(result.headers).to.deep.equal({ 'cache-control': 'private, no-store' });
      expect(await result.json()).to.deep.equal({
        siteId: SITE_ID,
        brandId: BRAND_ID,
        reportId: REPORT_ID,
        dismissals: [
          {
            claimKey: CLAIM_KEY,
            reason: 'inaccurate',
            claimText: 'Acme ships worldwide',
            claimFingerprint: 'f-1111111111111111',
            decidedAt: TIMESTAMP,
          },
          {
            claimKey: 'c-0000000000000000', reason: null, claimText: null, claimFingerprint: null, decidedAt: TIMESTAMP,
          },
        ],
      });
      expect(stubs.authorizeExplicitBrand).to.have.been.calledWith(
        sinon.match.any,
        site,
        BRAND_ID,
        'Brand claim dismissals',
      );
      expect(stubs.readDismissed).to.have.been.calledWithMatch({
        organizationId: ORG_ID, brandId: BRAND_ID, siteId: SITE_ID, reportId: REPORT_ID,
      });
    });

    [
      ['an invalid brandId', { brandId: 'nope', reportId: REPORT_ID }, 'Invalid brandId parameter: expected a UUID'],
      ['a missing brandId', { reportId: REPORT_ID }, 'brandId is required'],
      ['a missing reportId', { brandId: BRAND_ID }, 'reportId must be a report identifier (r-<16 hex>)'],
      ['a malformed reportId', { brandId: BRAND_ID, reportId: 'r-XYZ' }, 'reportId must be a report identifier (r-<16 hex>)'],
    ].forEach(([label, data, message]) => {
      it(`returns 400 for ${label}`, async () => {
        const result = await read(data);
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.equal(message);
        expect(stubs.readDismissed).not.to.have.been.called;
      });
    });

    it('returns 503 without PostgREST', async () => {
      context.dataAccess = {};
      const result = await read({ brandId: BRAND_ID, reportId: REPORT_ID });
      expect(result.status).to.equal(503);
    });

    it('passes through a brand denial', async () => {
      stubs.authorizeExplicitBrand.resolves({ denied: { status: 404 }, brand: null });
      const result = await read({ brandId: BRAND_ID, reportId: REPORT_ID });
      expect(result.status).to.equal(404);
      expect(stubs.readDismissed).not.to.have.been.called;
    });

    it('returns a generic 500 when the read fails', async () => {
      stubs.readDismissed.rejects(new Error('db down'));
      const result = await read({ brandId: BRAND_ID, reportId: REPORT_ID });
      expect(result.status).to.equal(500);
      expect((await result.json()).message).to.equal('Brand claim dismissals are temporarily unavailable');
    });
  });

  describe('handleBrandClaimsDismissalAction (write)', () => {
    const valid = (overrides = {}) => ({
      eventId: EVENT_ID,
      action: 'dismiss',
      brandId: BRAND_ID,
      reportId: REPORT_ID,
      claimKey: CLAIM_KEY,
      ...overrides,
    });
    const write = (data) => mod.handleBrandClaimsDismissalAction({ ...context, data }, site);
    const storedOptions = () => stubs.store.firstCall.args[2];

    [
      ['an unsupported field', valid({ extra: 1 }), 'Request contains unsupported fields'],
      ['a non-object body', [], 'Request contains unsupported fields'],
      ['a null body', null, 'Request contains unsupported fields'],
      ['a missing eventId', valid({ eventId: undefined }), 'eventId must be a valid UUID'],
      ['an unknown action', valid({ action: 'hide' }), 'action must be "dismiss" or "restore"'],
      ['an invalid brandId', valid({ brandId: 42 }), 'Invalid brandId parameter: expected a UUID'],
      ['a missing brandId', valid({ brandId: undefined }), 'brandId is required'],
      ['a malformed week', valid({ week: '2026-18' }), 'Invalid week parameter: expected YYYY-Www format'],
      ['a non-string week', valid({ week: 18 }), 'Invalid week parameter: expected YYYY-Www format'],
      ['a malformed reportId', valid({ reportId: 'report' }), 'reportId must be a report identifier (r-<16 hex>)'],
      ['a malformed claimKey', valid({ claimKey: 'cluster-7' }), 'claimKey must be a claim identifier (c-<16 hex>)'],
      ['an unknown entryPoint', valid({ entryPoint: 'report_overview' }), 'entryPoint must be "claim_details" or "claim_inline"'],
      ['a reason on restore', valid({ action: 'restore', reason: 'other' }), 'reason and note are only allowed when dismissing'],
      ['a note on restore', valid({ action: 'restore', note: 'x' }), 'reason and note are only allowed when dismissing'],
      ['an unknown reason', valid({ reason: 'meh' }), 'reason is not supported'],
      ['a non-string note', valid({ note: 5 }), 'note must be a string'],
    ].forEach(([label, data, message]) => {
      it(`returns 400 for ${label}`, async () => {
        const result = await write(data);
        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.equal(message);
        expect(stubs.store).not.to.have.been.called;
      });
    });

    it('returns 413 for an over-long note', async () => {
      const result = await write(valid({ note: 'x'.repeat(501) }));
      expect(result.status).to.equal(413);
    });

    it('accepts a note of exactly the limit, measured after trimming', async () => {
      await write(valid({ note: `  ${'x'.repeat(500)}  ` }));
      expect(storedOptions().note).to.equal('x'.repeat(500));
    });

    it('returns the storage error before loading the report', async () => {
      stubs.validateStorage.returns({ status: 500 });
      const result = await write(valid());
      expect(result.status).to.equal(500);
      expect(stubs.loadBrandClaimsReport).not.to.have.been.called;
    });

    it('returns 503 without PostgREST', async () => {
      context.dataAccess = {};
      const result = await write(valid());
      expect(result.status).to.equal(503);
      expect(stubs.loadBrandClaimsReport).not.to.have.been.called;
    });

    it('passes through a report load denial', async () => {
      stubs.loadBrandClaimsReport.resolves({ denied: { status: 404 }, brand: null, report: null });
      expect((await write(valid())).status).to.equal(404);
      expect(stubs.store).not.to.have.been.called;
    });

    it('loads the requested week, or the latest when none is given', async () => {
      await write(valid({ week: '2026-W18' }));
      await write(valid());
      expect(stubs.loadBrandClaimsReport.firstCall.args.slice(1))
        .to.deep.equal([site, BRAND_ID, '2026-W18']);
      expect(stubs.loadBrandClaimsReport.secondCall.args[3]).to.equal(null);
    });

    [
      ['a legacy report without report_id', {}, 'report_not_dismissable'],
      ['a malformed report_id', { report_id: 'legacy' }, 'report_not_dismissable'],
    ].forEach(([label, loaded, code]) => {
      it(`returns 409 ${code} for ${label}`, async () => {
        stubs.loadBrandClaimsReport.resolves({ denied: null, brand, report: loaded });
        const result = await write(valid());
        expect(result.status).to.equal(409);
        expect((await result.json()).code).to.equal(code);
      });
    });

    it('returns 409 report_replaced with the current report id', async () => {
      stubs.loadBrandClaimsReport.resolves({
        denied: null, brand, report: { report_id: 'r-aaaaaaaaaaaaaaaa', clusters: [cluster()] },
      });
      const result = await write(valid());
      expect(result.status).to.equal(409);
      expect(await result.json()).to.include({
        code: 'report_replaced', currentReportId: 'r-aaaaaaaaaaaaaaaa',
      });
      expect(stubs.store).not.to.have.been.called;
    });

    it('returns 404 claim_not_found for a claim the report does not contain', async () => {
      stubs.loadBrandClaimsReport.resolves({
        denied: null, brand, report: { report_id: REPORT_ID },
      });
      const result = await write(valid());
      expect(result.status).to.equal(404);
      expect((await result.json()).code).to.equal('claim_not_found');
    });

    [
      ['empty', '   '],
      ['missing', undefined],
    ].forEach(([label, text]) => {
      it(`returns 409 claim_not_dismissable when the claim text is ${label}`, async () => {
        stubs.loadBrandClaimsReport.resolves({
          denied: null,
          brand,
          report: { report_id: REPORT_ID, clusters: [cluster({ claim_text: text })] },
        });
        const result = await write(valid());
        expect(result.status).to.equal(409);
        expect((await result.json()).code).to.equal('claim_not_dismissable');
      });
    });

    it('records the claim-origin event in the Overview stream with text from the report', async () => {
      const response = await write(valid({ reason: 'inaccurate', note: '  not us  ', entryPoint: 'claim_inline' }));

      expect(response.status).to.equal(202);
      const options = storedOptions();
      expect(stubs.store.firstCall.args[1]).to.equal(site);
      expect(options).to.include({
        eventId: EVENT_ID,
        brand,
        prefix: 'product_feedback/overview',
        note: 'not us',
      });
      expect(options.recordFields).to.deep.equal({
        surface: 'overview',
        feedbackScope: 'recommendation',
        action: 'dismiss',
        source: 'brand_claim',
        entryPoint: 'claim_inline',
        report_id: REPORT_ID,
        claim_key: CLAIM_KEY,
        claimText: 'Acme ships worldwide',
        claim_fingerprint: 'f-1111111111111111',
        clusterId: 'cluster-7',
        reason: 'inaccurate',
      });
      expect(options.buildRecordKey({ action: 'dismiss', tier: 'paid', timestamp: TIMESTAMP }))
        .to.equal(`product_feedback/overview/recommendation/dismiss/brand_claim/paid/2026-10-29/20261029120000000_${EVENT_ID}.json`);
    });

    it('defaults to claim_details and omits absent optional fields', async () => {
      stubs.loadBrandClaimsReport.resolves({
        denied: null,
        brand,
        report: {
          report_id: REPORT_ID,
          clusters: [null, cluster({ claim_fingerprint: null, cluster_id: '' })],
        },
      });
      await write(valid({ note: '   ' }));
      const options = storedOptions();
      expect(options.note).to.equal(undefined);
      expect(options.recordFields).to.deep.equal({
        surface: 'overview',
        feedbackScope: 'recommendation',
        action: 'dismiss',
        source: 'brand_claim',
        entryPoint: 'claim_details',
        report_id: REPORT_ID,
        claim_key: CLAIM_KEY,
        claimText: 'Acme ships worldwide',
      });
    });

    it('only replays a marker for the same decision target', async () => {
      await write(valid());
      const { markerMatches } = storedOptions();
      const stored = {
        feedbackScope: 'recommendation',
        action: 'dismiss',
        source: 'brand_claim',
        entryPoint: 'claim_details',
        report_id: REPORT_ID,
        claim_key: CLAIM_KEY,
      };
      expect(markerMatches(stored)).to.equal(true);
      expect(markerMatches({ ...stored, action: 'restore' })).to.equal(false);
      expect(markerMatches({ ...stored, claim_key: 'c-0000000000000000' })).to.equal(false);
      expect(markerMatches({ ...stored, report_id: 'r-0000000000000000' })).to.equal(false);
      expect(markerMatches({ ...stored, entryPoint: 'claim_inline' })).to.equal(false);
      expect(markerMatches({ ...stored, source: 'opportunity' })).to.equal(false);
      expect(markerMatches({ ...stored, feedbackScope: 'report' })).to.equal(false);
    });

    it('saves the DB state with the event\'s server timestamp and reports it applied', async () => {
      await write(valid({ reason: 'inaccurate' }));
      const result = await storedOptions().afterPersist({
        timestamp: TIMESTAMP,
        submitter: { userId: 'user-1@AdobeID' },
        abv_id: 'abv_000000000000',
        reason: 'inaccurate',
        note: 'not us',
        claimText: 'Acme ships worldwide',
        claim_fingerprint: 'f-1111111111111111',
      });

      expect(stubs.setState).to.have.been.calledOnceWith({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        siteId: SITE_ID,
        reportId: REPORT_ID,
        claimKey: CLAIM_KEY,
        isDismissed: true,
        decidedAt: TIMESTAMP,
        decidedBy: 'user-1@AdobeID',
        reason: 'inaccurate',
        reasonNote: 'not us',
        claimText: 'Acme ships worldwide',
        claimFingerprint: 'f-1111111111111111',
        postgrestClient: context.dataAccess.services.postgrestClient,
      });
      expect(result).to.deep.equal({
        state: {
          claimKey: CLAIM_KEY,
          isDismissed: true,
          reason: 'inaccurate',
          decidedAt: '2026-10-29T12:00:00+00:00',
          applied: true,
        },
      });
    });

    it('restores without reason or note and reports a newer decision as not applied', async () => {
      stubs.setState.resolves({ isDismissed: true, reason: 'other', decidedAt: '2026-10-29T13:00:00.000Z' });
      await write(valid({ action: 'restore' }));
      const result = await storedOptions().afterPersist({
        timestamp: TIMESTAMP,
        abv_id: 'abv_000000000000',
        claimText: 'Acme ships worldwide',
      });

      expect(stubs.setState.firstCall.args[0]).to.include({
        isDismissed: false,
        decidedBy: 'abv_000000000000',
        reason: null,
        reasonNote: null,
        claimFingerprint: null,
      });
      expect(result.state).to.include({ isDismissed: true, applied: false });
    });

    it('reports an opposite decision with the same timestamp as not applied', async () => {
      stubs.setState.resolves({ isDismissed: true, reason: null, decidedAt: TIMESTAMP });
      await write(valid({ action: 'restore' }));
      const result = await storedOptions().afterPersist({
        timestamp: TIMESTAMP, abv_id: 'abv_1', claimText: 't',
      });
      expect(result.state).to.include({ isDismissed: true, applied: false });
      expect(context.log.info).to.have.been.calledWithMatch('brand_claim_dismissal.superseded');
    });

    it('logs an event the DB write did not apply, and rethrows', async () => {
      stubs.setState.rejects(new Error('rpc down'));
      await write(valid());
      await expect(storedOptions().afterPersist({ timestamp: TIMESTAMP, abv_id: 'abv_1', claimText: 't' }))
        .to.be.rejectedWith('rpc down');
      expect(context.log.error).to.have.been.calledWithMatch(`brand_claim_dismissal.unapplied event=${EVENT_ID}`);
    });

    describe('retry of an already stored event', () => {
      const marker = (overrides = {}) => ({
        source: 'brand_claim',
        action: 'dismiss',
        entryPoint: 'claim_details',
        report_id: REPORT_ID,
        claim_key: CLAIM_KEY,
        siteId: SITE_ID,
        brandId: BRAND_ID,
        claimText: 'Acme ships worldwide',
        claim_fingerprint: 'f-1111111111111111',
        clusterId: 'cluster-7',
        ...overrides,
      });
      const withMarker = (body) => {
        context.s3.s3Client.send = sinon.stub().resolves({
          Body: { transformToString: async () => JSON.stringify(body) },
        });
      };

      it('finishes from the stored event without reloading the report', async () => {
        withMarker(marker());
        stubs.loadBrandClaimsReport.resolves({
          denied: null, brand, report: { report_id: 'r-ffffffffffffffff', clusters: [] },
        });
        await write(valid());

        expect(context.s3.s3Client.send.firstCall.args[0].input).to.deep.equal({
          Bucket: 'learning-bucket', Key: `product_feedback/overview/idempotency/${EVENT_ID}.json`,
        });
        expect(stubs.loadBrandClaimsReport).not.to.have.been.called;
        expect(stubs.authorizeExplicitBrand).to.have.been.calledWith(sinon.match.any, site, BRAND_ID, 'Brand claim dismissal');
        expect(storedOptions().recordFields).to.include({
          claimText: 'Acme ships worldwide', claim_fingerprint: 'f-1111111111111111', clusterId: 'cluster-7',
        });
      });

      it('omits absent optional fields from the stored event', async () => {
        withMarker(marker({ claim_fingerprint: undefined, clusterId: '' }));
        await write(valid());
        expect(storedOptions().recordFields).not.to.have.any.keys('claim_fingerprint', 'clusterId');
      });

      it('still enforces the brand on a retry', async () => {
        withMarker(marker());
        stubs.authorizeExplicitBrand.resolves({ denied: { status: 403 }, brand: null });
        expect((await write(valid())).status).to.equal(403);
        expect(stubs.store).not.to.have.been.called;
      });

      [
        ['a different action', marker({ action: 'restore' })],
        ['a different claim', marker({ claim_key: 'c-0000000000000000' })],
        ['another site', marker({ siteId: 'other' })],
        ['no claim text', marker({ claimText: '' })],
        ['a non-object', null],
      ].forEach(([label, body]) => {
        it(`validates the report again when the stored event has ${label}`, async () => {
          withMarker(body);
          await write(valid());
          expect(stubs.loadBrandClaimsReport).to.have.been.calledOnce;
        });
      });

      it('warns and validates the report when the stored event cannot be read', async () => {
        context.s3.s3Client.send = sinon.stub().rejects(new Error('throttled'));
        await write(valid());
        expect(context.log.warn).to.have.been.calledWithMatch(
          `brand_claim_dismissal.marker_unreadable event=${EVENT_ID} site=${SITE_ID} report=${REPORT_ID} claim=${CLAIM_KEY}`,
        );
        expect(stubs.loadBrandClaimsReport).to.have.been.calledOnce;
      });

      [404, 403].forEach((httpStatusCode) => {
        it(`treats a ${httpStatusCode} without a NoSuchKey name as no stored event`, async () => {
          context.s3.s3Client.send = sinon.stub().rejects(Object.assign(new Error('nf'), { $metadata: { httpStatusCode } }));
          await write(valid());
          expect(context.log.warn).not.to.have.been.called;
          expect(stubs.loadBrandClaimsReport).to.have.been.calledOnce;
        });
      });
    });

    it('defaults a dismissal without reason or note to nulls', async () => {
      await write(valid());
      await storedOptions().afterPersist({ timestamp: TIMESTAMP, abv_id: 'abv_1', claimText: 't' });
      expect(stubs.setState.firstCall.args[0]).to.include({ reason: null, reasonNote: null });
    });
  });

  it('rethrows an unexpected brand selector error', async () => {
    const failing = await esmock('../../../src/controllers/llmo/brand-claims-dismissals.js', {
      '../../../src/support/site-brand-data.js': {
        selectedBrandId: () => { throw new TypeError('boom'); },
        SiteBrandDataError: class SiteBrandDataError extends Error {},
      },
    });
    await expect(failing.handleBrandClaimsDismissals({ ...context, data: {} }, site))
      .to.be.rejectedWith(TypeError, 'boom');
  });
});
