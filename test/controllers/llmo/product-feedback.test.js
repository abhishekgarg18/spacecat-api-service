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
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const SITE_ID = '44444444-4444-4444-8444-444444444444';
const BUCKET = 'abv-learning-test';
// Smallest valid PNG / JPEG signatures followed by padding bytes.
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG_DATA_URL = `data:image/png;base64,${PNG_BYTES.toString('base64')}`;
const JPEG_DATA_URL = `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PREFIX = 'product_feedback/general';

function PutObjectCommand(input) {
  this.input = input;
}
function GetObjectCommand(input) {
  this.input = input;
}

describe('product-feedback', () => {
  let sandbox;
  let mod;
  let brand;
  let context;
  let site;
  let objects;
  let failPut;

  // In-memory S3 that honours IfNoneMatch, like the real bucket.
  const makeS3 = () => ({
    PutObjectCommand,
    GetObjectCommand,
    s3Client: {
      send: sandbox.stub().callsFake(async (command) => {
        const { Key } = command.input;
        if (command instanceof GetObjectCommand) {
          return { Body: { transformToString: async () => objects.get(Key).Body } };
        }
        if (failPut?.(Key)) {
          throw new Error('put failed');
        }
        if (command.input.IfNoneMatch === '*' && objects.has(Key)) {
          throw Object.assign(new Error('exists'), { name: 'PreconditionFailed' });
        }
        objects.set(Key, command.input);
        return {};
      }),
    },
  });
  const recordKeys = () => [...objects.keys()].filter((k) => k.startsWith(`${PREFIX}/pages/`));
  const storedRecord = () => JSON.parse(objects.get(recordKeys()[0]).Body);
  const submit = (ctx) => mod.handleProductFeedback(ctx, site, brand);

  before(async () => {
    mod = await esmock('../../../src/controllers/llmo/product-feedback.js', {});
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    objects = new Map();
    failPut = null;
    brand = { id: BRAND_ID, name: 'Acme', baseSiteId: SITE_ID };
    site = { getId: () => SITE_ID, getOrganizationId: () => ORG_ID };
    context = {
      data: {
        eventId: EVENT_ID,
        brandSelection: 'selected',
        message: '  The export button on Prompt Library is hard to find.  ',
        pagePath: `/org/${ORG_ID}/prompt-library`,
      },
      dataAccess: {
        Organization: {
          findById: sandbox.stub().resolves({
            getName: () => 'Acme Corp',
            getImsOrgId: () => 'ABC@AdobeOrg',
          }),
        },
        Entitlement: {
          findByOrganizationIdAndProductCode: sandbox.stub().resolves({ getTier: () => 'PAID' }),
        },
        services: { postgrestClient: { from: sandbox.stub() } },
      },
      attributes: {
        authInfo: { getProfile: () => ({ user_id: 'user-123@AdobeID' }) },
      },
      env: { ABV_ID_HASH_SALT: 'shared-secret', ABV_LEARNING_DATA_BUCKET: BUCKET },
      s3: makeS3(),
      log: { info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub() },
    };
  });

  afterEach(() => sandbox.restore());

  const withData = (overrides) => ({ ...context, data: { ...context.data, ...overrides } });

  describe('decodeScreenshot', () => {
    it('accepts PNG and JPEG data URLs', () => {
      expect(mod.decodeScreenshot(PNG_DATA_URL)).to.include({ contentType: 'image/png', ext: 'png' });
      expect(mod.decodeScreenshot(JPEG_DATA_URL)).to.include({ contentType: 'image/jpeg', ext: 'jpg' });
    });

    it('rejects non-strings, other types, and malformed data URLs', () => {
      expect(mod.decodeScreenshot(42)).to.include({ status: 400 });
      expect(mod.decodeScreenshot('data:image/gif;base64,R0lGOD==')).to.include({ status: 400 });
      expect(mod.decodeScreenshot('data:image/png;base64,***')).to.include({ status: 400 });
    });

    it('rejects content whose bytes do not match the declared type', () => {
      const fake = `data:image/png;base64,${JPEG_BYTES.toString('base64')}`;
      expect(mod.decodeScreenshot(fake)).to.include({ status: 400 });
      expect(mod.decodeScreenshot('data:image/jpeg;base64,/9g=')).to.include({ status: 400 });
    });

    it('rejects oversized screenshots before and after decoding', () => {
      const max = mod.PRODUCT_FEEDBACK_SCREENSHOT_MAX_BYTES;
      const huge = `data:image/png;base64,${'A'.repeat(Math.ceil(max * (4 / 3)) + 100)}`;
      expect(mod.decodeScreenshot(huge)).to.include({ status: 413 });
      const justOver = Buffer.concat([PNG_BYTES, Buffer.alloc(max)]);
      expect(mod.decodeScreenshot(`data:image/png;base64,${justOver.toString('base64')}`))
        .to.include({ status: 413 });
    });
  });

  describe('handleProductFeedback', () => {
    it('stores one redacted, contextual record in the ABV learning bucket and returns 202', async () => {
      const result = await submit(context);

      expect(result.status).to.equal(202);
      expect(await result.json()).to.deep.equal({ id: EVENT_ID });
      expect([...objects.keys()].sort()).to.have.lengthOf(2);
      expect(objects.has(`${PREFIX}/idempotency/${EVENT_ID}.json`)).to.equal(true);
      const [key] = recordKeys();
      expect(key).to.match(new RegExp(`^${PREFIX}/pages/prompt-library/paid/\\d{4}-\\d{2}-\\d{2}/\\d+_${EVENT_ID}\\.json$`));
      const put = objects.get(key);
      expect(put).to.include({ Bucket: BUCKET, ContentType: 'application/json', ServerSideEncryption: 'AES256' });
      const record = storedRecord();
      expect(record).to.include({
        schemaVersion: 1,
        recordType: 'product_feedback',
        surface: 'general',
        entryPoint: 'top_bar',
        brandSelection: 'selected',
        page: 'prompt-library',
        pagePath: `/org/${ORG_ID}/prompt-library`,
        id: EVENT_ID,
        note: 'The export button on Prompt Library is hard to find.',
        organizationId: ORG_ID,
        customerName: 'Acme Corp',
        imsOrgId: 'ABC@AdobeOrg',
        siteId: SITE_ID,
        brandId: BRAND_ID,
        brand: 'Acme',
        tier: 'paid',
      });
      expect(record).to.not.have.property('screenshot');
      const expectedAbvId = `abv_${createHmac('sha256', 'shared-secret')
        .update('user-123@AdobeID').digest('hex').slice(0, 12)}`;
      expect(record.abv_id).to.equal(expectedAbvId);
      // The writer is identifiable by design (management decision 2026-10-21):
      // `submitter.userId` carries the IMS id; `abv_id` stays for continuity.
      expect(record.submitter).to.deep.equal({ userId: 'user-123@AdobeID' });
    });

    it('stores the screenshot as its own private object, in a folder per page, after the record', async () => {
      const result = await submit(withData({ screenshot: PNG_DATA_URL }));

      expect(result.status).to.equal(202);
      const screenshotKey = `${PREFIX}/screenshots/prompt-library/${EVENT_ID}.png`;
      const put = objects.get(screenshotKey);
      expect(put).to.include({
        Bucket: BUCKET, ContentType: 'image/png', ServerSideEncryption: 'AES256', IfNoneMatch: '*',
      });
      expect(Buffer.compare(put.Body, PNG_BYTES)).to.equal(0);
      expect(storedRecord().screenshot).to.deep.equal({
        key: screenshotKey, contentType: 'image/png', bytes: PNG_BYTES.length, sha256: sha256(PNG_BYTES),
      });
      const sentKeys = context.s3.s3Client.send.getCalls().map((c) => c.args[0].input.Key);
      expect(sentKeys).to.have.lengthOf(3);
      expect(sentKeys[0]).to.equal(`${PREFIX}/idempotency/${EVENT_ID}.json`);
      expect(sentKeys[1]).to.equal(recordKeys()[0]);
      expect(sentKeys[2]).to.equal(screenshotKey);
    });

    it('classifies the record by the page, title and in-page tabs the UI sent', async () => {
      const result = await submit(withData({
        pagePath: `/org/${ORG_ID}/insights/referral-traffic`,
        page: 'referral-traffic',
        pageTitle: '  Referral Traffic  ',
        pageTabs: ['traffic-insights', 'by_market'],
        screenshot: JPEG_DATA_URL,
      }));

      expect(result.status).to.equal(202);
      expect(recordKeys()[0]).to.include(`${PREFIX}/pages/referral-traffic/`);
      expect(storedRecord()).to.deep.include({
        page: 'referral-traffic',
        pageTitle: 'Referral Traffic',
        pageTabs: ['traffic-insights', 'by_market'],
        screenshot: {
          key: `${PREFIX}/screenshots/referral-traffic/${EVENT_ID}.jpg`,
          contentType: 'image/jpeg',
          bytes: JPEG_BYTES.length,
          sha256: sha256(JPEG_BYTES),
        },
      });
    });

    it('files a secret-shaped page key under "other" (record, key, screenshot) and scrubs the record', async () => {
      await submit(withData({ page: 'sk-live0123456789abcdef', screenshot: PNG_DATA_URL }));
      expect(storedRecord().page).to.equal('other');
      expect(recordKeys()[0]).to.include(`${PREFIX}/pages/other/`);
      expect(storedRecord().screenshot.key).to.equal(`${PREFIX}/screenshots/other/${EVENT_ID}.png`);
      expect(context.log.info).to.have.been.calledWithMatch(/scrub_hit_total .* field=page/);
    });

    it('files a secret-shaped key derived from pagePath (no page sent) under "other"', async () => {
      await submit(withData({ page: undefined, pagePath: `/org/${ORG_ID}/sk-live0123456789abcdef`, screenshot: undefined }));
      expect(storedRecord().page).to.equal('other');
      expect(recordKeys()[0]).to.include(`${PREFIX}/pages/other/`);
    });

    it('secret-scrubs pageTabs and logs the hit', async () => {
      await submit(withData({ pageTabs: ['ok-tab', 'sk-live0123456789abcdef'] }));
      const tabs = storedRecord().pageTabs;
      expect(tabs[0]).to.equal('ok-tab');
      expect(tabs[1]).to.not.include('sk-live');
      expect(context.log.info).to.have.been.calledWithMatch(/scrub_hit_total .* field=page/);
    });

    it('files feedback with no known page under "other"', async () => {
      const rest = { eventId: EVENT_ID, message: 'no page', screenshot: PNG_DATA_URL };
      await submit({ ...context, data: rest });
      expect(storedRecord().page).to.equal('other');
      expect(recordKeys()[0]).to.include(`${PREFIX}/pages/other/`);
      expect(objects.has(`${PREFIX}/screenshots/other/${EVENT_ID}.png`)).to.equal(true);
    });

    describe('pageKeyFromPath', () => {
      [
        ['/org/abc/prompt-strategy', 'prompt-strategy'],
        ['/org/abc/insights/brand-presence/details', 'brand-presence'],
        ['/org/abc/insights/ai-visibility/results', 'ai-visibility'],
        ['/brands-management', 'brands-management'],
        ['/org/abc', ''],
        ['/org/abc/Weird_Key', ''],
        [undefined, ''],
      ].forEach(([path, key]) => {
        it(`maps ${path} to "${key}"`, () => {
          expect(mod.pageKeyFromPath(path)).to.equal(key);
        });
      });
    });

    it('records whether the brand was the user\'s selection or a fallback', async () => {
      await submit(withData({ brandSelection: 'fallback' }));
      expect(storedRecord()).to.include({ brandSelection: 'fallback', brandId: BRAND_ID });
    });

    it('works without brandSelection, page path, or screenshot and on the free tier', async () => {
      context.dataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves(null);
      context.dataAccess.Organization.findById.resolves({
        getName: () => undefined, getImsOrgId: () => undefined,
      });
      const rest = { eventId: EVENT_ID, message: context.data.message };
      const result = await submit({ ...context, data: rest });

      expect(result.status).to.equal(202);
      const record = storedRecord();
      expect(record).to.include({
        brandId: BRAND_ID, brand: 'Acme', tier: 'free', imsOrgId: null, page: 'other',
      });
      expect(record).to.not.have.any.keys('brandSelection', 'pagePath', 'pageTitle', 'pageTabs', 'screenshot');
      expect(recordKeys()[0]).to.include(`${PREFIX}/pages/other/free/`);
    });

    it('treats a retry with the same eventId as idempotent after the primary site is reassigned', async () => {
      const first = await submit(withData({ screenshot: PNG_DATA_URL }));
      expect(first.status).to.equal(202);
      // Brand's primary site changes; the same eventId resubmits against the new site.
      site = { getId: () => 'site-reassigned', getOrganizationId: () => ORG_ID };
      const retry = await submit(withData({ screenshot: PNG_DATA_URL }));
      expect(retry.status).to.equal(202);
      expect(recordKeys()).to.have.lengthOf(1);
      expect(storedRecord().siteId).to.equal(SITE_ID);
      expect(objects.has(`${PREFIX}/screenshots/prompt-library/${EVENT_ID}.png`)).to.equal(true);
    });

    it('stores a retried submission (same eventId) once', async () => {
      const first = await submit(withData({ screenshot: PNG_DATA_URL }));
      const second = await submit(withData({ screenshot: PNG_DATA_URL }));

      expect(first.status).to.equal(202);
      expect(second.status).to.equal(202);
      expect(recordKeys()).to.have.lengthOf(1);
      expect([...objects.keys()]).to.have.lengthOf(3);
    });

    it('rejects a reused eventId whose screenshot differs from the stored one, writing nothing', async () => {
      await submit(context);
      const result = await submit(withData({ screenshot: PNG_DATA_URL }));
      expect(result.status).to.equal(500);
      expect([...objects.keys()]).to.have.lengthOf(2);
    });

    it('rejects a reused eventId with a different message', async () => {
      await submit(context);
      const result = await submit(withData({ message: 'A different message' }));
      expect(result.status).to.equal(500);
      expect(recordKeys()).to.have.lengthOf(1);
      expect(storedRecord().note).to.equal('The export button on Prompt Library is hard to find.');
    });

    it('secret-scrubs the page title and the decoded page path, but not the page key', async () => {
      await submit(withData({
        page: 'prompt-library',
        pagePath: `/org/${ORG_ID}/prompt-library/jane.doe%40adobe.com`,
        pageTitle: 'Key AKIAIOSFODNN7EXAMPLE',
      }));
      const record = storedRecord();
      expect(record.pageTitle).to.not.include('AKIAIOSFODNN7EXAMPLE');
      expect(record.pagePath).to.not.include('jane.doe');
      expect(record.pagePath).to.equal(
        `/org/${ORG_ID}/prompt-library/${encodeURIComponent('[[REDACTED:adobe_email]]')}`,
      );
      expect(record.page).to.equal('prompt-library');
      expect(context.log.info).to.have.been.calledWithMatch(/product_feedback\.scrub_hit_total .* field=page/);
    });

    it('accepts an agentic-traffic permalink path whose base64 segment has = and +', async () => {
      const pagePath = `/org/${ORG_ID}/opportunities/agentic-traffic-4xxs/url/aHR0cHMlM0ElMkYlMkZ3d3cuZXhhbXBsZS5jb20lMkZ4JTNGeSUzRDE=`;
      const result = await submit(withData({ pagePath: `${pagePath.slice(0, -1)}+=` }));
      expect(result.status).to.equal(202);
      expect(storedRecord().pagePath).to.equal(`${pagePath.slice(0, -1)}+=`);
    });

    it('keeps a clean page path exactly as sent', async () => {
      const pagePath = `/org/${ORG_ID}/prompt-library/caf%C3%A9`;
      await submit(withData({ pagePath }));
      expect(storedRecord().pagePath).to.equal(pagePath);
    });

    it('scrubs a double-encoded page path', () => {
      const { pagePath } = mod.scrubPageContext({ pagePath: '/org/x/jane.doe%2540adobe.com' });
      expect(pagePath).to.not.include('jane.doe');
    });

    it('still scrubs an email next to a malformed escape', () => {
      expect(mod.scrubPageContext({ pagePath: '/org/x/a%zz/jane.doe%40adobe.com' }).pagePath)
        .to.not.include('jane.doe');
      expect(mod.scrubPageContext({ pagePath: '/org/x/%E0%40jane.doe@adobe.com' }).pagePath)
        .to.not.include('jane.doe');
    });

    it('scrubs an email encoded four times', () => {
      let path = '/org/x/jane.doe@adobe.com';
      for (let i = 0; i < 4; i += 1) {
        path = path.replace(/[@%]/g, (c) => encodeURIComponent(c));
      }
      expect(path).to.include('%25252540');
      expect(mod.scrubPageContext({ pagePath: path }).pagePath).to.not.include('jane.doe');
    });

    it('keeps a malformed %-escaped page path with nothing to scrub as sent', () => {
      expect(mod.scrubPageContext({ pagePath: '/org/x/%E0%A4%A' }).pagePath).to.equal('/org/x/%E0%A4%A');
      expect(mod.scrubPageContext({}).pagePath).to.equal(undefined);
    });

    it('accepts values exactly at each limit', async () => {
      const max = mod.PRODUCT_FEEDBACK_SCREENSHOT_MAX_BYTES;
      const atCap = Buffer.concat([PNG_BYTES, Buffer.alloc(max - PNG_BYTES.length)]);
      const result = await submit(withData({
        message: 'm'.repeat(mod.PRODUCT_FEEDBACK_MESSAGE_MAX_LENGTH),
        pagePath: `/${'a'.repeat(mod.PRODUCT_FEEDBACK_PAGE_PATH_MAX_LENGTH - 1)}`,
        pageTitle: 't'.repeat(mod.PRODUCT_FEEDBACK_PAGE_TITLE_MAX_LENGTH),
        pageTabs: ['a', 'b', 'c', 'd', 'e'],
        screenshot: `data:image/png;base64,${atCap.toString('base64')}`,
      }));
      expect(result.status).to.equal(202);
      expect(storedRecord().screenshot.bytes).to.equal(max);
    });

    it('rejects a reused eventId that drops the stored screenshot', async () => {
      await submit(withData({ screenshot: PNG_DATA_URL }));
      const before = [...objects.keys()];
      const result = await submit(context);
      expect(result.status).to.equal(500);
      expect([...objects.keys()]).to.deep.equal(before);
    });

    it('rejects a reused eventId whose screenshot has the same size but different content', async () => {
      await submit(withData({ screenshot: PNG_DATA_URL }));
      const sameSize = Buffer.from(PNG_BYTES);
      sameSize[PNG_BYTES.length - 1] = 99;
      const result = await submit(withData({ screenshot: `data:image/png;base64,${sameSize.toString('base64')}` }));
      expect(result.status).to.equal(500);
      expect(storedRecord().screenshot.sha256).to.equal(sha256(PNG_BYTES));
      const stored = objects.get(`${PREFIX}/screenshots/prompt-library/${EVENT_ID}.png`).Body;
      expect(Buffer.compare(stored, PNG_BYTES)).to.equal(0);
    });

    it('rejects a reused eventId whose screenshot has different bytes', async () => {
      await submit(withData({ screenshot: PNG_DATA_URL }));
      const longer = Buffer.concat([PNG_BYTES, Buffer.from([9, 9])]);
      const result = await submit(withData({ screenshot: `data:image/png;base64,${longer.toString('base64')}` }));
      expect(result.status).to.equal(500);
      expect(storedRecord().screenshot.bytes).to.equal(PNG_BYTES.length);
    });

    it('treats an existing screenshot object (412 status) as already stored', async () => {
      const { send } = context.s3.s3Client;
      context.s3.s3Client.send = sandbox.stub().callsFake(async (command) => {
        if (command.input.Key.includes('/screenshots/')) {
          throw Object.assign(new Error('exists'), { $metadata: { httpStatusCode: 412 } });
        }
        return send(command);
      });
      const result = await submit(withData({ screenshot: PNG_DATA_URL }));
      expect(result.status).to.equal(202);
      expect(storedRecord().screenshot.key).to.include('/screenshots/prompt-library/');
    });

    it('stores without SSE headers on a local S3 endpoint', async () => {
      context.env.AWS_ENDPOINT_URL_S3 = 'http://localhost:4566';
      await submit(withData({ screenshot: PNG_DATA_URL }));
      [...objects.values()].forEach((put) => expect(put).to.not.have.property('ServerSideEncryption'));
    });

    it('logs redaction hits without storing the secret', async () => {
      await submit(withData({ message: 'my key is AKIAIOSFODNN7EXAMPLE please fix' }));
      expect(storedRecord().note).to.not.include('AKIAIOSFODNN7EXAMPLE');
      expect(context.log.info).to.have.been.calledWithMatch(/product_feedback\.scrub_hit_total/);
    });

    describe('input validation', () => {
      const cases = [
        ['eventId is missing', { eventId: undefined }, 400, 'eventId must be a valid UUID'],
        ['eventId is not a v4 UUID', { eventId: 'abc' }, 400, 'eventId must be a valid UUID'],
        ['brandSelection is unknown', { brandSelection: 'guessed' }, 400, 'brandSelection must be one of: selected, fallback'],
        ['message is missing', { message: undefined }, 400, 'message must be a non-empty string'],
        ['message is blank', { message: '   ' }, 400, 'message must be a non-empty string'],
        ['pagePath is not a string', { pagePath: 5 }, 400, null],
        ['pagePath has a query', { pagePath: '/org/x?token=1' }, 400, null],
        ['pagePath is absolute', { pagePath: 'https://evil.example/' }, 400, null],
        ['pagePath is too long', { pagePath: `/${'a'.repeat(300)}` }, 400, null],
        ['page is not a string', { page: 5 }, 400, 'page must be a lowercase route key'],
        ['page is not a route key', { page: 'Prompt Strategy' }, 400, null],
        ['pageTitle is blank', { pageTitle: '   ' }, 400, null],
        ['pageTitle is too long', { pageTitle: 'x'.repeat(121) }, 400, null],
        ['pageTabs is not an array', { pageTabs: 'overview' }, 400, null],
        ['pageTabs has too many tabs', { pageTabs: ['a', 'b', 'c', 'd', 'e', 'f'] }, 400, null],
        ['pageTabs has an invalid key', { pageTabs: ['ok', 'not ok'] }, 400, null],
        ['pageTabs has a non-string', { pageTabs: [1] }, 400, null],
        ['screenshot is malformed', { screenshot: 'not-a-data-url' }, 400, null],
      ];
      cases.forEach(([name, overrides, status, message]) => {
        it(`returns ${status} when ${name}`, async () => {
          const result = await submit(withData(overrides));
          expect(result.status).to.equal(status);
          if (message) {
            expect((await result.json()).message).to.equal(message);
          }
          expect(objects.size).to.equal(0);
        });
      });

      it('returns 413 when the message exceeds the limit', async () => {
        const result = await submit(
          withData({ message: 'x'.repeat(mod.PRODUCT_FEEDBACK_MESSAGE_MAX_LENGTH + 1) }),
        );
        expect(result.status).to.equal(413);
        expect(objects.size).to.equal(0);
      });

      it('returns 413 when the screenshot is too large', async () => {
        const max = mod.PRODUCT_FEEDBACK_SCREENSHOT_MAX_BYTES;
        const big = Buffer.concat([PNG_BYTES, Buffer.alloc(max)]);
        const result = await submit(
          withData({ screenshot: `data:image/png;base64,${big.toString('base64')}` }),
        );
        expect(result.status).to.equal(413);
        expect(objects.size).to.equal(0);
      });
    });

    describe('context resolution', () => {
      it('returns 500 when feedback storage is not configured', async () => {
        const result = await submit({ ...context, env: { ABV_ID_HASH_SALT: 'x' } });
        expect(result.status).to.equal(500);
        expect(context.log.error).to.have.been.calledWith('General feedback storage is not configured');
        expect(objects.size).to.equal(0);
      });

      it('returns 404 when the organization does not exist', async () => {
        context.dataAccess.Organization.findById.resolves(null);
        const result = await submit(withData({ screenshot: PNG_DATA_URL }));
        expect(result.status).to.equal(404);
        expect(objects.size, 'no screenshot without a stored record').to.equal(0);
      });

      it('returns 500 when the tier lookup fails', async () => {
        context.dataAccess.Entitlement.findByOrganizationIdAndProductCode.rejects(new Error('boom'));
        const result = await submit(withData({ screenshot: PNG_DATA_URL }));
        expect(result.status).to.equal(500);
        expect(objects.size, 'no screenshot without a stored record').to.equal(0);
      });

      it('returns 500 when the caller identity is unavailable', async () => {
        const result = await submit({ ...withData({ screenshot: PNG_DATA_URL }), attributes: {} });
        expect(result.status).to.equal(500);
        expect(objects.size, 'no screenshot without a stored record').to.equal(0);
      });
    });

    describe('storage failures', () => {
      it('returns 500 when the screenshot upload fails, and a retry stores it', async () => {
        failPut = (key) => key.includes('/screenshots/');
        const result = await submit(withData({ screenshot: PNG_DATA_URL }));
        expect(result.status).to.equal(500);
        expect(context.log.error).to.have.been.calledWithMatch(
          new RegExp(`Failed to store product feedback screenshot event=${EVENT_ID} org=${ORG_ID} site=${SITE_ID}`),
        );
        expect(objects.has(`${PREFIX}/screenshots/prompt-library/${EVENT_ID}.png`)).to.equal(false);

        failPut = null;
        const retry = await submit(withData({ screenshot: PNG_DATA_URL }));
        expect(retry.status).to.equal(202);
        expect(recordKeys()).to.have.lengthOf(1);
        expect(objects.has(`${PREFIX}/screenshots/prompt-library/${EVENT_ID}.png`)).to.equal(true);
      });

      it('returns 500 when storing the record fails', async () => {
        failPut = (key) => key.includes('/pages/');
        const result = await submit(context);
        expect(result.status).to.equal(500);
      });
    });
  });
});
