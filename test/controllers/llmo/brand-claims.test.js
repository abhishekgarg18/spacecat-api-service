/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { createHmac } from 'node:crypto';
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { Request } from '@adobe/fetch';
import bodyData from '@adobe/helix-shared-body-data';
import { gzipSync } from 'zlib';
import {
  GetObjectCommand as S3GetObjectCommand, HeadObjectCommand, ListObjectsV2Command,
} from '@aws-sdk/client-s3';

use(sinonChai);

const TEST_SITE_ID = 'test-site-id';
const TEST_PRESIGNED_URL = 'https://s3.amazonaws.com/test-bucket/brand_claims/llmo/test-site-id/2026-W17/data.json.gz?X-Amz-Signature=abc123';
const FLAT_KEY = `brand_claims/llmo/${TEST_SITE_ID}/data.json.gz`;

const TEST_BRAND_ID = '0f8c2b1e-3c4d-4e5f-8a9b-1c2d3e4f5a6b';
const OTHER_BRAND_ID = '7a1b2c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
const SITE_PREFIX = `brand_claims/llmo/${TEST_SITE_ID}/`;
const BRANDS_PREFIX = `${SITE_PREFIX}brands/`;
const brandPrefix = (brandId, organizationId = 'org-1') => `brand_claims/llmo/org_${organizationId}/brand_${brandId}/`;
const legacyBrandPrefix = (brandId) => `${BRANDS_PREFIX}${brandId}/`;

function weekPrefix(week) {
  return { Prefix: `${SITE_PREFIX}${week}/` };
}

function brandWeekPrefix(brandId, week) {
  return { Prefix: `${brandPrefix(brandId)}${week}/` };
}

function brandFolder(brandId) {
  return { Prefix: `${brandPrefix(brandId)}` };
}

function listByPrefix(foldersByPrefix) {
  return (command) => Promise.resolve({
    CommonPrefixes: foldersByPrefix[command.input.Prefix] || [],
  });
}

const s3Commands = (stub, Type) => stub.getCalls()
  .map((c) => c.args[0])
  .filter((cmd) => cmd instanceof Type);

const mockSite = { getId: () => TEST_SITE_ID, getOrganizationId: () => 'org-1' };

const facsAuthInfo = (overrides = {}) => ({
  getType: () => 'jwt',
  isAdmin: () => false,
  isS2SAdmin: () => false,
  isS2SConsumer: () => false,
  isReadOnlyAdmin: () => false,
  getFacsPermissions: () => ['llmo/can_view_brand'],
  getProfile: () => ({ facs_enabled: true, sub: 'user-1' }),
  getTenantIds: () => ['TENANT@AdobeOrg'],
  hasFacsPermission: () => false,
  ...overrides,
});

// Brand-authorization collaborators, shared by the handleBrandClaims and
// handleBrandClaimsWeeks suites; reset to the "authorized" defaults per test.
const authStubs = {};

function resetAuthStubs() {
  authStubs.getBrandById = sinon.stub().resolves({
    id: TEST_BRAND_ID, baseSiteId: TEST_SITE_ID, status: 'active',
  });
  authStubs.readPrimarySiteExecutionBinding = sinon.stub().resolves({ count: 0, brand: null });
  authStubs.requirePostgrest = sinon.stub().returns(null);
  authStubs.listResourceIdsWithCapability = sinon.stub().resolves(new Set([TEST_BRAND_ID]));
  authStubs.resolveSubjectGroupIds = sinon.stub().returns(['group-1']);
  authStubs.isFlagEnabledForIMSOrg = sinon.stub().resolves(true);
  authStubs.createLaunchDarklyClient = sinon.stub().returns({
    isFlagEnabledForIMSOrg: authStubs.isFlagEnabledForIMSOrg,
  });
}

const authModuleMocks = () => ({
  '@adobe-aem-sites/spacecat-shared-launchdarkly-client': {
    LaunchDarklyClient: {
      createFrom: (...args) => authStubs.createLaunchDarklyClient(...args),
    },
  },
  '../../../src/support/brands-storage.js': {
    getBrandById: (...args) => authStubs.getBrandById(...args),
    readPrimarySiteExecutionBinding: (...args) => (
      authStubs.readPrimarySiteExecutionBinding(...args)
    ),
  },
  '../../../src/support/postgrest-availability.js': {
    requirePostgrest: (...args) => authStubs.requirePostgrest(...args),
  },
  '../../../src/support/state-access-mapping-utils.js': {
    listResourceIdsWithCapability: (...args) => authStubs.listResourceIdsWithCapability(...args),
    resolveSubjectGroupIds: (...args) => authStubs.resolveSubjectGroupIds(...args),
  },
});

const mockDataAccess = () => ({
  services: { postgrestClient: { from: () => {} } },
  Organization: {
    findById: sinon.stub().resolves({ getImsOrgId: () => 'ABC123@AdobeOrg' }),
  },
});

function existingKeys(keys) {
  return (command) => {
    if (keys.includes(command.input.Key)) {
      return Promise.resolve({});
    }
    const err = new Error('Not Found');
    err.name = 'NotFound';
    return Promise.reject(err);
  };
}

describe('handleBrandClaims', () => {
  let handleBrandClaims;
  let authorizeExplicitBrand;
  let mockLog;
  let mockS3Client;
  let mockS3Send;
  let mockGetSignedUrl;
  let baseContext;
  let listResult; // ListObjectsV2 response for the default (latest-week) path
  let listBehavior; // () => Promise, controls the ListObjectsV2 call
  let headBehavior; // () => Promise, controls HeadObject existence

  const mockHttpUtils = {
    ok: (data) => ({
      status: 200,
      json: async () => data,
    }),
    badRequest: (message) => ({
      status: 400,
      json: async () => ({ message }),
    }),
    notFound: (message) => ({
      status: 404,
      json: async () => ({ message }),
    }),
  };

  before(async function loadModule() {
    this.timeout(10000);
    const mod = await esmock('../../../src/controllers/llmo/brand-claims.js', {
      '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
      ...authModuleMocks(),
    });
    handleBrandClaims = (ctx, site = mockSite) => mod.handleBrandClaims(ctx, site);
    authorizeExplicitBrand = mod.authorizeExplicitBrand;
  });

  beforeEach(() => {
    mockLog = {
      info: sinon.stub(),
      error: sinon.stub(),
      warn: sinon.stub(),
    };

    resetAuthStubs();
    listResult = { CommonPrefixes: [] }; // no week folders → fall back to flat key
    listBehavior = () => Promise.resolve(listResult);
    headBehavior = () => Promise.resolve({}); // object exists

    mockS3Send = sinon.stub().callsFake((command) => {
      if (command instanceof ListObjectsV2Command) {
        return listBehavior(command);
      }
      if (command instanceof HeadObjectCommand) {
        return headBehavior(command);
      }
      return Promise.resolve({});
    });
    mockS3Client = { send: mockS3Send };
    mockGetSignedUrl = sinon.stub().resolves(TEST_PRESIGNED_URL);

    baseContext = {
      log: mockLog,
      params: { siteId: TEST_SITE_ID },
      data: {},
      env: { ENV: 'dev' },
      dataAccess: mockDataAccess(),
      s3: {
        s3Client: mockS3Client,
        s3Bucket: 'test-bucket',
        getSignedUrl: mockGetSignedUrl,
        GetObjectCommand: function MockGetObjectCommand(params) {
          this.params = params;
        },
      },
    };
  });

  const signedKey = () => mockGetSignedUrl.getCall(0).args[1].params.Key;

  it('serves the latest week folder when several exist', async () => {
    listResult = {
      CommonPrefixes: [weekPrefix('2026-W15'), weekPrefix('2026-W17'), weekPrefix('2026-W16')],
    };

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.model).to.equal('default');
    expect(body.presignedUrl).to.equal(TEST_PRESIGNED_URL);

    // Only the site weeks are listed (never `brands/`), then HeadObject + presign
    // on the latest week key.
    const lists = s3Commands(mockS3Send, ListObjectsV2Command);
    expect(lists.map((cmd) => cmd.input.Prefix)).to.deep.equal([SITE_PREFIX]);
    lists.forEach((cmd) => expect(cmd.input.Delimiter).to.equal('/'));
    expect(body.brandId).to.equal(null);
    expect(body.layout).to.equal('site');

    const heads = s3Commands(mockS3Send, HeadObjectCommand);
    expect(heads.map((cmd) => cmd.input.Key))
      .to.deep.equal([`brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.json.gz`]);
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.json.gz`);
  });

  it('falls back to the legacy flat key when no week folder exists', async () => {
    listResult = { CommonPrefixes: [] };

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(200);
    expect((await result.json()).layout).to.equal('flat');
    expect(s3Commands(mockS3Send, HeadObjectCommand).map((cmd) => cmd.input.Key))
      .to.deep.equal([FLAT_KEY]);
    expect(signedKey()).to.equal(FLAT_KEY);
  });

  it('ignores non-week folders when resolving the latest run', async () => {
    listResult = { CommonPrefixes: [weekPrefix('archive'), weekPrefix('2026-W09')] };

    await handleBrandClaims(baseContext);

    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/2026-W09/data.json.gz`);
  });

  it('serves the week for an explicit date without listing weeks', async () => {
    const context = { ...baseContext, data: { date: '2026-04-22' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    // Nothing is listed — the date maps directly to a week key.
    expect(s3Commands(mockS3Send, ListObjectsV2Command)).to.have.length(0);
    expect(s3Commands(mockS3Send, HeadObjectCommand)).to.have.length(1);
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.json.gz`);
  });

  it('serves an explicit week without listing weeks', async () => {
    const context = { ...baseContext, data: { week: '2026-W17' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    // Nothing is listed — the week keys its folder directly.
    expect(s3Commands(mockS3Send, ListObjectsV2Command)).to.have.length(0);
    expect(s3Commands(mockS3Send, HeadObjectCommand)).to.have.length(1);
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.json.gz`);
  });

  it('prefers week over date when both are supplied', async () => {
    const context = { ...baseContext, data: { week: '2026-W17', date: '2026-01-05' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.json.gz`);
  });

  it('returns 400 for a malformed week', async () => {
    const context = { ...baseContext, data: { week: '2026-17' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid week parameter: expected YYYY-Www format');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 400 for a week with a path separator (no key probing)', async () => {
    const context = { ...baseContext, data: { week: '../secrets' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid week parameter: expected YYYY-Www format');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 400 for an invalid date', async () => {
    const context = { ...baseContext, data: { date: 'not-a-date' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    const body = await result.json();
    expect(body.message).to.equal('Invalid date parameter: expected YYYY-MM-DD format');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 400 for a partial date that is not YYYY-MM-DD', async () => {
    const context = { ...baseContext, data: { date: '2026' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid date parameter: expected YYYY-MM-DD format');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 400 for a calendar-invalid date that would roll over', async () => {
    // 2026-02-30 parses (JS rolls it to Mar 2); reject rather than key the wrong week.
    const context = { ...baseContext, data: { date: '2026-02-30' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid date parameter: expected YYYY-MM-DD format');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('resolves the latest week and warns when the listing is truncated', async () => {
    listResult = { IsTruncated: true, CommonPrefixes: [weekPrefix('2026-W17')] };

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(200);
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.json.gz`);
    expect(mockLog.warn).to.have.been.calledWithMatch(/listing truncated/);
  });

  it('returns 500 rather than serving the flat key when listing fails', async () => {
    listBehavior = () => Promise.reject(new Error('boom'));

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(500);
    expect((await result.json()).message).to.equal('Unable to retrieve brand claims');
    expect(s3Commands(mockS3Send, HeadObjectCommand)).to.have.length(0);
    expect(mockGetSignedUrl).not.to.have.been.called;
    expect(mockLog.warn).to.have.been.calledWith(
      `Failed to list brand claims folders under ${SITE_PREFIX}: boom`,
    );
  });

  describe('brand scoping', () => {
    const brandKey = (brandId, week, file = 'data.json.gz') => `${brandPrefix(brandId)}${week}/${file}`;
    const legacyBrandKey = (brandId, week, file = 'data.json.gz') => `${legacyBrandPrefix(brandId)}${week}/${file}`;
    const siteKey = (week, file = 'data.json.gz') => `${SITE_PREFIX}${week}/${file}`;

    it('serves the latest brand week for an explicit brandId, lowercased, without listing brands', async () => {
      listBehavior = listByPrefix({
        [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W18')],
        [SITE_PREFIX]: [weekPrefix('2026-W17')],
      });
      const context = { ...baseContext, data: { brandId: TEST_BRAND_ID.toUpperCase() } };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.brandId).to.equal(TEST_BRAND_ID);
      expect(body.layout).to.equal('brand');
      expect(signedKey()).to.equal(brandKey(TEST_BRAND_ID, '2026-W18'));
      expect(authStubs.getBrandById).to.have.been.calledWith('org-1', TEST_BRAND_ID);
      const listedPrefixes = mockS3Send.getCalls()
        .map((c) => c.args[0])
        .filter((cmd) => cmd instanceof ListObjectsV2Command)
        .map((cmd) => cmd.input.Prefix);
      expect(listedPrefixes).to.not.include(BRANDS_PREFIX);
    });

    it('returns 400 for a brandId that is not a UUID, before touching S3', async () => {
      const context = { ...baseContext, data: { brandId: '../other-site' } };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Invalid brandId parameter: expected a UUID');
      expect(mockS3Send).not.to.have.been.called;
    });

    [
      ['a repeated query parameter', [TEST_BRAND_ID, OTHER_BRAND_ID]],
      ['a bracketed query parameter', [TEST_BRAND_ID]],
      ['an empty array', []],
      ['an object', { id: TEST_BRAND_ID }],
      ['a number', 42],
      ['a boolean', true],
    ].forEach(([label, brandId]) => {
      it(`returns 400 for brandId from ${label} without reading legacy data`, async () => {
        const result = await handleBrandClaims({ ...baseContext, data: { brandId } });

        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.equal('Invalid brandId parameter: expected a UUID');
        expect(authStubs.getBrandById).not.to.have.been.called;
        expect(mockS3Send).not.to.have.been.called;
        expect(mockGetSignedUrl).not.to.have.been.called;
      });
    });

    it('retains legacy site reads for an empty brandId query parameter', async () => {
      listResult = { CommonPrefixes: [weekPrefix('2026-W17')] };

      const result = await handleBrandClaims({ ...baseContext, data: { brandId: '' } });

      expect(result.status).to.equal(200);
      expect((await result.json()).brandId).to.equal(null);
      expect(signedKey()).to.equal(siteKey('2026-W17'));
      expect(authStubs.getBrandById).not.to.have.been.called;
    });

    it('rejects an array brandId even when a legacy model is selected', async () => {
      const result = await handleBrandClaims({
        ...baseContext, data: { model: 'gpt-4.1', brandId: [TEST_BRAND_ID] },
      });

      expect(result.status).to.equal(400);
      expect(mockS3Send).not.to.have.been.called;
      expect(mockGetSignedUrl).not.to.have.been.called;
    });

    [
      `brandId=${TEST_BRAND_ID}&brandId=${OTHER_BRAND_ID}`,
      `brandId[]=${TEST_BRAND_ID}`,
      `brandId[0]=${TEST_BRAND_ID}`,
    ].forEach((query) => {
      it(`rejects array brandId parsed by request middleware: ${query}`, async () => {
        const handler = bodyData((request, context) => handleBrandClaims(context));

        const result = await handler(new Request(`https://example.com/claims?${query}`), baseContext);

        expect(result.status).to.equal(400);
        expect((await result.json()).message).to.equal('Invalid brandId parameter: expected a UUID');
        expect(mockS3Send).not.to.have.been.called;
        expect(mockGetSignedUrl).not.to.have.been.called;
      });
    });

    it('serves the site layout on a multi-brand site when no brandId is given, without listing brands', async () => {
      listBehavior = listByPrefix({
        [BRANDS_PREFIX]: [brandFolder(TEST_BRAND_ID), brandFolder(OTHER_BRAND_ID)],
        [SITE_PREFIX]: [weekPrefix('2026-W16')],
      });

      const result = await handleBrandClaims(baseContext);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.brandId).to.equal(null);
      expect(body.layout).to.equal('site');
      expect(signedKey()).to.equal(siteKey('2026-W16'));
      expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
        .to.deep.equal([SITE_PREFIX]);
      expect(authStubs.getBrandById).not.to.have.been.called;
    });

    it('serves the site week for an explicit week without a brandId, even when brand folders exist', async () => {
      listBehavior = listByPrefix({ [BRANDS_PREFIX]: [brandFolder(TEST_BRAND_ID)] });
      const context = { ...baseContext, data: { week: '2026-W17' } };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(200);
      expect((await result.json()).brandId).to.equal(null);
      expect(signedKey()).to.equal(siteKey('2026-W17'));
      expect(authStubs.getBrandById).not.to.have.been.called;
    });

    it('returns 404 for an explicit brand with no run, without falling back to the site report', async () => {
      listBehavior = listByPrefix({
        [brandPrefix(TEST_BRAND_ID)]: [],
        [SITE_PREFIX]: [weekPrefix('2026-W17')],
      });
      const context = { ...baseContext, data: { brandId: TEST_BRAND_ID } };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(404);
      expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
        .to.deep.equal([brandPrefix(TEST_BRAND_ID), legacyBrandPrefix(TEST_BRAND_ID)]);
      expect(s3Commands(mockS3Send, HeadObjectCommand)).to.have.length(0);
      expect(mockGetSignedUrl).not.to.have.been.called;
    });

    it('returns 404 for an explicit brand week that is missing, even when the site has that week', async () => {
      headBehavior = existingKeys([
        siteKey('2026-W17'),
        legacyBrandKey(OTHER_BRAND_ID, '2026-W17'),
        brandKey(OTHER_BRAND_ID, '2026-W17'),
        `${brandPrefix(TEST_BRAND_ID, 'other-org')}2026-W17/data.json.gz`,
      ]);
      const context = { ...baseContext, data: { brandId: TEST_BRAND_ID, week: '2026-W17' } };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(404);
      expect(s3Commands(mockS3Send, HeadObjectCommand).map((cmd) => cmd.input.Key))
        .to.deep.equal([
          brandKey(TEST_BRAND_ID, '2026-W17'),
          legacyBrandKey(TEST_BRAND_ID, '2026-W17'),
        ]);
      expect(mockGetSignedUrl).not.to.have.been.called;
    });

    it('falls back to the old same-brand week after a missing new object', async () => {
      headBehavior = existingKeys([legacyBrandKey(TEST_BRAND_ID, '2026-W17')]);
      const result = await handleBrandClaims({
        ...baseContext, data: { brandId: TEST_BRAND_ID.toUpperCase(), week: '2026-W17' },
      });

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.brandId).to.equal(TEST_BRAND_ID);
      expect(body.layout).to.equal('brand');
      expect(signedKey()).to.equal(legacyBrandKey(TEST_BRAND_ID, '2026-W17'));
      expect(s3Commands(mockS3Send, HeadObjectCommand).map((cmd) => cmd.input.Key))
        .to.deep.equal([
          brandKey(TEST_BRAND_ID, '2026-W17'),
          legacyBrandKey(TEST_BRAND_ID, '2026-W17'),
        ]);
      expect(authStubs.getBrandById).to.have.been.calledOnce;
    });

    it('prefers the new object when both same-brand layouts contain the week', async () => {
      headBehavior = existingKeys([
        brandKey(TEST_BRAND_ID, '2026-W17'),
        legacyBrandKey(TEST_BRAND_ID, '2026-W17'),
      ]);
      const result = await handleBrandClaims({
        ...baseContext, data: { brandId: TEST_BRAND_ID, week: '2026-W17' },
      });

      expect(result.status).to.equal(200);
      expect(signedKey()).to.equal(brandKey(TEST_BRAND_ID, '2026-W17'));
      expect(s3Commands(mockS3Send, HeadObjectCommand)).to.have.length(1);
    });

    it('prefers new English over an old localized sibling', async () => {
      headBehavior = existingKeys([
        brandKey(TEST_BRAND_ID, '2026-W17'),
        legacyBrandKey(TEST_BRAND_ID, '2026-W17', 'data.ja_jp.json.gz'),
      ]);
      const result = await handleBrandClaims({
        ...baseContext,
        data: { brandId: TEST_BRAND_ID, week: '2026-W17', locale: 'ja_jp' },
      });

      expect(result.status).to.equal(200);
      expect((await result.json()).servedLocale).to.equal('default');
      expect(signedKey()).to.equal(brandKey(TEST_BRAND_ID, '2026-W17'));
      expect(s3Commands(mockS3Send, HeadObjectCommand)).to.have.length(2);
    });

    [
      ['data.ja_jp.json.gz', 'ja_jp'],
      ['data.json.gz', 'default'],
    ].forEach(([file, servedLocale]) => {
      it(`falls back to the old brand's ${file} for a date-selected localized request`, async () => {
        headBehavior = existingKeys([legacyBrandKey(TEST_BRAND_ID, '2026-W17', file)]);
        const result = await handleBrandClaims({
          ...baseContext,
          data: { brandId: TEST_BRAND_ID, date: '2026-04-22', locale: 'ja_jp' },
        });

        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body.layout).to.equal('brand');
        expect(body.requestedLocale).to.equal('ja_jp');
        expect(body.servedLocale).to.equal(servedLocale);
        expect(signedKey()).to.equal(legacyBrandKey(TEST_BRAND_ID, '2026-W17', file));
        expect(s3Commands(mockS3Send, HeadObjectCommand).map((cmd) => cmd.input.Key))
          .to.deep.equal([
            brandKey(TEST_BRAND_ID, '2026-W17', 'data.ja_jp.json.gz'),
            brandKey(TEST_BRAND_ID, '2026-W17'),
            legacyBrandKey(TEST_BRAND_ID, '2026-W17', 'data.ja_jp.json.gz'),
            ...(servedLocale === 'default' ? [legacyBrandKey(TEST_BRAND_ID, '2026-W17')] : []),
          ]);
      });
    });

    it('serves the latest old same-brand run when no new weeks exist', async () => {
      listBehavior = listByPrefix({
        [legacyBrandPrefix(TEST_BRAND_ID)]: [
          { Prefix: `${legacyBrandPrefix(TEST_BRAND_ID)}2026-W17/` },
        ],
      });
      headBehavior = existingKeys([legacyBrandKey(TEST_BRAND_ID, '2026-W17')]);

      const result = await handleBrandClaims({ ...baseContext, data: { brandId: TEST_BRAND_ID } });

      expect(result.status).to.equal(200);
      expect(signedKey()).to.equal(legacyBrandKey(TEST_BRAND_ID, '2026-W17'));
    });

    it('selects the newest brand week across both layouts', async () => {
      listBehavior = listByPrefix({
        [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W17')],
        [legacyBrandPrefix(TEST_BRAND_ID)]: [
          { Prefix: `${legacyBrandPrefix(TEST_BRAND_ID)}2026-W18/` },
        ],
      });
      headBehavior = existingKeys([
        brandKey(TEST_BRAND_ID, '2026-W17'),
        legacyBrandKey(TEST_BRAND_ID, '2026-W18'),
      ]);

      const result = await handleBrandClaims({ ...baseContext, data: { brandId: TEST_BRAND_ID } });

      expect(result.status).to.equal(200);
      expect(signedKey()).to.equal(legacyBrandKey(TEST_BRAND_ID, '2026-W18'));
    });

    it('does not fall back on a non-404 storage error', async () => {
      const error = new Error('Access denied');
      error.name = 'AccessDenied';
      headBehavior = () => Promise.reject(error);

      const result = await handleBrandClaims({
        ...baseContext, data: { brandId: TEST_BRAND_ID, week: '2026-W17' },
      });

      expect(result.status).to.equal(500);
      expect(s3Commands(mockS3Send, HeadObjectCommand)).to.have.length(1);
      expect(mockGetSignedUrl).not.to.have.been.called;
    });

    it('uses the authorized site organization, not a caller-supplied organization', async () => {
      const site = { getId: () => TEST_SITE_ID, getOrganizationId: () => 'org-2' };
      const context = {
        ...baseContext,
        data: { brandId: TEST_BRAND_ID, week: '2026-W17', organizationId: 'caller-org' },
      };

      const result = await handleBrandClaims(context, site);

      expect(result.status).to.equal(200);
      expect(authStubs.getBrandById).to.have.been.calledWith('org-2', TEST_BRAND_ID);
      expect(signedKey()).to.equal(`${brandPrefix(TEST_BRAND_ID, 'org-2')}2026-W17/data.json.gz`);
    });

    it('shares the brand artifact across linked routing sites in the same organization', async () => {
      authStubs.getBrandById.resolves({
        baseSiteId: TEST_SITE_ID, siteIds: [TEST_SITE_ID, 'linked-site'],
      });
      const site = { getId: () => 'linked-site', getOrganizationId: () => 'org-1' };
      const context = {
        ...baseContext,
        params: { siteId: 'linked-site' },
        data: { brandId: TEST_BRAND_ID, date: '2026-04-22' },
      };

      const result = await handleBrandClaims(context, site);

      expect(result.status).to.equal(200);
      expect((await result.json()).siteId).to.equal('linked-site');
      expect(signedKey()).to.equal(brandKey(TEST_BRAND_ID, '2026-W17'));
    });

    it('serves the brand localized report, then its English one, never the site report', async () => {
      headBehavior = existingKeys([
        brandKey(TEST_BRAND_ID, '2026-W17'),
        siteKey('2026-W17', 'data.ja_jp.json.gz'),
      ]);
      const context = {
        ...baseContext,
        data: { brandId: TEST_BRAND_ID, week: '2026-W17', locale: 'ja_jp' },
      };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.servedLocale).to.equal('default');
      expect(body.layout).to.equal('brand');
      expect(s3Commands(mockS3Send, HeadObjectCommand).map((cmd) => cmd.input.Key)).to.deep.equal([
        brandKey(TEST_BRAND_ID, '2026-W17', 'data.ja_jp.json.gz'),
        brandKey(TEST_BRAND_ID, '2026-W17'),
      ]);
      expect(signedKey()).to.equal(brandKey(TEST_BRAND_ID, '2026-W17'));
    });

    it('serves the older brand week, not a newer site week', async () => {
      listBehavior = listByPrefix({
        [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W15')],
        [SITE_PREFIX]: [weekPrefix('2026-W16')],
      });
      const context = { ...baseContext, data: { brandId: TEST_BRAND_ID } };

      await handleBrandClaims(context);

      expect(signedKey()).to.equal(brandKey(TEST_BRAND_ID, '2026-W15'));
    });

    it('ignores brandId for a model file', async () => {
      const context = { ...baseContext, data: { model: 'gpt-4.1', brandId: TEST_BRAND_ID } };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(200);
      expect((await result.json()).brandId).to.equal(null);
      expect(signedKey()).to.equal(`${SITE_PREFIX}gpt-4.1.json.gz`);
    });

    describe('site history of the primary brand', () => {
      const binding = (count, brandId = TEST_BRAND_ID) => ({
        count,
        brand: count === 1 ? { id: brandId, status: 'active', baseSiteId: TEST_SITE_ID } : null,
      });
      const primaryOf = (count, brandId) => authStubs.readPrimarySiteExecutionBinding
        .resolves(binding(count, brandId));
      const forBrand = (extra = {}) => ({
        ...baseContext, data: { brandId: TEST_BRAND_ID, ...extra },
      });

      it('serves the latest site week for the site\'s only primary brand when it has no brand run', async () => {
        primaryOf(1);
        listBehavior = listByPrefix({ [SITE_PREFIX]: [weekPrefix('2026-W17'), weekPrefix('2026-W16')] });
        headBehavior = existingKeys([siteKey('2026-W17')]);

        const result = await handleBrandClaims(forBrand());

        expect(result.status).to.equal(200);
        const body = await result.json();
        expect(body.brandId).to.equal(TEST_BRAND_ID);
        expect(body.layout).to.equal('site');
        expect(signedKey()).to.equal(siteKey('2026-W17'));
        expect(authStubs.readPrimarySiteExecutionBinding)
          .to.have.been.calledWith('org-1', TEST_SITE_ID);
        expect(mockLog.info).to.have.been.calledWithMatch(/siteHistory true/);
      });

      it('matches the primary binding case-insensitively', async () => {
        authStubs.getBrandById.resolves({
          id: TEST_BRAND_ID.toUpperCase(), baseSiteId: TEST_SITE_ID.toUpperCase(), status: 'active',
        });
        primaryOf(1, TEST_BRAND_ID.toUpperCase());
        listBehavior = listByPrefix({ [SITE_PREFIX]: [weekPrefix('2026-W17')] });
        headBehavior = existingKeys([siteKey('2026-W17')]);

        const result = await handleBrandClaims(forBrand({ brandId: TEST_BRAND_ID.toUpperCase() }));

        expect(result.status).to.equal(200);
        expect((await result.json()).layout).to.equal('site');
      });

      it('prefers a newer brand week over the site history', async () => {
        primaryOf(1);
        listBehavior = listByPrefix({
          [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W18')],
          [SITE_PREFIX]: [weekPrefix('2026-W17')],
        });

        const result = await handleBrandClaims(forBrand());

        expect((await result.json()).layout).to.equal('brand');
        expect(signedKey()).to.equal(brandKey(TEST_BRAND_ID, '2026-W18'));
      });

      it('serves a site week newer than the newest brand week', async () => {
        primaryOf(1);
        listBehavior = listByPrefix({
          [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W16')],
          [SITE_PREFIX]: [weekPrefix('2026-W17')],
        });
        headBehavior = existingKeys([siteKey('2026-W17')]);

        const result = await handleBrandClaims(forBrand());

        expect((await result.json()).layout).to.equal('site');
        expect(signedKey()).to.equal(siteKey('2026-W17'));
      });

      it('prefers both brand layouts over the site object for the same selected week', async () => {
        primaryOf(1);
        headBehavior = existingKeys([legacyBrandKey(TEST_BRAND_ID, '2026-W17'), siteKey('2026-W17')]);

        const result = await handleBrandClaims(forBrand({ week: '2026-W17' }));

        const headed = s3Commands(mockS3Send, HeadObjectCommand).map((cmd) => cmd.input.Key);
        expect(headed).to.deep.equal([
          brandKey(TEST_BRAND_ID, '2026-W17'),
          legacyBrandKey(TEST_BRAND_ID, '2026-W17'),
        ]);
        expect((await result.json()).layout).to.equal('brand');
      });

      it('serves the site object for a selected week without a brand object', async () => {
        primaryOf(1);
        headBehavior = existingKeys([siteKey('2026-W17')]);

        const result = await handleBrandClaims(forBrand({ week: '2026-W17' }));

        expect(result.status).to.equal(200);
        expect((await result.json()).layout).to.equal('site');
        expect(signedKey()).to.equal(siteKey('2026-W17'));
      });

      it('serves the localized site object for a locale request after the brand folders', async () => {
        primaryOf(1);
        headBehavior = existingKeys([siteKey('2026-W17', 'data.ja_jp.json.gz')]);

        const result = await handleBrandClaims(forBrand({ week: '2026-W17', locale: 'ja_jp' }));

        const body = await result.json();
        expect(body.layout).to.equal('site');
        expect(body.servedLocale).to.equal('ja_jp');
        const headed = s3Commands(mockS3Send, HeadObjectCommand).map((cmd) => cmd.input.Key);
        expect(headed).to.deep.equal([
          brandKey(TEST_BRAND_ID, '2026-W17', 'data.ja_jp.json.gz'),
          brandKey(TEST_BRAND_ID, '2026-W17'),
          legacyBrandKey(TEST_BRAND_ID, '2026-W17', 'data.ja_jp.json.gz'),
          legacyBrandKey(TEST_BRAND_ID, '2026-W17'),
          siteKey('2026-W17', 'data.ja_jp.json.gz'),
        ]);
      });

      it('serves the legacy flat file when the site has no week at all', async () => {
        primaryOf(1);

        const result = await handleBrandClaims(forBrand());

        expect((await result.json()).layout).to.equal('flat');
        expect(signedKey()).to.equal(FLAT_KEY);
      });

      [
        ['another brand holds the primary binding', () => primaryOf(1, OTHER_BRAND_ID)],
        ['the brand is inactive', () => {
          authStubs.getBrandById.resolves({ id: TEST_BRAND_ID, baseSiteId: TEST_SITE_ID, status: 'pending' });
          primaryOf(1);
        }],
        ['the brand\'s primary site is another site', () => {
          authStubs.getBrandById.resolves({
            id: TEST_BRAND_ID, baseSiteId: 'other-site', siteIds: [TEST_SITE_ID], status: 'active',
          });
          primaryOf(1);
        }],
      ].forEach(([label, arrange]) => {
        it(`returns 404 without reading the site history when ${label}`, async () => {
          arrange();
          listBehavior = listByPrefix({ [SITE_PREFIX]: [weekPrefix('2026-W17')] });

          const result = await handleBrandClaims(forBrand());

          expect(result.status).to.equal(404);
          expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
            .to.not.include(SITE_PREFIX);
          expect(mockGetSignedUrl).not.to.have.been.called;
        });
      });

      it('skips the binding lookup for a brand whose primary site is another site', async () => {
        authStubs.getBrandById.resolves({
          id: TEST_BRAND_ID, baseSiteId: 'other-site', siteIds: [TEST_SITE_ID], status: 'active',
        });

        await handleBrandClaims(forBrand());

        expect(authStubs.readPrimarySiteExecutionBinding).not.to.have.been.called;
      });

      it('warns and withholds the site history when several primary brands share the site', async () => {
        primaryOf(2);
        listBehavior = listByPrefix({ [SITE_PREFIX]: [weekPrefix('2026-W17')] });

        const result = await handleBrandClaims(forBrand());

        expect(result.status).to.equal(404);
        expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
          .to.not.include(SITE_PREFIX);
        expect(mockLog.warn).to.have.been.calledWithMatch(/\[brand-claims-site-history-unattributed\].*2 primary brand bindings/);
      });

      it('returns 503 without touching S3 when the ownership lookup fails', async () => {
        authStubs.readPrimarySiteExecutionBinding
          .rejects(new Error('Incomplete primary-brand discovery'));

        const result = await handleBrandClaims(forBrand());

        expect(result.status).to.equal(503);
        expect((await result.json()).message)
          .to.equal('Brand claims history attribution temporarily unavailable');
        expect(mockS3Send).not.to.have.been.called;
        expect(mockLog.error).to.have.been.calledWithMatch(/ownership lookup failed/);
      });

      it('does not look up ownership for a brand that fails authorization', async () => {
        authStubs.getBrandById.resolves(null);

        const result = await handleBrandClaims(forBrand());

        expect(result.status).to.equal(404);
        expect(authStubs.readPrimarySiteExecutionBinding).not.to.have.been.called;
      });
    });
  });

  describe('explicit brandId authorization', () => {
    const withAuth = (authInfo, extra = {}) => ({
      ...baseContext,
      ...extra,
      attributes: { authInfo },
      data: { brandId: TEST_BRAND_ID, week: '2026-W17' },
    });

    it('returns 404 for a brand that does not exist in the site organization', async () => {
      authStubs.getBrandById.resolves(null);

      const result = await handleBrandClaims(withAuth(facsAuthInfo()));

      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Brand not found');
      expect(mockS3Send).not.to.have.been.called;
    });

    it('returns 404 for a deleted brand', async () => {
      authStubs.getBrandById.resolves({ baseSiteId: TEST_SITE_ID, status: 'deleted' });

      const result = await handleBrandClaims(withAuth(facsAuthInfo()));

      expect(result.status).to.equal(404);
      expect(mockS3Send).not.to.have.been.called;
    });

    it('returns 404 for a brand of the organization that is not linked to this site', async () => {
      authStubs.getBrandById.resolves({ baseSiteId: 'other-site', siteIds: ['another-site'] });

      const result = await handleBrandClaims(withAuth(facsAuthInfo()));

      expect(result.status).to.equal(404);
      expect(mockLog.info).to.have.been.calledWithMatch(/not found, deleted or not linked to the site/);
      expect(mockS3Send).not.to.have.been.called;
    });

    it('labels its log lines with the calling feature', async () => {
      authStubs.getBrandById.resolves(null);

      const { denied } = await authorizeExplicitBrand(withAuth(facsAuthInfo()), mockSite, TEST_BRAND_ID, 'Impact highlights');

      expect(denied.status).to.equal(404);
      expect(mockLog.info).to.have.been.calledWithMatch(/^Impact highlights denied for site /);
    });

    it('accepts a brand linked to the site through siteIds', async () => {
      authStubs.getBrandById.resolves({ baseSiteId: null, siteIds: [TEST_SITE_ID] });

      const result = await handleBrandClaims(withAuth(undefined));

      expect(result.status).to.equal(200);
    });

    it('validates membership without duplicating the wrapper grant or flag checks', async () => {
      authStubs.listResourceIdsWithCapability.rejects(new Error('Wrapper owns grant admission'));
      authStubs.createLaunchDarklyClient.throws(new Error('Wrapper owns flag evaluation'));

      const result = await handleBrandClaims(withAuth(facsAuthInfo()));

      expect(result.status).to.equal(200);
      expect(authStubs.getBrandById).to.have.been.calledWith('org-1', TEST_BRAND_ID);
      expect(authStubs.listResourceIdsWithCapability).not.to.have.been.called;
      expect(authStubs.createLaunchDarklyClient).not.to.have.been.called;
      expect(signedKey()).to.equal(`${brandPrefix(TEST_BRAND_ID)}2026-W17/data.json.gz`);
    });

    it('returns 503 when PostgREST is unavailable', async () => {
      authStubs.requirePostgrest.returns({ status: 503, json: async () => ({}) });

      const result = await handleBrandClaims(withAuth(facsAuthInfo()));

      expect(result.status).to.equal(503);
      expect(mockLog.error).to.have.been.calledWithMatch(/PostgREST client missing/);
      expect(authStubs.getBrandById).not.to.have.been.called;
    });

    it('returns 503 when the brand lookup throws', async () => {
      authStubs.getBrandById.rejects(new Error('db down'));

      const result = await handleBrandClaims(withAuth(facsAuthInfo()));

      expect(result.status).to.equal(503);
      expect(mockLog.error).to.have.been.calledWithMatch(/authorization failed .*: db down/);
      expect(mockS3Send).not.to.have.been.called;
    });

    it('does not authorize a brandId that is ignored for a model file', async () => {
      const context = { ...withAuth(facsAuthInfo()), data: { model: 'gpt-4.1', brandId: TEST_BRAND_ID } };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(200);
      expect(authStubs.getBrandById).not.to.have.been.called;
    });
  });

  describe('lookup diagnostics', () => {
    const brandKey = (week, file = 'data.json.gz') => `${brandPrefix(TEST_BRAND_ID)}${week}/${file}`;

    it('logs every key it tried, localized ones included, on a 404', async () => {
      headBehavior = existingKeys([]);
      const context = {
        ...baseContext,
        data: { brandId: TEST_BRAND_ID, week: '2026-W17', locale: 'ja_jp' },
      };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(404);
      expect(mockLog.warn).to.have.been.calledWith(
        `Brand claims file not found for site ${TEST_SITE_ID}; tried ${[
          brandKey('2026-W17', 'data.ja_jp.json.gz'),
          brandKey('2026-W17'),
          `${legacyBrandPrefix(TEST_BRAND_ID)}2026-W17/data.ja_jp.json.gz`,
          `${legacyBrandPrefix(TEST_BRAND_ID)}2026-W17/data.json.gz`,
        ].join(', ')}`,
      );
    });

    it('serves a brand-scoped localized report with the brand layout', async () => {
      headBehavior = existingKeys([brandKey('2026-W17', 'data.ja_jp.json.gz')]);
      const context = {
        ...baseContext,
        data: { brandId: TEST_BRAND_ID, week: '2026-W17', locale: 'ja_jp' },
      };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.servedLocale).to.equal('ja_jp');
      expect(body.layout).to.equal('brand');
      expect(signedKey()).to.equal(brandKey('2026-W17', 'data.ja_jp.json.gz'));
    });

    it('returns 500 when the HEAD of a later candidate fails with a non-404 error', async () => {
      headBehavior = (command) => {
        if (command.input.Key === brandKey('2026-W17', 'data.ja_jp.json.gz')) {
          const err = new Error('Not Found');
          err.name = 'NotFound';
          return Promise.reject(err);
        }
        const err = new Error('throttled');
        err.name = 'SlowDown';
        return Promise.reject(err);
      };
      const context = {
        ...baseContext,
        data: { brandId: TEST_BRAND_ID, week: '2026-W17', locale: 'ja_jp' },
      };

      const result = await handleBrandClaims(context);

      expect(result.status).to.equal(500);
      expect(mockLog.error).to.have.been.calledWithMatch(/throttled/);
      expect(mockGetSignedUrl).not.to.have.been.called;
    });

    it('serves the flat key, not a brand folder, when the site has no week folder', async () => {
      listBehavior = listByPrefix({ [BRANDS_PREFIX]: [brandFolder(TEST_BRAND_ID)] });

      const result = await handleBrandClaims(baseContext);

      expect(result.status).to.equal(200);
      const body = await result.json();
      expect(body.brandId).to.equal(null);
      expect(body.layout).to.equal('flat');
      expect(signedKey()).to.equal(FLAT_KEY);
    });
  });

  it('serves a specific model from the legacy flat key without listing', async () => {
    const context = { ...baseContext, data: { model: 'gpt-4.1' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.model).to.equal('gpt-4.1');

    // Model path is flat: HeadObject only, no ListObjectsV2.
    expect(mockS3Send).to.have.been.calledOnce;
    const headCmd = mockS3Send.getCall(0).args[0];
    expect(headCmd).to.be.instanceOf(HeadObjectCommand);
    expect(headCmd.input.Key).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/gpt-4.1.json.gz`);
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/gpt-4.1.json.gz`);
  });

  it('returns 400 for a model containing a path separator (no key probing)', async () => {
    const context = { ...baseContext, data: { model: 'foo/bar' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid model parameter');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('ignores a malformed date when model is supplied (model takes precedence)', async () => {
    const context = { ...baseContext, data: { model: 'gpt-4.1', date: 'garbage' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const headCmd = mockS3Send.getCall(0).args[0];
    expect(headCmd.input.Key).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/gpt-4.1.json.gz`);
  });

  const headCalls = () => mockS3Send.getCalls()
    .filter((c) => c.args[0] instanceof HeadObjectCommand);

  it('serves English with default locale fields when no locale is requested', async () => {
    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.requestedLocale).to.equal(null);
    expect(body.servedLocale).to.equal('default');
    expect(signedKey()).to.equal(FLAT_KEY);
    // Only the existence HEAD — no extra localized probe when locale is absent.
    expect(headCalls()).to.have.length(1);
  });

  it('serves the localized sibling when it exists (single HEAD, no English probe)', async () => {
    listResult = { CommonPrefixes: [weekPrefix('2026-W17')] };
    const context = { ...baseContext, data: { locale: 'ja_jp' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.requestedLocale).to.equal('ja_jp');
    expect(body.servedLocale).to.equal('ja_jp');
    const localizedKey = `brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.ja_jp.json.gz`;
    expect(signedKey()).to.equal(localizedKey);
    // The localized HEAD confirmed existence, so there is no redundant English HEAD.
    const heads = headCalls();
    expect(heads).to.have.length(1);
    expect(heads[0].args[0].input.Key).to.equal(localizedKey);
  });

  it('applies locale to an explicit week folder', async () => {
    const context = { ...baseContext, data: { week: '2026-W17', locale: 'fr_fr' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.servedLocale).to.equal('fr_fr');
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/2026-W17/data.fr_fr.json.gz`);
  });

  it('falls back to English when the localized sibling is missing (HEAD 404)', async () => {
    const notFoundError = new Error('Not Found');
    notFoundError.name = 'NotFound';
    // Localized HEAD 404s; the English existence HEAD succeeds.
    headBehavior = (command) => (command.input.Key.endsWith('data.ja_jp.json.gz')
      ? Promise.reject(notFoundError)
      : Promise.resolve({}));
    const context = { ...baseContext, data: { locale: 'ja_jp' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.requestedLocale).to.equal('ja_jp');
    expect(body.servedLocale).to.equal('default'); // fell back to English
    expect(signedKey()).to.equal(FLAT_KEY);
    // Two HEADs: localized (404) then the English existence check.
    const heads = headCalls();
    expect(heads).to.have.length(2);
    expect(heads[0].args[0].input.Key).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/data.ja_jp.json.gz`);
    expect(heads[1].args[0].input.Key).to.equal(FLAT_KEY);
    expect(mockLog.info).to.have.been.calledWithMatch(/falling back to English/);
  });

  it('falls back to English when the localized HEAD 404s via $metadata (no error name)', async () => {
    // Some S3 clients surface a missing object as an httpStatusCode, not a `NotFound`
    // name — that branch must fall back to English just the same.
    const statusError = new Error('Not Found');
    statusError.$metadata = { httpStatusCode: 404 };
    headBehavior = (command) => (command.input.Key.endsWith('data.ja_jp.json.gz')
      ? Promise.reject(statusError)
      : Promise.resolve({}));
    const context = { ...baseContext, data: { locale: 'ja_jp' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.servedLocale).to.equal('default'); // fell back to English
    expect(signedKey()).to.equal(FLAT_KEY);
    expect(mockLog.info).to.have.been.calledWithMatch(/falling back to English/);
  });

  it('rethrows a non-404 error from the localized HEAD (no silent English fallback)', async () => {
    // A NoSuchBucket/transient fault on the localized HEAD must NOT be swallowed as a
    // "missing localized file" — it rethrows into the shared handler so the real
    // failure surfaces instead of masquerading as an English fallback.
    const bucketError = new Error('bucket gone');
    bucketError.name = 'NoSuchBucket';
    headBehavior = (command) => (command.input.Key.endsWith('data.ja_jp.json.gz')
      ? Promise.reject(bucketError)
      : Promise.resolve({}));
    const context = { ...baseContext, data: { locale: 'ja_jp' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('S3 storage is not properly configured for this environment');
    expect(mockGetSignedUrl).not.to.have.been.called;
  });

  it('returns 404 when both the localized and English objects are missing', async () => {
    const notFoundError = new Error('Not Found');
    notFoundError.name = 'NotFound';
    headBehavior = () => Promise.reject(notFoundError); // every HEAD 404s
    const context = { ...baseContext, data: { locale: 'ja_jp' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(404);
    expect(mockGetSignedUrl).not.to.have.been.called;
  });

  it('ignores locale when model is supplied (model files are not localized)', async () => {
    const context = { ...baseContext, data: { model: 'gpt-4.1', locale: 'ja_jp' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.requestedLocale).to.equal(null);
    expect(body.servedLocale).to.equal('default');
    expect(signedKey()).to.equal(`brand_claims/llmo/${TEST_SITE_ID}/gpt-4.1.json.gz`);
    // Flat model path: exactly one HEAD, no localized probe and no listing.
    expect(mockS3Send).to.have.been.calledOnce;
    expect(mockS3Send.getCall(0).args[0]).to.be.instanceOf(HeadObjectCommand);
  });

  it('returns 400 for an invalid locale string', async () => {
    const context = { ...baseContext, data: { locale: 'japanese' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid locale parameter: expected e.g. ja_jp');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 400 for a locale with a path separator (no key probing)', async () => {
    const context = { ...baseContext, data: { locale: '../secret' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid locale parameter: expected e.g. ja_jp');
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 400 when locale has uppercase letters (strict lowercase only)', async () => {
    const context = { ...baseContext, data: { locale: 'JA_JP' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect(mockS3Send).not.to.have.been.called;
  });

  it('treats an empty locale as absent and serves English (no extra HEAD)', async () => {
    // `?locale=` -> hasText false -> useLocale false -> unchanged English behavior.
    const context = { ...baseContext, data: { locale: '' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.requestedLocale).to.equal(null);
    expect(body.servedLocale).to.equal('default');
    expect(headCalls()).to.have.length(1); // only the English existence HEAD
  });

  it('returns 400 for a whitespace-only locale (present but invalid)', async () => {
    // `?locale=%20%20` -> hasText true (not trimmed) -> validated -> rejected.
    const context = { ...baseContext, data: { locale: '  ' } };

    const result = await handleBrandClaims(context);

    expect(result.status).to.equal(400);
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 400 when S3 is not configured', async () => {
    const result = await handleBrandClaims({ ...baseContext, s3: null });
    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('S3 storage is not configured for this environment');
  });

  it('returns 400 when S3 client is not configured', async () => {
    const result = await handleBrandClaims({ ...baseContext, s3: { s3Client: null } });
    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('S3 storage is not configured for this environment');
  });

  it('returns 400 when S3 bucket is not configured', async () => {
    const context = { ...baseContext, s3: { ...baseContext.s3, s3Bucket: null } };
    const result = await handleBrandClaims(context);
    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('S3 bucket is not configured for this environment');
  });

  it('returns 404 when the resolved object does not exist (HeadObject NotFound)', async () => {
    const notFoundError = new Error('Not Found');
    notFoundError.name = 'NotFound';
    headBehavior = () => Promise.reject(notFoundError);

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(404);
    expect((await result.json()).message).to.equal(`Brand claims data not found for site ${TEST_SITE_ID}`);
    expect(mockGetSignedUrl).not.to.have.been.called;
    expect(mockLog.warn).to.have.been.calledWith(
      `Brand claims file not found for site ${TEST_SITE_ID}; tried ${FLAT_KEY}`,
    );
  });

  it('returns 404 when HeadObject error carries httpStatusCode 404', async () => {
    const err = new Error('Object not found');
    err.name = 'SomethingElse';
    err.$metadata = { httpStatusCode: 404 };
    headBehavior = () => Promise.reject(err);

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(404);
    expect(mockGetSignedUrl).not.to.have.been.called;
  });

  it('returns 400 when bucket not found (NoSuchBucket)', async () => {
    const noSuchBucketError = new Error('The specified bucket does not exist');
    noSuchBucketError.name = 'NoSuchBucket';
    headBehavior = () => Promise.reject(noSuchBucketError);

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(400);
    // Generic client message — the bucket name stays in the log, not the response.
    expect((await result.json()).message).to.equal('S3 storage is not properly configured for this environment');
    expect(mockLog.error).to.have.been.calledWith('S3 bucket test-bucket not found');
  });

  it('returns 500 with a generic message for other S3 errors (no raw detail leaked)', async () => {
    const accessDeniedError = new Error('Access denied');
    accessDeniedError.name = 'AccessDenied';
    headBehavior = () => Promise.reject(accessDeniedError);

    const result = await handleBrandClaims(baseContext);

    expect(result.status).to.equal(500);
    // The raw AWS message (recon primitive) is logged, never returned to the caller.
    expect((await result.json()).message).to.equal('Unable to retrieve brand claims');
    expect(mockLog.error).to.have.been.calledWith(
      `S3 error retrieving brand claims for site ${TEST_SITE_ID}: Access denied`,
    );
  });

  it('logs info with model name when model is specified', async () => {
    await handleBrandClaims({ ...baseContext, data: { model: 'gpt-4o-mini' } });
    expect(mockLog.info).to.have.been.calledWith(
      `Getting brand claims for site ${TEST_SITE_ID}, model: gpt-4o-mini`,
    );
  });

  it('logs info with default when no model is specified', async () => {
    await handleBrandClaims(baseContext);
    expect(mockLog.info).to.have.been.calledWith(
      `Getting brand claims for site ${TEST_SITE_ID}, model: default`,
    );
  });

  it('sets expiresAt approximately 1 hour in the future', async () => {
    const before = Date.now();
    const result = await handleBrandClaims(baseContext);
    const after = Date.now();

    const expiresAt = new Date((await result.json()).expiresAt).getTime();
    const oneHourMs = 60 * 60 * 1000;
    expect(expiresAt).to.be.at.least(before + oneHourMs);
    expect(expiresAt).to.be.at.most(after + oneHourMs);
  });
});

describe('handleBrandClaimsWeeks', () => {
  let handleBrandClaimsWeeks;
  let mockLog;
  let mockS3Send;
  let baseContext;
  let listBehavior; // () => Promise, controls the ListObjectsV2 call

  const mockHttpUtils = {
    ok: (data) => ({ status: 200, json: async () => data }),
    badRequest: (message) => ({ status: 400, json: async () => ({ message }) }),
    notFound: (message) => ({ status: 404, json: async () => ({ message }) }),
    internalServerError: (message) => ({ status: 500, json: async () => ({ message }) }),
  };

  before(async function loadModule() {
    this.timeout(10000);
    const mod = await esmock('../../../src/controllers/llmo/brand-claims.js', {
      '@adobe-aem-sites/spacecat-shared-http-utils': mockHttpUtils,
      ...authModuleMocks(),
    });
    handleBrandClaimsWeeks = (ctx, site = mockSite) => mod.handleBrandClaimsWeeks(ctx, site);
  });

  beforeEach(() => {
    mockLog = { info: sinon.stub(), error: sinon.stub(), warn: sinon.stub() };
    resetAuthStubs();
    listBehavior = () => Promise.resolve({ CommonPrefixes: [] });

    mockS3Send = sinon.stub().callsFake((command) => {
      if (command instanceof ListObjectsV2Command) {
        return listBehavior(command);
      }
      return Promise.resolve({});
    });

    baseContext = {
      log: mockLog,
      params: { siteId: TEST_SITE_ID },
      data: {},
      env: { ENV: 'dev' },
      dataAccess: mockDataAccess(),
      s3: { s3Client: { send: mockS3Send }, s3Bucket: 'test-bucket' },
    };
  });

  it('lists available weeks newest first', async () => {
    listBehavior = () => Promise.resolve({
      CommonPrefixes: [weekPrefix('2026-W15'), weekPrefix('2026-W17'), weekPrefix('2026-W16')],
    });

    const result = await handleBrandClaimsWeeks(baseContext);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.siteId).to.equal(TEST_SITE_ID);
    expect(body.weeks).to.deep.equal(['2026-W17', '2026-W16', '2026-W15']);
    expect(body.count).to.equal(3);
    expect(body.brandId).to.equal(null);

    const lists = s3Commands(mockS3Send, ListObjectsV2Command);
    expect(lists.map((cmd) => cmd.input.Prefix)).to.deep.equal([SITE_PREFIX]);
    lists.forEach((cmd) => expect(cmd.input.Delimiter).to.equal('/'));
  });

  it('ignores non-week folders', async () => {
    listBehavior = () => Promise.resolve({
      CommonPrefixes: [weekPrefix('archive'), weekPrefix('2026-W09'), weekPrefix('latest')],
    });

    const body = await (await handleBrandClaimsWeeks(baseContext)).json();
    expect(body.weeks).to.deep.equal(['2026-W09']);
    expect(body.count).to.equal(1);
  });

  it('returns an empty list (200) when no week folders exist', async () => {
    const result = await handleBrandClaimsWeeks(baseContext);
    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.weeks).to.deep.equal([]);
    expect(body.count).to.equal(0);
  });

  it('defaults to 15 weeks when no limit is supplied', async () => {
    listBehavior = () => Promise.resolve({
      CommonPrefixes: Array.from({ length: 30 }, (_, i) => weekPrefix(`2026-W${String(i + 1).padStart(2, '0')}`)),
    });

    const body = await (await handleBrandClaimsWeeks(baseContext)).json();
    expect(body.weeks).to.have.length(15);
    expect(body.weeks[0]).to.equal('2026-W30'); // newest
    expect(body.count).to.equal(15);
  });

  it('honors an explicit limit, clamped to the [1, 52] range', async () => {
    listBehavior = () => Promise.resolve({
      CommonPrefixes: Array.from({ length: 10 }, (_, i) => weekPrefix(`2026-W${String(i + 1).padStart(2, '0')}`)),
    });

    const body = await (await handleBrandClaimsWeeks({ ...baseContext, data: { limit: '3' } })).json();
    expect(body.weeks).to.deep.equal(['2026-W10', '2026-W09', '2026-W08']);
    expect(body.count).to.equal(3);
  });

  it('clamps a limit above the max to 52', async () => {
    listBehavior = () => Promise.resolve({
      CommonPrefixes: Array.from({ length: 60 }, (_, i) => weekPrefix(`2026-W${String(i + 1).padStart(2, '0')}`)),
    });

    const body = await (await handleBrandClaimsWeeks({ ...baseContext, data: { limit: '999' } })).json();
    expect(body.weeks).to.have.length(52);
  });

  it('falls back to the default limit for a non-numeric limit', async () => {
    listBehavior = () => Promise.resolve({
      CommonPrefixes: Array.from({ length: 20 }, (_, i) => weekPrefix(`2026-W${String(i + 1).padStart(2, '0')}`)),
    });

    const body = await (await handleBrandClaimsWeeks({ ...baseContext, data: { limit: 'abc' } })).json();
    expect(body.weeks).to.have.length(15);
  });

  it('warns when the listing is truncated', async () => {
    listBehavior = () => Promise.resolve({ IsTruncated: true, CommonPrefixes: [weekPrefix('2026-W17')] });

    const result = await handleBrandClaimsWeeks(baseContext);
    expect(result.status).to.equal(200);
    expect(mockLog.warn).to.have.been.calledWithMatch(/listing truncated/);
  });

  it('lists only the site weeks without a brandId, even when brand folders exist', async () => {
    listBehavior = listByPrefix({
      [BRANDS_PREFIX]: [brandFolder(TEST_BRAND_ID), brandFolder(OTHER_BRAND_ID)],
      [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W18')],
      [SITE_PREFIX]: [weekPrefix('2026-W17'), weekPrefix('2026-W16'), { Prefix: BRANDS_PREFIX }],
    });

    const result = await handleBrandClaimsWeeks(baseContext);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.brandId).to.equal(null);
    expect(body.weeks).to.deep.equal(['2026-W17', '2026-W16']);
    expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
      .to.deep.equal([SITE_PREFIX]);
    expect(authStubs.getBrandById).not.to.have.been.called;
  });

  it('returns 400 for a brandId that is not a UUID', async () => {
    const result = await handleBrandClaimsWeeks({ ...baseContext, data: { brandId: 'nope' } });

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Invalid brandId parameter: expected a UUID');
    expect(mockS3Send).not.to.have.been.called;
  });

  [
    ['a repeated query parameter', [TEST_BRAND_ID, OTHER_BRAND_ID]],
    ['a bracketed query parameter', [TEST_BRAND_ID]],
    ['an empty array', []],
    ['an object', { id: TEST_BRAND_ID }],
    ['a number', 42],
    ['a boolean', true],
  ].forEach(([label, brandId]) => {
    it(`returns 400 for brandId from ${label} without listing legacy weeks`, async () => {
      const result = await handleBrandClaimsWeeks({ ...baseContext, data: { brandId } });

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Invalid brandId parameter: expected a UUID');
      expect(authStubs.getBrandById).not.to.have.been.called;
      expect(mockS3Send).not.to.have.been.called;
    });
  });

  it('retains legacy site discovery for an empty brandId query parameter', async () => {
    listBehavior = () => Promise.resolve({ CommonPrefixes: [weekPrefix('2026-W17')] });

    const result = await handleBrandClaimsWeeks({ ...baseContext, data: { brandId: '' } });

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.brandId).to.equal(null);
    expect(body.weeks).to.deep.equal(['2026-W17']);
    expect(authStubs.getBrandById).not.to.have.been.called;
  });

  [
    `brandId=${TEST_BRAND_ID}&brandId=${OTHER_BRAND_ID}`,
    `brandId[]=${TEST_BRAND_ID}`,
    `brandId[0]=${TEST_BRAND_ID}`,
  ].forEach((query) => {
    it(`rejects array brandId parsed by request middleware: ${query}`, async () => {
      const handler = bodyData((request, context) => handleBrandClaimsWeeks(context));

      const result = await handler(new Request(`https://example.com/claims/weeks?${query}`), baseContext);

      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Invalid brandId parameter: expected a UUID');
      expect(mockS3Send).not.to.have.been.called;
    });
  });

  it('lowercases an explicit brandId and lists only that brand\'s weeks, never the site weeks', async () => {
    listBehavior = listByPrefix({
      [brandPrefix(TEST_BRAND_ID)]: [
        brandWeekPrefix(TEST_BRAND_ID, '2026-W15'),
        brandWeekPrefix(TEST_BRAND_ID, '2026-W18'),
      ],
      [SITE_PREFIX]: [weekPrefix('2026-W17'), weekPrefix('2026-W16')],
    });
    const context = { ...baseContext, data: { brandId: TEST_BRAND_ID.toUpperCase() } };

    const result = await handleBrandClaimsWeeks(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.brandId).to.equal(TEST_BRAND_ID);
    expect(body.weeks).to.deep.equal(['2026-W18', '2026-W15']);
    expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
      .to.deep.equal([brandPrefix(TEST_BRAND_ID), legacyBrandPrefix(TEST_BRAND_ID)]);
    expect(authStubs.getBrandById).to.have.been.calledWith('org-1', TEST_BRAND_ID);
  });

  it('merges the site weeks into the history of the site\'s only primary brand', async () => {
    authStubs.readPrimarySiteExecutionBinding.resolves({
      count: 1, brand: { id: TEST_BRAND_ID, status: 'active', baseSiteId: TEST_SITE_ID },
    });
    listBehavior = listByPrefix({
      [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W18')],
      [SITE_PREFIX]: [weekPrefix('2026-W17'), weekPrefix('2026-W18')],
    });

    const result = await handleBrandClaimsWeeks({
      ...baseContext, data: { brandId: TEST_BRAND_ID },
    });

    expect((await result.json()).weeks).to.deep.equal(['2026-W18', '2026-W17']);
    expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
      .to.deep.equal([brandPrefix(TEST_BRAND_ID), legacyBrandPrefix(TEST_BRAND_ID), SITE_PREFIX]);
  });

  it('returns 503 without listing when the site-history ownership lookup fails', async () => {
    authStubs.readPrimarySiteExecutionBinding.rejects(new Error('Failed to resolve brand for site'));

    const result = await handleBrandClaimsWeeks({
      ...baseContext, data: { brandId: TEST_BRAND_ID },
    });

    expect(result.status).to.equal(503);
    expect(mockS3Send).not.to.have.been.called;
  });

  [
    ['another brand holds the primary binding', { count: 1, brand: { id: OTHER_BRAND_ID, status: 'active', baseSiteId: TEST_SITE_ID } }],
    ['several primary brands share the site', { count: 2, brand: null }],
    ['the site has no primary binding', { count: 0, brand: null }],
  ].forEach(([label, primary]) => {
    it(`never lists the site weeks for the brand when ${label}`, async () => {
      authStubs.readPrimarySiteExecutionBinding.resolves(primary);
      listBehavior = listByPrefix({ [SITE_PREFIX]: [weekPrefix('2026-W17')] });

      const result = await handleBrandClaimsWeeks({
        ...baseContext, data: { brandId: TEST_BRAND_ID },
      });

      expect((await result.json()).weeks).to.deep.equal([]);
      expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
        .to.deep.equal([brandPrefix(TEST_BRAND_ID), legacyBrandPrefix(TEST_BRAND_ID)]);
    });
  });

  it('returns an empty list for an explicit brand with no run, and tolerates a listing without prefixes', async () => {
    listBehavior = () => Promise.resolve({});

    const context = { ...baseContext, data: { brandId: TEST_BRAND_ID } };
    const result = await handleBrandClaimsWeeks(context);

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.brandId).to.equal(TEST_BRAND_ID);
    expect(body.weeks).to.deep.equal([]);
  });

  it('does not discover weeks from sibling-brand or other-org prefixes', async () => {
    listBehavior = listByPrefix({
      [legacyBrandPrefix(OTHER_BRAND_ID)]: [weekPrefix('2026-W17')],
      [brandPrefix(OTHER_BRAND_ID)]: [brandWeekPrefix(OTHER_BRAND_ID, '2026-W18')],
      [brandPrefix(TEST_BRAND_ID, 'other-org')]: [weekPrefix('2026-W19')],
      [SITE_PREFIX]: [weekPrefix('2026-W20')],
    });

    const result = await handleBrandClaimsWeeks({
      ...baseContext, data: { brandId: TEST_BRAND_ID },
    });

    expect(result.status).to.equal(200);
    expect((await result.json()).weeks).to.deep.equal([]);
    expect(s3Commands(mockS3Send, ListObjectsV2Command).map((cmd) => cmd.input.Prefix))
      .to.deep.equal([brandPrefix(TEST_BRAND_ID), legacyBrandPrefix(TEST_BRAND_ID)]);
  });

  it('merges, deduplicates and sorts new and old same-brand weeks before limiting', async () => {
    listBehavior = listByPrefix({
      [brandPrefix(TEST_BRAND_ID)]: [
        brandWeekPrefix(TEST_BRAND_ID, '2026-W18'),
        brandWeekPrefix(TEST_BRAND_ID, '2026-W17'),
      ],
      [legacyBrandPrefix(TEST_BRAND_ID)]: ['2026-W19', '2026-W17', '2026-W16'].map(
        (week) => ({ Prefix: `${legacyBrandPrefix(TEST_BRAND_ID)}${week}/` }),
      ),
    });

    const result = await handleBrandClaimsWeeks({
      ...baseContext, data: { brandId: TEST_BRAND_ID, limit: '3' },
    });

    expect(result.status).to.equal(200);
    const body = await result.json();
    expect(body.brandId).to.equal(TEST_BRAND_ID);
    expect(body.weeks).to.deep.equal(['2026-W19', '2026-W18', '2026-W17']);
    expect(body.count).to.equal(3);
  });

  it('returns 500 rather than hiding a failed old-brand history listing', async () => {
    listBehavior = (command) => (command.input.Prefix === legacyBrandPrefix(TEST_BRAND_ID)
      ? Promise.reject(new Error('old history unavailable'))
      : Promise.resolve({ CommonPrefixes: [brandWeekPrefix(TEST_BRAND_ID, '2026-W17')] }));

    const result = await handleBrandClaimsWeeks({
      ...baseContext, data: { brandId: TEST_BRAND_ID },
    });

    expect(result.status).to.equal(500);
    expect((await result.json()).message).to.equal('Unable to list brand claims weeks');
  });
  it('returns the authorization error for an explicit brandId without listing', async () => {
    authStubs.getBrandById.resolves(null);
    const context = { ...baseContext, data: { brandId: TEST_BRAND_ID } };

    const result = await handleBrandClaimsWeeks(context);

    expect(result.status).to.equal(404);
    expect(mockS3Send).not.to.have.been.called;
  });

  it('returns 503 without listing when explicit-brand authorization has no PostgREST client', async () => {
    authStubs.requirePostgrest.returns({ status: 503, json: async () => ({}) });
    const context = { ...baseContext, data: { brandId: TEST_BRAND_ID } };

    const result = await handleBrandClaimsWeeks(context);

    expect(result.status).to.equal(503);
    expect(mockLog.error).to.have.been.calledWithMatch(/PostgREST client missing/);
    expect(authStubs.getBrandById).not.to.have.been.called;
    expect(mockS3Send).not.to.have.been.called;
  });

  it('validates weeks membership without repeating wrapper grant or flag evaluation', async () => {
    authStubs.listResourceIdsWithCapability.rejects(new Error('Wrapper owns grant admission'));
    authStubs.createLaunchDarklyClient.throws(new Error('Wrapper owns flag evaluation'));
    const context = {
      ...baseContext,
      attributes: {
        authInfo: facsAuthInfo({
          getProfile: () => ({ facs_enabled: false, sub: 'user-1' }),
        }),
      },
      data: { brandId: TEST_BRAND_ID },
    };

    const result = await handleBrandClaimsWeeks(context);

    expect(result.status).to.equal(200);
    expect(authStubs.getBrandById).to.have.been.calledWith('org-1', TEST_BRAND_ID);
    expect(authStubs.listResourceIdsWithCapability).not.to.have.been.called;
    expect(authStubs.createLaunchDarklyClient).not.to.have.been.called;
    expect(mockS3Send).to.have.been.called;
  });

  it('returns 500 when a week listing fails', async () => {
    listBehavior = (command) => (command.input.Prefix === SITE_PREFIX
      ? Promise.reject(new Error('list down'))
      : Promise.resolve({ CommonPrefixes: [] }));

    const result = await handleBrandClaimsWeeks(baseContext);

    expect(result.status).to.equal(500);
    expect((await result.json()).message).to.equal('Unable to list brand claims weeks');
  });

  it('returns 400 when S3 is not configured', async () => {
    const result = await handleBrandClaimsWeeks({ ...baseContext, s3: null });
    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('S3 storage is not configured for this environment');
  });

  it('returns 400 when S3 bucket is not configured', async () => {
    const ctx = { ...baseContext, s3: { ...baseContext.s3, s3Bucket: null } };
    const result = await handleBrandClaimsWeeks(ctx);
    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('S3 bucket is not configured for this environment');
  });

  it('returns 400 without leaking the bucket name when the bucket is missing', async () => {
    const err = new Error('The specified bucket does not exist');
    err.name = 'NoSuchBucket';
    listBehavior = () => Promise.reject(err);

    const result = await handleBrandClaimsWeeks(baseContext);
    expect(result.status).to.equal(400);
    const { message } = await result.json();
    expect(message).to.equal('S3 storage is not properly configured for this environment');
    expect(message).to.not.contain('test-bucket');
  });

  it('returns 500 (not 400) without leaking details for a server-side S3 error', async () => {
    const err = new Error('Access denied for arn:aws:iam::123:role/secret');
    err.name = 'AccessDenied';
    listBehavior = () => Promise.reject(err);

    const result = await handleBrandClaimsWeeks(baseContext);
    expect(result.status).to.equal(500);
    const { message } = await result.json();
    expect(message).to.equal('Unable to list brand claims weeks');
    expect(message).to.not.contain('Access denied');
    // The real error is still logged for operators.
    expect(mockLog.error).to.have.been.calledWithMatch(/S3 error listing brand claims weeks/);
  });
});

describe('handleRequestBrandClaims (on-demand, LLMO-7263)', () => {
  let handleRequestBrandClaims;
  let sandbox;
  let sqsSend;
  let postSlackMessage;
  let site;
  let context;

  let getLatestAudit;
  const BRAND = '0b4dd2c4-5c8e-4f3a-9a77-1c2d3e4f5a6b';

  const httpUtils = {
    accepted: (body) => ({ status: 202, json: async () => body }),
    badRequest: (message) => ({ status: 400, json: async () => ({ message }) }),
    notFound: (message) => ({ status: 404, json: async () => ({ message }) }),
    internalServerError: (message) => ({ status: 500, json: async () => ({ message }) }),
    createResponse: (body, status, headers) => ({ status, headers, json: async () => body }),
  };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    sqsSend = sandbox.stub().resolves();
    postSlackMessage = sandbox.stub().resolves();
    // Default: no prior brand-claims audit → not in cooldown.
    getLatestAudit = sandbox.stub().resolves(null);
    resetAuthStubs();
    authStubs.getBrandById.resolves({ id: BRAND, baseSiteId: 'site-1', status: 'active' });

    const mod = await esmock('../../../src/controllers/llmo/brand-claims.js', {
      ...authModuleMocks(),
      '@adobe-aem-sites/spacecat-shared-http-utils': httpUtils,
      '../../../src/utils/slack/base.js': { postSlackMessage },
    });
    handleRequestBrandClaims = mod.handleRequestBrandClaims;

    site = {
      getId: () => 'site-1',
      getOrganizationId: () => 'org-1',
      getBaseURL: () => 'https://acme.example',
      getLatestAuditByAuditType: (...args) => getLatestAudit(...args),
    };
    context = {
      log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      sqs: { sendMessage: sqsSend },
      dataAccess: mockDataAccess(),
      env: {
        AUDIT_JOBS_QUEUE_URL: 'audit-q',
        SLACK_BRAND_CLAIMS_REQUEST_CHANNEL_ID: 'C123',
        SLACK_BOT_TOKEN: 'xoxb-1',
      },
      attributes: {
        authInfo: {
          getProfile: () => ({ trial_email: 'ada@example.com', first_name: 'Ada', last_name: 'Lovelace' }),
        },
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('triggers the brand-claims audit with onDemand and notifies Slack (202)', async () => {
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(sqsSend).to.have.been.calledOnce;
    const [queueUrl, msg] = sqsSend.getCall(0).args;
    expect(queueUrl).to.equal('audit-q');
    expect(msg.type).to.equal('brand-claims');
    expect(msg.siteId).to.equal('site-1');
    expect(msg.onDemand).to.equal(true);
    expect(msg.auditContext).to.deep.equal({ trigger: 'on-demand-brand-claims' });
    expect(postSlackMessage).to.have.been.calledOnce;
    // The alert carries only the coarse internal/external signal, not the requester's
    // name or email. Default profile is a non-Adobe trial address, so: external.
    const text = postSlackMessage.getCall(0).args[1];
    expect(text).to.include('by an external user');
    expect(text).to.not.include('Ada');
    expect(text).to.not.include('ada@example.com');
  });

  it('passes an authorized brandId to the audit worker, lowercased', async () => {
    context.data = { brandId: BRAND.toUpperCase() };
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(authStubs.getBrandById).to.have.been.calledWith('org-1', BRAND);
    const [, msg] = sqsSend.getCall(0).args;
    expect(msg).to.deep.equal({
      type: 'brand-claims',
      siteId: 'site-1',
      brandId: BRAND,
      onDemand: true,
      auditContext: { trigger: 'on-demand-brand-claims' },
    });
    expect(postSlackMessage.getCall(0).args[1]).to.include(`(site-1, brand ${BRAND})`);
  });

  [null, ''].forEach((none) => {
    it(`omits brandId and skips brand lookup when brandId is ${JSON.stringify(none)}`, async () => {
      context.data = { brandId: none };
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(202);
      expect(authStubs.getBrandById).to.not.have.been.called;
      const [, msg] = sqsSend.getCall(0).args;
      expect(msg).to.not.have.property('brandId');
    });
  });

  ['not-a-uuid', '   ', 42, {}].forEach((bad) => {
    it(`rejects an invalid brandId (${JSON.stringify(bad)}) with 400 and does not enqueue`, async () => {
      context.data = { brandId: bad };
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(400);
      expect((await result.json()).message).to.equal('Invalid brandId parameter: expected a UUID');
      expect(authStubs.getBrandById).to.not.have.been.called;
      expect(getLatestAudit).to.not.have.been.called;
      expect(sqsSend).to.not.have.been.called;
      expect(postSlackMessage).to.not.have.been.called;
    });
  });

  it('treats a null JSON body as no brand', async () => {
    context.data = null;
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(sqsSend.getCall(0).args[1]).to.not.have.property('brandId');
  });

  it('rethrows an unexpected brandId read error', async () => {
    context.data = {
      get brandId() {
        throw new TypeError('boom');
      },
    };
    await expect(handleRequestBrandClaims(context, site)).to.be.rejectedWith(TypeError, 'boom');
    expect(sqsSend).to.not.have.been.called;
  });

  [
    ['not found in the site org (foreign org)', null],
    ['deleted', { id: BRAND, baseSiteId: 'site-1', status: 'deleted' }],
    ['linked but not primary', {
      id: BRAND, baseSiteId: 'other-site', siteIds: ['site-1'], status: 'active',
    }],
    ['primary but pending', { id: BRAND, baseSiteId: 'site-1', status: 'pending' }],
  ].forEach(([label, brand]) => {
    it(`returns 404 without queue or Slack side effects when the brand is ${label}`, async () => {
      authStubs.getBrandById.resolves(brand);
      context.data = { brandId: BRAND };
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(404);
      expect((await result.json()).message).to.equal('Brand not found');
      expect(sqsSend).to.not.have.been.called;
      expect(postSlackMessage).to.not.have.been.called;
      expect(getLatestAudit).to.not.have.been.called;
    });
  });

  it('returns 503 without side effects when the brand lookup fails', async () => {
    authStubs.getBrandById.rejects(new Error('db down'));
    context.data = { brandId: BRAND };
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(503);
    expect(getLatestAudit).to.not.have.been.called;
    expect(sqsSend).to.not.have.been.called;
    expect(postSlackMessage).to.not.have.been.called;
  });

  it('returns 503 without side effects when PostgREST is unavailable', async () => {
    authStubs.requirePostgrest.returns({ status: 503, json: async () => ({}) });
    context.data = { brandId: BRAND };
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(503);
    expect(authStubs.getBrandById).to.not.have.been.called;
    expect(getLatestAudit).to.not.have.been.called;
    expect(sqsSend).to.not.have.been.called;
    expect(postSlackMessage).to.not.have.been.called;
  });

  it('labels an adobe.com requester as internal', async () => {
    context.attributes.authInfo.getProfile = () => ({ trial_email: 'ada@adobe.com', first_name: 'Ada', last_name: 'Lovelace' });
    await handleRequestBrandClaims(context, site);
    const text = postSlackMessage.getCall(0).args[1];
    expect(text).to.include('by an internal user');
    expect(text).to.not.include('Ada');
  });

  it('labels an adobetest.com requester as internal', async () => {
    context.attributes.authInfo.getProfile = () => ({ trial_email: 'exc-locuser-en+t2e@adobetest.com' });
    await handleRequestBrandClaims(context, site);
    expect(postSlackMessage.getCall(0).args[1]).to.include('by an internal user');
  });

  it('labels an Adobe subdomain requester as internal', async () => {
    context.attributes.authInfo.getProfile = () => ({ preferred_username: 'ops@geo.adobe.com' });
    await handleRequestBrandClaims(context, site);
    expect(postSlackMessage.getCall(0).args[1]).to.include('by an internal user');
  });

  it('classifies via preferred_username when trial_email is absent', async () => {
    context.attributes.authInfo.getProfile = () => ({ preferred_username: 'grace@example.com' });
    await handleRequestBrandClaims(context, site);
    expect(postSlackMessage.getCall(0).args[1]).to.include('by an external user');
  });

  it('omits the "by" clause when the profile has no email (only a name)', async () => {
    context.attributes.authInfo.getProfile = () => ({ first_name: 'Ada', last_name: 'Lovelace' });
    await handleRequestBrandClaims(context, site);
    const text = postSlackMessage.getCall(0).args[1];
    expect(text).to.not.include(' by ');
    expect(text).to.not.include('Ada');
  });

  it('omits the "by" clause when the only email-like value has no domain (bare IMS GUID)', async () => {
    context.attributes.authInfo.getProfile = () => ({ email: '6E3D1F2A0B9C4D5E7F8A9B0C' });
    await handleRequestBrandClaims(context, site);
    // A bare GUID has no '@', so there is no domain to classify — the alert stays
    // unlabelled rather than guessing internal/external.
    expect(postSlackMessage.getCall(0).args[1]).to.not.include(' by ');
  });

  it('omits the "by" clause when no identity is available', async () => {
    delete context.attributes;
    await handleRequestBrandClaims(context, site);
    const text = postSlackMessage.getCall(0).args[1];
    expect(text).to.not.include(' by ');
    expect(text).to.include('(site-1).');
  });

  it('omits the "by" clause when the profile lookup throws (fail-safe)', async () => {
    context.attributes.authInfo.getProfile = () => {
      throw new Error('boom');
    };
    await handleRequestBrandClaims(context, site);
    expect(postSlackMessage.getCall(0).args[1]).to.not.include(' by ');
  });

  it('returns 500 when AUDIT_JOBS_QUEUE_URL is not configured', async () => {
    context.env.AUDIT_JOBS_QUEUE_URL = undefined;
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(500);
    expect(sqsSend).to.not.have.been.called;
  });

  it('returns 500 (not 400) when the SQS enqueue fails', async () => {
    sqsSend.rejects(new Error('sqs down'));
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(500);
    expect(postSlackMessage).to.not.have.been.called;
  });

  it('still succeeds when the Slack notification fails (best-effort)', async () => {
    postSlackMessage.rejects(new Error('slack down'));
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(sqsSend).to.have.been.calledOnce;
  });

  it('skips Slack when not configured but still triggers the audit', async () => {
    context.env.SLACK_BOT_TOKEN = undefined;
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(sqsSend).to.have.been.calledOnce;
    expect(postSlackMessage).to.not.have.been.called;
  });

  it('returns 429 and does not enqueue when the last run is within 7 days', async () => {
    const ranAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(); // 2 days ago
    getLatestAudit.resolves({ getAuditedAt: () => ranAt });
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(429);
    expect(getLatestAudit).to.have.been.calledWith('brand-claims');
    expect(result.headers).to.have.property('Retry-After');
    const body = await result.json();
    expect(body.siteId).to.equal('site-1');
    expect(body).to.have.property('availableAt');
    expect(body).to.not.have.property('brandId');
    expect(sqsSend).to.not.have.been.called;
    expect(postSlackMessage).to.not.have.been.called;
  });

  it('proceeds (202) when the last run is older than 7 days', async () => {
    const ranAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(); // 8 days ago
    getLatestAudit.resolves({ getAuditedAt: () => ranAt });
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(sqsSend).to.have.been.calledOnce;
  });

  it('does not tag the Slack alert "(re-run)" on a first-ever run (no prior audit)', async () => {
    await handleRequestBrandClaims(context, site);
    expect(postSlackMessage.getCall(0).args[1]).to.not.include('(re-run)');
  });

  it('tags the Slack alert "(re-run)" when a prior (cooldown-cleared) audit exists', async () => {
    const ranAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString(); // 8 days ago
    getLatestAudit.resolves({ getAuditedAt: () => ranAt });
    await handleRequestBrandClaims(context, site);
    expect(postSlackMessage.getCall(0).args[1])
      .to.include('On-demand Brand Claims requested (re-run) for');
  });

  it('proceeds (202) at the 7-day boundary (cooldown uses strict <)', async () => {
    // Exactly 7 days ago: elapsed is >= COOLDOWN_MS (never < it), so strict `<`
    // lets the request through rather than blocking on the boundary.
    const ranAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    getLatestAudit.resolves({ getAuditedAt: () => ranAt });
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(sqsSend).to.have.been.calledOnce;
  });

  it('fails open (202) when the cooldown lookup throws', async () => {
    getLatestAudit.rejects(new Error('db down'));
    const result = await handleRequestBrandClaims(context, site);
    expect(result.status).to.equal(202);
    expect(sqsSend).to.have.been.calledOnce;
    expect(context.log.warn).to.have.been.called;
  });

  describe('per-(site, brand) cooldown', () => {
    const OTHER_BRAND = '1c5ee3d5-6d9f-4a4b-8b88-2d3e4f5a6b7c';
    const DAY_MS = 24 * 60 * 60 * 1000;
    const NOW_MS = Date.parse('2026-11-13T12:00:00.000Z');
    const daysAgo = (n) => new Date(NOW_MS - n * DAY_MS).toISOString();
    const audit = (days, auditResult) => ({
      getAuditedAt: () => daysAgo(days),
      getAuditResult: () => auditResult,
    });
    let allBySiteIdAndAuditType;
    let clock;

    afterEach(() => {
      clock.restore();
    });

    beforeEach(() => {
      clock = sinon.useFakeTimers({ now: NOW_MS, toFake: ['Date'] });
      context.data = { brandId: BRAND };
      allBySiteIdAndAuditType = sandbox.stub().resolves([]);
      context.dataAccess.Audit = { allBySiteIdAndAuditType };
    });

    it('returns 429 when the latest site audit is for the same brand (no window query)', async () => {
      getLatestAudit.resolves(audit(2, { brandId: BRAND }));
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(429);
      const body = await result.json();
      expect(body.brandId).to.equal(BRAND);
      expect(allBySiteIdAndAuditType).to.not.have.been.called;
      expect(sqsSend).to.not.have.been.called;
    });

    [
      ['has no getAuditResult', { getAuditedAt: () => daysAgo(2) }],
      ['has a null auditResult', audit(2, null)],
      ['has no brandId in auditResult', audit(2, { onDemand: true })],
    ].forEach(([label, legacy]) => {
      it(`returns 429 when the latest site audit ${label} (legacy audits count for every brand)`, async () => {
        getLatestAudit.resolves(legacy);
        const result = await handleRequestBrandClaims(context, site);
        expect(result.status).to.equal(429);
        expect(allBySiteIdAndAuditType).to.not.have.been.called;
        expect(sqsSend).to.not.have.been.called;
      });
    });

    it('proceeds (202) when only another brand ran within 7 days', async () => {
      getLatestAudit.resolves(audit(1, { brandId: OTHER_BRAND }));
      allBySiteIdAndAuditType.resolves([audit(1, { brandId: OTHER_BRAND })]);
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(202);
      expect(allBySiteIdAndAuditType).to.have.been.calledOnce;
      const [siteId, auditType, options] = allBySiteIdAndAuditType.getCall(0).args;
      expect(siteId).to.equal('site-1');
      expect(auditType).to.equal('brand-claims');
      expect(options.order).to.equal('desc');
      expect(options.between.attribute).to.equal('auditedAt');
      expect(Date.parse(options.between.end) - Date.parse(options.between.start))
        .to.equal(7 * DAY_MS);
      expect(sqsSend).to.have.been.calledOnce;
      expect(sqsSend.getCall(0).args[1].brandId).to.equal(BRAND);
    });

    it('returns 429 with the matching brand audit time when another brand ran more recently', async () => {
      const matching = audit(3, { brandId: BRAND });
      getLatestAudit.resolves(audit(1, { brandId: OTHER_BRAND }));
      allBySiteIdAndAuditType.resolves([audit(1, { brandId: OTHER_BRAND }), matching]);
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(429);
      const body = await result.json();
      expect(Date.parse(body.availableAt))
        .to.equal(Date.parse(matching.getAuditedAt()) + 7 * DAY_MS);
      expect(sqsSend).to.not.have.been.called;
    });

    it('ignores a matching window result that is already outside 7 days', async () => {
      getLatestAudit.resolves(audit(1, { brandId: OTHER_BRAND }));
      allBySiteIdAndAuditType.resolves([audit(8, { brandId: BRAND })]);
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(202);
    });

    it('proceeds (202) when the window query returns nothing', async () => {
      getLatestAudit.resolves(audit(1, { brandId: OTHER_BRAND }));
      allBySiteIdAndAuditType.resolves(null);
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(202);
    });

    it('skips the window query when the latest site audit is older than 7 days', async () => {
      getLatestAudit.resolves(audit(8, { brandId: OTHER_BRAND }));
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(202);
      expect(allBySiteIdAndAuditType).to.not.have.been.called;
      expect(postSlackMessage.getCall(0).args[1]).to.include('(re-run)');
    });

    it('fails open (202) when the window query throws', async () => {
      getLatestAudit.resolves(audit(1, { brandId: OTHER_BRAND }));
      allBySiteIdAndAuditType.rejects(new Error('db down'));
      const result = await handleRequestBrandClaims(context, site);
      expect(result.status).to.equal(202);
      expect(context.log.warn).to.have.been.called;
    });
  });
});

describe('handleBrandClaimsFeedback', () => {
  const EVENT_ID = '11111111-1111-4111-8111-111111111111';
  const BRAND_ID = '22222222-2222-4222-8222-222222222222';
  const ORG_ID = '33333333-3333-4333-8333-333333333333';
  const SITE_ID = '44444444-4444-4444-8444-444444444444';

  let handleBrandClaimsFeedback;
  let sandbox;
  let s3Send;
  let getBrandById;
  let context;
  let site;
  let MockPutObjectCommand;
  let MockGetObjectCommand;

  const httpUtils = {
    accepted: (body) => ({ status: 202, json: async () => body }),
    badRequest: (message) => ({ status: 400, json: async () => ({ message }) }),
    notFound: (message) => ({ status: 404, json: async () => ({ message }) }),
    internalServerError: (message) => ({ status: 500, json: async () => ({ message }) }),
    createResponse: (body, status) => ({ status, json: async () => body }),
  };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    s3Send = sandbox.stub().resolves({});
    getBrandById = sandbox.stub().resolves({
      id: BRAND_ID,
      name: 'Acme',
      baseSiteId: SITE_ID,
      siteIds: [SITE_ID],
    });

    const mod = await esmock('../../../src/controllers/llmo/brand-claims.js', {
      '@adobe-aem-sites/spacecat-shared-http-utils': httpUtils,
      '../../../src/support/brands-storage.js': { getBrandById },
    });
    handleBrandClaimsFeedback = mod.handleBrandClaimsFeedback;
    MockPutObjectCommand = function PutObjectCommand(input) {
      this.input = input;
      this.type = 'put';
    };
    MockGetObjectCommand = function GetObjectCommand(input) {
      this.input = input;
      this.type = 'get';
    };

    site = {
      getId: () => SITE_ID,
      getOrganizationId: () => ORG_ID,
    };
    context = {
      data: {
        eventId: EVENT_ID,
        brandId: BRAND_ID,
        rating: 'down',
        comment: 'The recommendations need more context.',
      },
      dataAccess: {
        Organization: {
          findById: sandbox.stub().resolves({
            getName: () => 'Acme Corp',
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
        PutObjectCommand: MockPutObjectCommand,
        GetObjectCommand: MockGetObjectCommand,
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('writes an encrypted, contextual product-feedback record and returns 202', async () => {
    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(202);
    expect(s3Send).to.have.been.calledTwice;
    const markerCommand = s3Send.firstCall.args[0];
    expect(markerCommand.input.Key).to.equal(
      `product_feedback/brand_claims/idempotency/${EVENT_ID}.json`,
    );
    const command = s3Send.secondCall.args[0];
    expect(command.input).to.include({
      Bucket: 'learning-bucket',
      ContentType: 'application/json',
      ServerSideEncryption: 'AES256',
      IfNoneMatch: '*',
    });
    expect(command.input.Key).to.match(
      new RegExp(`^product_feedback/brand_claims/down/paid/\\d{4}-\\d{2}-\\d{2}/\\d{17}_${EVENT_ID}\\.json$`),
    );
    const record = JSON.parse(command.input.Body);
    expect(record).to.include({
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'brand_claims',
      feedbackScope: 'report',
      entryPoint: 'report_overview',
      id: EVENT_ID,
      rating: 'down',
      note: 'The recommendations need more context.',
      organizationId: ORG_ID,
      customerName: 'Acme Corp',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Acme',
      tier: 'paid',
    });
    const expectedAbvId = `abv_${createHmac('sha256', 'shared-secret')
      .update('user-123@AdobeID')
      .digest('hex')
      .slice(0, 12)}`;
    expect(record.abv_id).to.equal(expectedAbvId);
  });

  it('stores claim-cluster feedback under the claim-specific prefix', async () => {
    const result = await handleBrandClaimsFeedback({
      ...context,
      data: {
        ...context.data,
        feedbackScope: 'claim_cluster',
        entryPoint: 'claim_inline',
        clusterId: 'cluster-123',
        claimText: 'Lovesac products are modular.',
        model: 'chatgpt',
        sourceFile: 'brand_claims/llmo/site/week/data.json.gz',
      },
    }, site);

    expect(result.status).to.equal(202);
    const command = s3Send.secondCall.args[0];
    expect(command.input.Key).to.match(
      new RegExp(`^product_feedback/brand_claims/claim_cluster/down/paid/\\d{4}-\\d{2}-\\d{2}/\\d{17}_${EVENT_ID}\\.json$`),
    );
    expect(JSON.parse(command.input.Body)).to.include({
      feedbackScope: 'claim_cluster',
      entryPoint: 'claim_inline',
      clusterId: 'cluster-123',
      claimText: 'Lovesac products are modular.',
      model: 'chatgpt',
      sourceFile: 'brand_claims/llmo/site/week/data.json.gz',
    });
  });

  it('defaults legacy claim-cluster feedback to the claim-details entry point', async () => {
    const result = await handleBrandClaimsFeedback({
      ...context,
      data: {
        ...context.data,
        feedbackScope: 'claim_cluster',
        clusterId: 'cluster-123',
        claimText: 'Lovesac products are modular.',
      },
    }, site);

    expect(result.status).to.equal(202);
    expect(JSON.parse(s3Send.secondCall.args[0].input.Body)).to.include({
      feedbackScope: 'claim_cluster',
      entryPoint: 'claim_details',
    });
  });

  it('omits the explicit encryption header for a local S3 emulator', async () => {
    const result = await handleBrandClaimsFeedback({
      ...context,
      env: {
        ...context.env,
        AWS_ENDPOINT_URL_S3: 'http://localhost:9100',
      },
    }, site);

    expect(result.status).to.equal(202);
    expect(s3Send.firstCall.args[0].input).not.to.have.property('ServerSideEncryption');
    expect(s3Send.secondCall.args[0].input).not.to.have.property('ServerSideEncryption');
  });

  it('rejects invalid ids, rating, and comment shape before writing', async () => {
    const results = await Promise.all([
      { ...context.data, eventId: 'bad' },
      { ...context.data, eventId: '00000000-0000-0000-0000-000000000000' },
      { ...context.data, eventId: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' },
      { ...context.data, brandId: 'bad' },
      { ...context.data, rating: 'neutral' },
      { ...context.data, comment: 42 },
      { ...context.data, feedbackScope: 'other' },
      { ...context.data, entryPoint: 'other' },
      { ...context.data, entryPoint: null },
      { ...context.data, entryPoint: 'claim_inline' },
      {
        ...context.data,
        feedbackScope: 'claim_cluster',
        entryPoint: 'report_overview',
        clusterId: 'cluster-1',
        claimText: 'Claim',
      },
      { ...context.data, clusterId: 'cluster-1' },
      {
        ...context.data,
        feedbackScope: 'claim_cluster',
        clusterId: '',
        claimText: 'Claim',
      },
      {
        ...context.data,
        feedbackScope: 'claim_cluster',
        clusterId: 'cluster-1',
        claimText: '',
      },
    ].map((data) => handleBrandClaimsFeedback({ ...context, data }, site)));
    expect(results.map((result) => result.status)).to.deep.equal([
      400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400, 400,
    ]);
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects comments over 4000 characters', async () => {
    const result = await handleBrandClaimsFeedback({
      ...context,
      data: { ...context.data, comment: 'x'.repeat(4001) },
    }, site);

    expect(result.status).to.equal(413);
    expect(s3Send).not.to.have.been.called;
  });

  it('returns 404 when the brand does not belong to the site organization', async () => {
    getBrandById.resolves(null);
    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(404);
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects a brand that is not linked to the report site', async () => {
    getBrandById.resolves({
      id: BRAND_ID,
      name: 'Acme',
      baseSiteId: '55555555-5555-4555-8555-555555555555',
      siteIds: [],
    });

    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(400);
    expect((await result.json()).message).to.equal('Brand does not belong to this site');
    expect(s3Send).not.to.have.been.called;
  });

  it('fails closed when the shared bucket or hash salt is not configured', async () => {
    const result = await handleBrandClaimsFeedback({
      ...context,
      env: { ...context.env, ABV_ID_HASH_SALT: undefined },
    }, site);

    expect(result.status).to.equal(500);
    expect(s3Send).not.to.have.been.called;
  });

  it('fails closed when the caller has no stable identity', async () => {
    context.attributes.authInfo.getProfile = () => ({});

    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(500);
    expect(s3Send).not.to.have.been.called;
  });

  it('treats a duplicate event id as an idempotent success', async () => {
    const markerRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'brand_claims',
      feedbackScope: 'report',
      id: EVENT_ID,
      timestamp: '2026-09-15T23:59:59.000Z',
      rating: 'up',
      abv_id: `abv_${createHmac('sha256', 'shared-secret')
        .update('user-123@AdobeID')
        .digest('hex')
        .slice(0, 12)}`,
      organizationId: ORG_ID,
      customerName: 'Acme Corp',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Acme',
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

    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(202);
    expect((await result.json()).id).to.equal(EVENT_ID);
    const recordCommand = s3Send.thirdCall.args[0];
    expect(recordCommand.input.Key).to.equal(
      `product_feedback/brand_claims/up/paid/2026-09-15/20260915235959000_${EVENT_ID}.json`,
    );
    expect(JSON.parse(recordCommand.input.Body)).to.deep.equal(markerRecord);
  });

  it('rejects an idempotency marker from a different feedback entry point', async () => {
    const markerRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'brand_claims',
      feedbackScope: 'claim_cluster',
      entryPoint: 'claim_details',
      id: EVENT_ID,
      timestamp: '2026-09-15T23:59:59.000Z',
      rating: 'down',
      abv_id: `abv_${createHmac('sha256', 'shared-secret')
        .update('user-123@AdobeID')
        .digest('hex')
        .slice(0, 12)}`,
      organizationId: ORG_ID,
      customerName: 'Acme Corp',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Acme',
      tier: 'paid',
      clusterId: 'cluster-123',
      claimText: 'Lovesac products are modular.',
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

    const result = await handleBrandClaimsFeedback({
      ...context,
      data: {
        ...context.data,
        feedbackScope: 'claim_cluster',
        entryPoint: 'claim_inline',
        clusterId: 'cluster-123',
        claimText: 'Lovesac products are modular.',
      },
    }, site);

    expect(result.status).to.equal(500);
  });

  it('rejects an idempotency marker owned by another tenant', async () => {
    const markerRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'brand_claims',
      id: EVENT_ID,
      timestamp: '2026-09-15T23:59:59.000Z',
      rating: 'up',
      abv_id: 'abv_other',
      organizationId: '99999999-9999-4999-8999-999999999999',
      customerName: 'Other',
      imsOrgId: null,
      siteId: '88888888-8888-4888-8888-888888888888',
      brandId: '77777777-7777-4777-8777-777777777777',
      brand: 'Other',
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

    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(500);
    expect(s3Send).to.have.been.calledTwice;
  });

  it('returns a generic 500 when the S3 write fails', async () => {
    s3Send.rejects(new Error('secret bucket detail'));

    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(500);
    expect((await result.json()).message).to.equal('Unable to submit Brand Claims feedback');
  });

  it('does not write a false free tier when entitlement lookup fails', async () => {
    context.dataAccess.Entitlement.findByOrganizationIdAndProductCode
      .rejects(new Error('entitlement unavailable'));

    const result = await handleBrandClaimsFeedback(context, site);

    expect(result.status).to.equal(500);
    expect(s3Send).not.to.have.been.called;
  });
});

describe('loadBrandClaimsReport', () => {
  let loadBrandClaimsReport;
  let send;
  let context;
  let objects; // key -> Buffer body; HEAD succeeds only for these keys
  let weeksByPrefix;

  const brandKey = (week) => `${brandPrefix(TEST_BRAND_ID)}${week}/data.json.gz`;
  const report = { report_id: 'r-0123456789abcdef', clusters: [{ claim_key: 'c-0123456789abcdef' }] };
  const body = (bytes) => ({ Body: { transformToByteArray: async () => bytes } });

  before(async function loadModule() {
    this.timeout(10000);
    const mod = await esmock('../../../src/controllers/llmo/brand-claims.js', {
      '@adobe-aem-sites/spacecat-shared-http-utils': {
        ok: (data) => ({ status: 200, json: async () => data }),
        badRequest: (message) => ({ status: 400, json: async () => ({ message }) }),
        notFound: (message) => ({ status: 404, json: async () => ({ message }) }),
        internalServerError: (message) => ({ status: 500, json: async () => ({ message }) }),
        createResponse: (data, status) => ({ status, json: async () => data }),
      },
      ...authModuleMocks(),
    });
    loadBrandClaimsReport = mod.loadBrandClaimsReport;
  });

  beforeEach(() => {
    resetAuthStubs();
    objects = { [brandKey('2026-W18')]: gzipSync(Buffer.from(JSON.stringify(report))) };
    weeksByPrefix = { [brandPrefix(TEST_BRAND_ID)]: [brandWeekPrefix(TEST_BRAND_ID, '2026-W18')] };
    send = sinon.stub().callsFake((command) => {
      if (command instanceof ListObjectsV2Command) {
        return listByPrefix(weeksByPrefix)(command);
      }
      if (command instanceof HeadObjectCommand) {
        return existingKeys(Object.keys(objects))(command);
      }
      if (command instanceof S3GetObjectCommand) {
        return Promise.resolve(body(objects[command.input.Key]));
      }
      return Promise.reject(new Error('unexpected command'));
    });
    context = {
      log: { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() },
      dataAccess: mockDataAccess(),
      s3: { s3Client: { send }, s3Bucket: 'test-bucket' },
    };
  });

  it('loads and inflates the brand report for an explicit week', async () => {
    const result = await loadBrandClaimsReport(context, mockSite, TEST_BRAND_ID, '2026-W18');
    expect(result.denied).to.equal(null);
    expect(result.brand.id).to.equal(TEST_BRAND_ID);
    expect(result.report).to.deep.equal(report);
    expect(s3Commands(send, ListObjectsV2Command)).to.have.length(0);
    expect(s3Commands(send, S3GetObjectCommand)[0].input).to.deep.equal({ Bucket: 'test-bucket', Key: brandKey('2026-W18') });
  });

  it('loads the newest week when none is given, and accepts an uncompressed body', async () => {
    weeksByPrefix[brandPrefix(TEST_BRAND_ID)].push(brandWeekPrefix(TEST_BRAND_ID, '2026-W19'));
    objects[brandKey('2026-W19')] = Buffer.from(JSON.stringify({ ...report, report_id: 'r-1111111111111111' }));
    const result = await loadBrandClaimsReport(context, mockSite, TEST_BRAND_ID);
    expect(result.report.report_id).to.equal('r-1111111111111111');
  });

  it('returns report_not_found when no candidate exists', async () => {
    const { denied, report: loaded } = await loadBrandClaimsReport(context, mockSite, TEST_BRAND_ID, '2026-W01');
    expect(denied.status).to.equal(404);
    expect((await denied.json()).code).to.equal('report_not_found');
    expect(loaded).to.equal(null);
  });

  it('passes through a brand authorization denial without reading S3', async () => {
    authStubs.getBrandById.resolves(null);
    const { denied } = await loadBrandClaimsReport(context, mockSite, TEST_BRAND_ID, '2026-W18');
    expect(denied.status).to.equal(404);
    expect(send).not.to.have.been.called;
  });

  it('returns 500 when report storage is not configured', async () => {
    const { denied } = await loadBrandClaimsReport({ ...context, s3: {} }, mockSite, TEST_BRAND_ID);
    expect(denied.status).to.equal(500);
  });

  [
    ['malformed JSON', () => gzipSync(Buffer.from('{not json'))],
    ['a JSON array', () => gzipSync(Buffer.from('[]'))],
    ['JSON null', () => Buffer.from('null')],
    ['an oversized object', () => Buffer.alloc(32 * 1024 * 1024 + 1)],
  ].forEach(([label, bytes]) => {
    it(`returns 503 for ${label}`, async () => {
      objects[brandKey('2026-W18')] = bytes();
      const { denied } = await loadBrandClaimsReport(context, mockSite, TEST_BRAND_ID, '2026-W18');
      expect(denied.status).to.equal(503);
      expect(context.log.error).to.have.been.called;
    });
  });

  it('rejects a declared oversized object without reading its body', async () => {
    const transformToByteArray = sinon.stub();
    const destroy = sinon.stub();
    send.withArgs(sinon.match.instanceOf(S3GetObjectCommand)).resolves({
      ContentLength: 32 * 1024 * 1024 + 1,
      Body: { transformToByteArray, destroy },
    });
    const { denied } = await loadBrandClaimsReport(context, mockSite, TEST_BRAND_ID, '2026-W18');
    expect(denied.status).to.equal(503);
    expect(transformToByteArray).not.to.have.been.called;
    expect(destroy).to.have.been.calledOnce;
  });
});
