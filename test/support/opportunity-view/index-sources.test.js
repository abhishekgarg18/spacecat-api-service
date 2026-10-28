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

import { inspect } from 'node:util';
import { expect } from 'chai';
import esmock from 'esmock';
import sinon from 'sinon';
import { Response } from '@adobe/fetch';
import { LaunchDarklyClient } from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import {
  CARD_FIELDS_CONCURRENCY,
  CARD_FIELDS_MAX_IDS,
  CARD_FIELDS_SELECT,
  CARD_THUMBNAIL_MAX_LENGTH,
  COUNT_RPC_CONCURRENCY,
  COUNT_RPC_MAX_IDS,
  COUNT_RPC_NAME,
  OPPORTUNITY_ATTRIBUTES,
  evaluateCardFlags,
  isIndexRejection,
  loadActiveSuggestionCounts,
  loadCardFields,
  loadOrgSites,
  loadTrialTier,
  readSiteRecords,
  readViewerImsOrgId,
  toCardFields,
} from '../../../src/support/opportunity-view/index-sources.js';

const ORG = '019e0a31-6c20-7f10-9b2d-3a41d6c0e001';
const BRAND = '019ee4aa-0000-7000-8000-000000000b01';
const SITE_1 = '019ee4aa-0000-7000-8000-000000000a01';
const SITE_2 = '019ee4aa-0000-7000-8000-000000000a02';
const SITE_3 = '019ee4aa-0000-7000-8000-000000000a03';
const ACTIVE = ['NEW', 'IN_PROGRESS', 'PENDING_VALIDATION', 'APPROVED', 'ERROR'];
const VIEWER_IDENT = '0123456789ABCDEF01234567';
const VIEWER_ORG = `${VIEWER_IDENT}@AdobeOrg`;
const OTHER_IDENT = '89ABCDEF0123456789ABCDEF';

const llmoTenant = (id) => ({ id, entitlement: { productCode: 'LLMO' } });

/** The `AuthInfo` accessors `readViewerImsOrgId` reads, over a session token payload. */
function authInfoFake(profile, type = 'jwt') {
  return {
    getType: () => type,
    getProfile: () => profile,
    isS2SConsumer: () => profile?.is_s2s_consumer,
    isS2SAdmin: () => profile?.is_s2s_admin,
  };
}

const uuid = (n) => `019ee51b-0000-7000-8000-${String(n).padStart(12, '0')}`;
const ids = (count, from = 1) => Array.from({ length: count }, (_, i) => uuid(from + i));

function opportunityEntity(overrides = {}) {
  const record = {
    id: uuid(1),
    siteId: SITE_1,
    type: 'faq',
    status: 'NEW',
    title: 'Title',
    tags: ['isElmo'],
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
  return {
    getId: () => record.id,
    getSiteId: () => record.siteId,
    getType: () => record.type,
    getStatus: () => record.status,
    getTitle: () => record.title,
    getTags: () => record.tags,
    getCreatedAt: () => record.createdAt,
    getUpdatedAt: () => record.updatedAt,
  };
}

function siteEntity(id, baseURL, config = { dataFolder: 'f', brand: 'b' }) {
  return {
    getId: () => id,
    getBaseURL: () => baseURL,
    getConfig: () => ({
      getLlmoDataFolder: () => config?.dataFolder,
      getLlmoBrand: () => config?.brand,
    }),
  };
}

const rpcRows = (list, value = 1) => list.map((id) => ({
  opportunity_id: id, suggestion_count: value,
}));
const tick = () => new Promise((resolve) => {
  setTimeout(resolve, 2);
});

describe('opportunity index sources: card mode reads', () => {
  let sandbox;
  let log;
  let client;
  let select;
  let inIds;
  let variation;
  let createFrom;
  let context;
  let organization;
  let Entitlement;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { warn: sandbox.stub() };
    inIds = sandbox.stub().callsFake(async (column, chunk) => ({
      data: chunk.map((id) => ({ id, recommendations: ['one'] })),
    }));
    select = sandbox.stub().returns({ in: inIds });
    client = { from: sandbox.stub().returns({ select }) };
    variation = sandbox.stub().resolves(false);
    createFrom = sandbox.stub(LaunchDarklyClient, 'createFrom').returns({ variation });
    context = { env: { AWS_ENV: 'dev' }, log };
    organization = { getId: () => ORG, getImsOrgId: () => 'routed@AdobeOrg' };
    Entitlement = {
      findByOrganizationIdAndProductCode: sandbox.stub().resolves({ getTier: () => 'FREE_TRIAL' }),
    };
  });

  afterEach(() => sandbox.restore());

  describe('toCardFields', () => {
    it('projects recommendation count and traffic, with exact true and non-null V2 detection', () => {
      expect(toCardFields({
        recommendations: ['a', 'b'],
        projectedTrafficLost: 10,
        projectedTrafficValue: 0,
        scrapeForbidden: true,
        totalTags: 0,
        tagsWithFixes: null,
      })).to.deep.equal({
        thumbnail: null,
        recommendations: 2,
        projectedTrafficLost: 10,
        projectedTrafficValue: 0,
        scrapeForbidden: true,
        metaTagsV2: true,
      });
      expect(toCardFields({ recommendations: [], totalTags: null, tagsWithFixes: [] }))
        .to.deep.include({ recommendations: 0, scrapeForbidden: false, metaTagsV2: true });
      expect(toCardFields({ totalTags: undefined, tagsWithFixes: 0 }).metaTagsV2).to.equal(true);
    });

    it('keeps an already-normalized https URL, up to the length cap', () => {
      const thumbnail = 'https://www.example.com/images/opportunity.png';
      expect(toCardFields({ thumbnail }).thumbnail).to.equal(thumbnail);
      const longest = `https://www.example.com/${'a'.repeat(CARD_THUMBNAIL_MAX_LENGTH - 24)}`;
      expect(longest).to.have.length(CARD_THUMBNAIL_MAX_LENGTH);
      expect(toCardFields({ thumbnail: longest }).thumbnail).to.equal(longest);
    });

    it('returns the normalized URL, never the stored text', () => {
      expect(toCardFields({ thumbnail: '  https://cdn.example.com/a.png\n' }).thumbnail)
        .to.equal('https://cdn.example.com/a.png');
      expect(toCardFields({ thumbnail: 'https://cdn.example.com/my image.png' }).thumbnail)
        .to.equal('https://cdn.example.com/my%20image.png');
      expect(toCardFields({ thumbnail: 'https://cdn.example.com/a.png"onerror="x' }).thumbnail)
        .to.equal('https://cdn.example.com/a.png%22onerror=%22x');
      expect(toCardFields({ thumbnail: 'HTTPS://WWW.EXAMPLE.COM/a.png' }).thumbnail)
        .to.equal('https://www.example.com/a.png');
    });

    it('applies the length cap to the normalized URL', () => {
      // Within the cap as stored, over it once each space is percent-encoded.
      const spaced = `https://www.example.com/${' a'.repeat(1000)}`;
      expect(spaced.length).to.be.at.most(CARD_THUMBNAIL_MAX_LENGTH);
      expect(toCardFields({ thumbnail: spaced }).thumbnail).to.equal(null);
    });

    [
      '', ' ', null, undefined, 123, {},
      'http://www.example.com/images/opportunity.png',
      'data:image/png;base64,iVBORw0KGgo=',
      'ftp://www.example.com/images/opportunity.png',
      // Built in parts: the lint rule `no-script-url` forbids the literal.
      ['javascript', ':alert(1)'].join(''),
      'https://trusted.example.com@evil.example.com/a.png',
      'https://user:secret@www.example.com/a.png',
      // The URL parser leaves these raw in the href; `format: uri` rejects them.
      'https://cdn.example.com/a|b.png',
      'https://cdn.example.com/a.png?v={1}',
      'https://cdn.example.com/a[1].png',
      'https://cdn.example.com/a%zz.png',
      'https://cdn.example.com/a.png#x#y',
      '/images/opportunity.png',
      'not a url',
      `https://www.example.com/${'a'.repeat(CARD_THUMBNAIL_MAX_LENGTH)}`,
    ].forEach((thumbnail) => {
      it(`normalizes thumbnail ${inspect(thumbnail).slice(0, 60)} to null`, () => {
        expect(toCardFields({ thumbnail }).thumbnail).to.equal(null);
      });
    });

    [undefined, null, {}, 'text', 0].forEach((recommendations) => {
      it(`does not count non-array recommendations ${inspect(recommendations)}`, () => {
        expect(toCardFields({ recommendations, totalTags: null, tagsWithFixes: null }))
          .to.deep.include({ recommendations: null, scrapeForbidden: false, metaTagsV2: false });
        expect(toCardFields({}).metaTagsV2).to.equal(false);
      });
    });

    [1, 'true', false, null].forEach((scrapeForbidden) => {
      it(`does not treat ${inspect(scrapeForbidden)} as scrapeForbidden`, () => {
        expect(toCardFields({ scrapeForbidden }).scrapeForbidden).to.equal(false);
      });
    });
  });

  describe('loadCardFields', () => {
    it('reads distinct ids in bounded chunks using only the documented JSON paths', async () => {
      const list = ids(201);
      const fields = await loadCardFields(client, [...list, list[0]], { log });
      expect(CARD_FIELDS_MAX_IDS).to.equal(100);
      expect(CARD_FIELDS_CONCURRENCY).to.equal(3);
      expect(CARD_FIELDS_SELECT).to.equal([
        'id', 'thumbnail:data->thumbnail', 'recommendations:guidance->recommendations',
        'projectedTrafficLost:data->projectedTrafficLost',
        'projectedTrafficValue:data->projectedTrafficValue',
        'scrapeForbidden:data->scrapeForbidden',
        'totalTags:data->total_tags', 'tagsWithFixes:data->tags_with_fixes',
      ].join(','));
      expect(client.from).to.have.callCount(3);
      client.from.getCalls().forEach((call) => expect(call.args).to.deep.equal(['opportunities']));
      select.getCalls().forEach((call) => expect(call.args).to.deep.equal([CARD_FIELDS_SELECT]));
      expect(inIds.getCalls().map((call) => call.args)).to.deep.equal([
        ['id', list.slice(0, 100)], ['id', list.slice(100, 200)], ['id', list.slice(200)],
      ]);
      expect([...fields.keys()]).to.deep.equal(list);
      expect(fields.get(list[0]).recommendations).to.equal(1);
      expect(log.warn).to.not.have.been.called;
    });

    it('ignores malformed rows and tolerates a missing id in the response', async () => {
      inIds.resolves({
        data: [null, false, 1, 'text', {}, { id: 123 }, { id: uuid(1), recommendations: [] }],
      });
      const fields = await loadCardFields(client, ids(2));
      expect([...fields.keys()]).to.deep.equal([uuid(1)]);
      expect(fields.get(uuid(1)).recommendations).to.equal(0);
    });

    it('makes no call with no ids, even without a client', async () => {
      expect(await loadCardFields(client, [])).to.deep.equal(new Map());
      expect(await loadCardFields(undefined, [])).to.deep.equal(new Map());
      expect(client.from).to.not.have.been.called;
    });

    [undefined, {}, { from: true }].forEach((missing) => {
      it(`degrades when the client has no usable from method: ${inspect(missing)}`, async () => {
        expect(await loadCardFields(missing, ids(1), { log })).to.equal(null);
        expect(log.warn).to.have.been.calledOnce;
        expect(log.warn.firstCall.args[0]).to.equal('[opportunity-view-index] card fields unavailable');
        expect(await loadCardFields(missing, ids(1))).to.equal(null);
        expect(await loadCardFields(missing, ids(1), { log: {} })).to.equal(null);
      });
    });

    [
      ['Error response', () => ({ error: new Error('failed'), data: [] })],
      ['plain object error', () => ({ error: { code: '57014' }, data: [] })],
      ['non-array data', () => ({ data: {} })],
      ['missing data', () => ({})],
      ['null response', () => null],
      ['undefined response', () => undefined],
    ].forEach(([name, response]) => {
      it(`degrades the whole read on ${name} and logs one warning`, async () => {
        inIds.onFirstCall().resolves({ data: [{ id: uuid(1) }] });
        inIds.onSecondCall().resolves(response());
        expect(await loadCardFields(client, ids(101), { log })).to.equal(null);
        expect(log.warn).to.have.been.calledOnce;
        expect(log.warn.firstCall.args[1]).to.deep.include({ chunks: 2 });
      });
    });

    it('keeps the code and message of a plain-object PostgREST error in the warning', async () => {
      inIds.resolves({ error: { code: '57014', message: 'canceling statement due to statement timeout' }, status: 500 });
      expect(await loadCardFields(client, ids(1), { log })).to.equal(null);
      expect(log.warn.firstCall.args[1]).to.deep.include({
        chunks: 1, code: '57014', status: 500, message: 'canceling statement due to statement timeout',
      });
    });

    [undefined, ''].forEach((message) => {
      it(`names a generic failure when a plain-object error carries ${inspect(message)} as message`, async () => {
        inIds.resolves({ error: { code: 'PGRST000', message } });
        expect(await loadCardFields(client, ids(1), { log })).to.equal(null);
        expect(log.warn.firstCall.args[1]).to.deep.include({ code: 'PGRST000', message: 'Card fields read failed' });
      });
    });

    it('bounds concurrent chunk reads to three and waits for every chunk', async () => {
      let inFlight = 0;
      let peak = 0;
      inIds.callsFake(async (column, chunk) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick();
        inFlight -= 1;
        return { data: chunk.map((id) => ({ id })) };
      });
      expect((await loadCardFields(client, ids(401))).size).to.equal(401);
      expect(peak).to.equal(3);
      expect(inFlight).to.equal(0);
    });
  });

  it('passes custom suggestion statuses to the RPC and preserves the default active set', async () => {
    client.rpc = sandbox.stub().resolves({ data: rpcRows(ids(1)) });
    const statuses = ['FIXED', 'SKIPPED'];
    expect((await loadActiveSuggestionCounts(client, ids(1), { statuses })).failed).to.equal(false);
    expect((await loadActiveSuggestionCounts(client, ids(1))).failed).to.equal(false);
    expect(client.rpc.firstCall.args).to.deep.equal([
      COUNT_RPC_NAME, { p_opportunity_ids: ids(1), p_statuses: statuses },
    ]);
    expect(client.rpc.secondCall.args[1].p_statuses).to.deep.equal(ACTIVE);
  });

  describe('evaluateCardFlags', () => {
    it('uses the routed organization and brand primary site in the exact multi-context', async () => {
      variation.onCall(0).resolves(true);
      variation.onCall(1).resolves(false);
      variation.onCall(2).resolves(true);
      variation.onCall(3).resolves(true);
      const brand = { baseSiteId: SITE_1, baseUrl: 'https://brand.com' };
      expect(await evaluateCardFlags(context, { organization, brand })).to.deep.equal({
        flags: { metaTags: true, contentFreshness: false, contentCoverage: true },
        gatingSkipped: true,
        failed: false,
        viewer: 'none',
      });
      expect(createFrom).to.have.been.calledOnceWithExactly(context);
      const multi = {
        kind: 'multi',
        environment: { key: 'dev', name: 'dev' },
        organization: { key: ORG, name: ORG, identityProviderId: 'routed@AdobeOrg' },
        site: { key: SITE_1, name: 'https://brand.com', baseUrl: 'https://brand.com' },
      };
      expect(variation.getCalls().map((call) => call.args)).to.deep.equal([
        ['FT_LLMO-2717', multi, null], ['FT_LLMO-4911', multi, null],
        ['FT_LLMO-2275', multi, null], ['FT_LLMO-3771', multi, null],
      ]);
      expect(log.warn).to.not.have.been.called;
    });

    it('uses the siteId site as the site context, over the brand primary site', async () => {
      const brand = { baseSiteId: SITE_1, baseUrl: 'https://brand.com' };
      const site = { id: SITE_2, baseURL: 'https://site.com' };
      await evaluateCardFlags(context, { organization, brand, site });
      expect(variation.firstCall.args[1].site).to.deep.equal({
        key: SITE_2, name: 'https://site.com', baseUrl: 'https://site.com',
      });
    });

    it('sends no site context for a siteId site without a base URL, not the brand primary', async () => {
      const brand = { baseSiteId: SITE_1, baseUrl: 'https://brand.com' };
      await evaluateCardFlags(context, { organization, brand, site: { id: SITE_2, baseURL: '' } });
      expect(variation.firstCall.args[1]).to.not.have.property('site');
    });

    [
      ['all brands', null],
      ['no primary site', { baseUrl: 'https://brand.com' }],
      ['no primary URL', { baseSiteId: SITE_1 }],
      ['blank primary URL', { baseSiteId: SITE_1, baseUrl: '' }],
    ].forEach(([name, brand]) => {
      it(`omits the site context for ${name} and blank IMS org`, async () => {
        organization.getImsOrgId = () => '';
        const result = await evaluateCardFlags(context, { organization, brand });
        expect(result).to.deep.equal({
          flags: { metaTags: false, contentFreshness: false, contentCoverage: false },
          gatingSkipped: false,
          failed: false,
          viewer: 'none',
        });
        expect(variation.firstCall.args[1]).to.deep.equal({
          kind: 'multi',
          environment: { key: 'dev', name: 'dev' },
          organization: { key: ORG, name: ORG },
        });
      });
    });

    it('reads only the flag whose evaluation rejects as off, and keeps the others', async () => {
      variation.callsFake(async (key) => {
        if (key === 'FT_LLMO-4911') {
          throw new Error('SDK unavailable');
        }
        return true;
      });
      expect(await evaluateCardFlags(context, { organization, brand: null })).to.deep.equal({
        flags: { metaTags: true, contentFreshness: false, contentCoverage: true },
        gatingSkipped: true,
        failed: true,
        viewer: 'none',
      });
      expect(log.warn).to.have.been.calledOnceWith(
        '[opportunity-view-index] card flags read as off',
        {
          unavailable: ['FT_LLMO-4911'],
          rejections: [{
            flag: 'FT_LLMO-4911', name: 'Error', code: null, status: null, message: 'SDK unavailable',
          }],
        },
      );
    });

    it('reads every flag as off when every evaluation rejects', async () => {
      variation.rejects(new Error('SDK unavailable'));
      expect(await evaluateCardFlags(context, { organization, brand: null })).to.deep.equal({
        flags: { metaTags: false, contentFreshness: false, contentCoverage: false },
        gatingSkipped: false,
        failed: true,
        viewer: 'none',
      });
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[1].unavailable).to.have.length(4);
      expect(log.warn.firstCall.args[1].rejections.map((r) => r.flag))
        .to.deep.equal(log.warn.firstCall.args[1].unavailable);
    });

    it('normalizes an IMS org stored without its auth source, as summarizationGA does', async () => {
      organization.getImsOrgId = () => 'routed';
      await evaluateCardFlags(context, { organization, brand: null });
      expect(variation.firstCall.args[1].organization.identityProviderId).to.equal('routed@AdobeOrg');
    });

    it('omits the IMS identity when the organization has no IMS accessor', async () => {
      delete organization.getImsOrgId;
      await evaluateCardFlags(context, { organization, brand: null });
      expect(variation.firstCall.args[1].organization).to.deep.equal({ key: ORG, name: ORG });
    });

    ['FT_LLMO-2717', 'FT_LLMO-4911', 'FT_LLMO-2275', 'FT_LLMO-3771'].forEach((key, index) => {
      it(`reads an unavailable ${key} as off and reports failure`, async () => {
        variation.resolves(true);
        variation.onCall(index).resolves(null);
        const result = await evaluateCardFlags(context, { organization, brand: null });
        const values = [true, true, true, true];
        values[index] = false;
        expect(result).to.deep.equal({
          flags: { metaTags: values[0], contentFreshness: values[1], contentCoverage: values[2] },
          gatingSkipped: values[3],
          failed: true,
          viewer: 'none',
        });
        expect(log.warn).to.have.been.calledOnceWithExactly('[opportunity-view-index] card flags read as off', { unavailable: [key] });
      });
    });

    ['factory throws', 'missing env', 'missing AWS_ENV'].forEach((failure) => {
      it(`degrades all flags and logs warnings when ${failure}`, async () => {
        if (failure === 'factory throws') {
          createFrom.throws(new Error('SDK unavailable'));
        }
        if (failure === 'missing env') {
          delete context.env;
        }
        if (failure === 'missing AWS_ENV') {
          context.env = {};
        }
        expect(await evaluateCardFlags(context, { organization, brand: null })).to.deep.equal({
          flags: { metaTags: false, contentFreshness: false, contentCoverage: false },
          gatingSkipped: false,
          failed: true,
          viewer: 'none',
        });
        expect(log.warn).to.have.been.calledTwice;
        expect(log.warn.firstCall.args[0]).to.equal('[opportunity-view-index] card flags unavailable');
        if (failure.startsWith('missing')) {
          expect(createFrom).to.not.have.been.called;
        }
      });
    });

    describe('viewer context', () => {
      const brand = { baseSiteId: SITE_1, baseUrl: 'https://brand.com' };
      const existing = {
        kind: 'multi',
        environment: { key: 'dev', name: 'dev' },
        organization: { key: ORG, name: ORG, identityProviderId: 'routed@AdobeOrg' },
        site: { key: SITE_1, name: 'https://brand.com', baseUrl: 'https://brand.com' },
      };

      it('adds the session IMS org as the viewer and leaves every existing kind unchanged', async () => {
        context.attributes = { authInfo: authInfoFake({ tenants: [llmoTenant(VIEWER_IDENT)] }) };
        const result = await evaluateCardFlags(context, { organization, brand });
        const viewer = { key: VIEWER_ORG, identityProviderId: VIEWER_ORG };
        expect(result.viewer).to.equal('session');
        expect(variation.callCount).to.equal(4);
        variation.getCalls().forEach((call) => {
          expect(call.args[1]).to.deep.equal({ ...existing, viewer });
        });
      });

      it('reads the viewer through the real AuthInfo of a user session, and none for an S2S consumer', async () => {
        const session = new AuthInfo().withType('jwt').withAuthenticated(true)
          .withProfile({ tenants: [llmoTenant(VIEWER_IDENT)] });
        context.attributes = { authInfo: session };
        expect((await evaluateCardFlags(context, { organization, brand })).viewer).to.equal('session');
        expect(variation.firstCall.args[1].viewer).to.deep.equal({
          key: VIEWER_ORG, identityProviderId: VIEWER_ORG,
        });

        variation.resetHistory();
        context.attributes = {
          authInfo: new AuthInfo().withType('jwt').withAuthenticated(true)
            .withProfile({ is_s2s_consumer: true, tenants: [llmoTenant(VIEWER_IDENT)] }),
        };
        expect((await evaluateCardFlags(context, { organization, brand })).viewer).to.equal('none');
        expect(variation.firstCall.args[1]).to.deep.equal(existing);
      });

      it('sends the viewer on "All brands", where no site is sent', async () => {
        context.attributes = { authInfo: authInfoFake({ tenants: [llmoTenant(VIEWER_IDENT)] }) };
        await evaluateCardFlags(context, { organization, brand: null });
        expect(variation.firstCall.args[1]).to.not.have.property('site');
        expect(variation.firstCall.args[1].viewer).to.deep.equal({
          key: VIEWER_ORG, identityProviderId: VIEWER_ORG,
        });
      });

      [
        ['no auth info', undefined],
        ['an S2S consumer', authInfoFake({ is_s2s_consumer: true, tenants: [llmoTenant(VIEWER_IDENT)] })],
        ['a session without an LLMO tenant', authInfoFake({ tenants: [] })],
      ].forEach(([name, authInfo]) => {
        it(`sends exactly the existing context without a viewer for ${name}`, async () => {
          context.attributes = { authInfo };
          const result = await evaluateCardFlags(context, { organization, brand });
          expect(result.failed).to.equal(false);
          expect(result.viewer).to.equal('none');
          expect(variation.callCount).to.equal(4);
          variation.getCalls().forEach((call) => {
            expect(call.args[1]).to.deep.equal(existing);
          });
          expect(log.warn).to.not.have.been.called;
        });
      });
    });

    it('degrades safely without a logger or warn method', async () => {
      createFrom.throws(new Error('SDK unavailable'));
      delete context.log;
      const withoutLogger = await evaluateCardFlags(context, { organization, brand: null });
      expect(withoutLogger.failed).to.equal(true);
      context.log = {};
      const withoutWarn = await evaluateCardFlags(context, { organization, brand: null });
      expect(withoutWarn.failed).to.equal(true);
    });
  });

  describe('readViewerImsOrgId', () => {
    it('reads the first LLMO tenant as the IMS org, as the UI does', () => {
      expect(readViewerImsOrgId(authInfoFake({
        tenants: [
          { id: OTHER_IDENT, entitlement: { productCode: 'ASO' } },
          llmoTenant(VIEWER_IDENT),
          llmoTenant(OTHER_IDENT),
        ],
      }))).to.equal(VIEWER_ORG);
    });

    it('keeps one auth source suffix and the tenant id casing', () => {
      expect(readViewerImsOrgId(authInfoFake({ tenants: [llmoTenant(VIEWER_ORG)] })))
        .to.equal(VIEWER_ORG);
      const lower = VIEWER_IDENT.toLowerCase();
      expect(readViewerImsOrgId(authInfoFake({ tenants: [llmoTenant(`${lower}@adobeorg`)] })))
        .to.equal(`${lower}@AdobeOrg`);
    });

    it('prefers the ims_org_id claim of a local no-login token', () => {
      expect(readViewerImsOrgId(authInfoFake({
        ims_org_id: 'LOCAL@AdobeOrg', tenants: [llmoTenant(VIEWER_IDENT)],
      }))).to.equal('LOCAL@AdobeOrg');
    });

    [
      ['a blank ims_org_id claim', { ims_org_id: '', tenants: [llmoTenant(VIEWER_IDENT)] }],
      // The UI throws for a null claim without trying the tenants, so the server sends no viewer.
      ['a null ims_org_id claim', { ims_org_id: null, tenants: [llmoTenant(VIEWER_IDENT)] }],
      ['a padded ims_org_id claim', { ims_org_id: ' LOCAL@AdobeOrg ', tenants: [] }],
      ['a non-string ims_org_id claim', { ims_org_id: 42, tenants: [] }],
      ['no LLMO tenant', { tenants: [{ id: VIEWER_IDENT, entitlement: { productCode: 'ASO' } }] }],
      ['a tenant without an entitlement', { tenants: [{ id: VIEWER_IDENT }, null] }],
      ['no tenants claim', {}],
      ['a non-array tenants claim', { tenants: 'nope' }],
      ['a malformed first LLMO tenant id', { tenants: [llmoTenant('not-an-org')] }],
      ['a malformed later LLMO tenant id', { tenants: [llmoTenant(VIEWER_IDENT), llmoTenant(7)] }],
    ].forEach(([name, profile]) => {
      it(`answers null for ${name}`, () => {
        expect(readViewerImsOrgId(authInfoFake(profile))).to.equal(null);
      });
    });

    [
      ['no auth info', undefined],
      ['an auth info without accessors', {}],
      ['a scoped API key', authInfoFake({ tenants: [llmoTenant(VIEWER_IDENT)] }, 'scopedApiKey')],
      ['an S2S consumer', authInfoFake({ is_s2s_consumer: true, tenants: [llmoTenant(VIEWER_IDENT)] })],
      ['an S2S admin', authInfoFake({ is_s2s_admin: true, tenants: [llmoTenant(VIEWER_IDENT)] })],
      ['a session without a profile', { getType: () => 'jwt' }],
    ].forEach(([name, authInfo]) => {
      it(`answers null for ${name}`, () => {
        expect(readViewerImsOrgId(authInfo)).to.equal(null);
      });
    });
  });

  describe('loadTrialTier', () => {
    it('reads the routed organization LLMO tier', async () => {
      expect(await loadTrialTier(Entitlement, ORG, { log }))
        .to.deep.equal({ tier: 'FREE_TRIAL', failed: false });
      expect(Entitlement.findByOrganizationIdAndProductCode)
        .to.have.been.calledOnceWithExactly(ORG, 'LLMO');
    });

    [
      ['no entitlement', () => null],
      ['missing getter', () => ({})],
      ['blank tier', () => ({ getTier: () => '' })],
      ['null tier', () => ({ getTier: () => null })],
    ].forEach(([name, entitlement]) => {
      it(`returns a known null tier for ${name}`, async () => {
        Entitlement.findByOrganizationIdAndProductCode.resolves(entitlement());
        expect(await loadTrialTier(Entitlement, ORG)).to.deep.equal({ tier: null, failed: false });
        expect(log.warn).to.not.have.been.called;
      });
    });

    it('degrades and warns on a failed entitlement read', async () => {
      Entitlement.findByOrganizationIdAndProductCode.rejects(new Error('unavailable'));
      expect(await loadTrialTier(Entitlement, ORG, { log }))
        .to.deep.equal({ tier: null, failed: true });
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[0]).to.equal('[opportunity-view-index] entitlement unavailable');
    });

    it('degrades a missing collection or lookup method with optional logging', async () => {
      expect(await loadTrialTier(undefined, ORG, { log }))
        .to.deep.equal({ tier: null, failed: true });
      expect(log.warn).to.have.been.calledOnce;
      expect(await loadTrialTier({}, ORG)).to.deep.equal({ tier: null, failed: true });
      expect(await loadTrialTier({}, ORG, { log: {} })).to.deep.equal({ tier: null, failed: true });
    });
  });
});

describe('opportunity index sources: loadOrgSites', () => {
  it('returns the organization\'s sites in the order the collection gave them', async () => {
    const sites = [siteEntity(SITE_2, 'https://b.com'), siteEntity(SITE_1, 'https://a.com')];
    const Site = { allByOrganizationId: sinon.stub().resolves(sites) };
    expect(await loadOrgSites(Site, ORG)).to.equal(sites);
    expect(Site.allByOrganizationId).to.have.been.calledOnceWithExactly(ORG);
  });

  [
    ['the read throws', () => sinon.stub().rejects(new Error('boom'))],
    ['the read does not return a list', () => sinon.stub().resolves(null)],
  ].forEach(([name, allByOrganizationId]) => {
    it(`answers input-unavailable when ${name}`, async () => {
      const error = await loadOrgSites({ allByOrganizationId: allByOrganizationId() }, ORG)
        .catch((e) => e);
      expect(error.viewFailure).to.equal('input-unavailable');
    });
  });
});

describe('opportunity index sources: readSiteRecords', () => {
  const sites = [{ id: SITE_1 }, { id: SITE_2 }];

  it('reads each site once, projected to the eight columns and filtered by status', async () => {
    const Opportunity = {
      allByIndexKeys: sinon.stub().resolves([]),
      findById: sinon.stub(),
      allBySiteId: sinon.stub(),
    };
    await readSiteRecords({ Opportunity, sites });
    expect(Opportunity.allByIndexKeys).to.have.callCount(2);
    expect(Opportunity.allByIndexKeys.firstCall.args[0]).to.deep.equal({ siteId: SITE_1 });
    expect(Opportunity.allByIndexKeys.secondCall.args[0]).to.deep.equal({ siteId: SITE_2 });
    const { attributes, where } = Opportunity.allByIndexKeys.firstCall.args[1];
    expect(attributes).to.deep.equal([
      'opportunityId', 'siteId', 'type', 'status', 'title', 'tags', 'createdAt', 'updatedAt',
    ]);
    expect(attributes).to.deep.equal(OPPORTUNITY_ATTRIBUTES);
    // The eligibility test needs the tags and each row carries them.
    expect(attributes).to.include('tags');
    ['data', 'guidance', 'description'].forEach((heavy) => {
      expect(attributes).to.not.include(heavy);
    });
    const operators = { in: sinon.stub().returns('in-clause') };
    expect(where({ status: 'status-attribute' }, operators)).to.equal('in-clause');
    expect(operators.in).to.have.been.calledOnceWithExactly('status-attribute', ['NEW', 'IN_PROGRESS']);
    // The accessor memoizes by arguments and would share one entry with an unfiltered call.
    expect(Opportunity.allBySiteId).to.not.have.been.called;
    expect(Opportunity.findById).to.not.have.been.called;
  });

  it('maps entities to plain records in the per-site read order', async () => {
    const first = opportunityEntity({ id: uuid(1), tags: new Set(['isElmo']) });
    const second = opportunityEntity({ id: uuid(2), tags: null, type: 'prerender' });
    const Opportunity = { allByIndexKeys: sinon.stub().resolves([first, second]) };
    const { recordsBySite, unavailableSiteIds } = await readSiteRecords({
      Opportunity, sites: [sites[0]],
    });
    expect(unavailableSiteIds).to.deep.equal([]);
    expect(recordsBySite.get(SITE_1)).to.deep.equal([
      {
        id: uuid(1),
        siteId: SITE_1,
        type: 'faq',
        status: 'NEW',
        title: 'Title',
        tags: ['isElmo'],
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      },
      {
        id: uuid(2),
        siteId: SITE_1,
        type: 'prerender',
        status: 'NEW',
        title: 'Title',
        tags: [],
        createdAt: '2026-09-01T00:00:00.000Z',
        updatedAt: '2026-10-01T00:00:00.000Z',
      },
    ]);
  });

  it('keeps tags as an array of the stored entries, and none for a value that is not an array', async () => {
    const entities = [
      opportunityEntity({ id: uuid(1), tags: ['isElmo', 'Earned', ' social ', 3, 'isElmo'] }),
      opportunityEntity({ id: uuid(2), type: 'prerender', tags: undefined }),
      // A string would spread into its characters.
      opportunityEntity({ id: uuid(3), type: 'llm-blocked', tags: 'social' }),
    ];
    const Opportunity = { allByIndexKeys: sinon.stub().resolves(entities) };
    const { recordsBySite } = await readSiteRecords({ Opportunity, sites: [sites[0]] });
    expect(recordsBySite.get(SITE_1).map((record) => record.tags)).to.deep.equal([
      ['isElmo', 'Earned', ' social ', 3, 'isElmo'], [], [],
    ]);
  });

  describe('the isLlmoOpportunity pre-filter', () => {
    const readTypes = async (entities) => {
      const Opportunity = { allByIndexKeys: sinon.stub().resolves(entities) };
      const { recordsBySite } = await readSiteRecords({ Opportunity, sites: [sites[0]] });
      return recordsBySite.get(SITE_1).map((record) => record.id);
    };

    it('admits the exact isElmo tag on any type', async () => {
      const entities = ['faq', 'wikipedia-analysis', 'anything'].map((type, i) => (
        opportunityEntity({ id: uuid(i + 1), type, tags: ['isElmo'] })));
      expect(await readTypes(entities)).to.deep.equal([uuid(1), uuid(2), uuid(3)]);
    });

    it('admits prerender and llm-blocked by type, tagged or not', async () => {
      const entities = [
        opportunityEntity({ id: uuid(1), type: 'prerender', tags: [] }),
        opportunityEntity({ id: uuid(2), type: 'llm-blocked', tags: null }),
      ];
      expect(await readTypes(entities)).to.deep.equal([uuid(1), uuid(2)]);
    });

    it('rejects a differently cased or padded tag on any other type', async () => {
      const entities = [' isElmo ', 'ISELMO', 'iselmo', 'isElmo-x'].map((tag, i) => (
        opportunityEntity({ id: uuid(i + 1), type: 'faq', tags: [tag] })));
      expect(await readTypes(entities)).to.deep.equal([]);
    });
  });

  it('skips a site whose read throws, reports it and keeps the others', async () => {
    const log = { warn: sinon.stub() };
    const Opportunity = {
      allByIndexKeys: sinon.stub().callsFake(async ({ siteId }) => {
        if (siteId === SITE_2) {
          throw new Error('postgrest down at https://user:secret@db.internal/x?token=abc');
        }
        return [opportunityEntity({ siteId })];
      }),
    };
    const result = await readSiteRecords({ Opportunity, sites, log });
    expect([...result.recordsBySite.keys()]).to.deep.equal([SITE_1]);
    expect(result.unavailableSiteIds).to.deep.equal([SITE_2]);
    expect(log.warn).to.have.been.calledOnce;
    const [message, payload] = log.warn.firstCall.args;
    expect(message).to.equal('[opportunity-view-index] site opportunities unavailable');
    expect(payload).to.deep.include({ failedSites: 1, totalSites: 2, name: 'Error' });
    expect(payload).to.not.have.property('siteId');
    expect(JSON.stringify(payload)).to.not.include('secret');
    expect(JSON.stringify(payload)).to.not.include('abc');
  });

  it('logs one summary line per request however many sites failed, with the first error in scope order', async () => {
    const many = ids(12, 100).map((id) => ({ id }));
    const log = { warn: sinon.stub() };
    const Opportunity = {
      allByIndexKeys: sinon.stub().callsFake(async ({ siteId }) => {
        const index = many.findIndex((site) => site.id === siteId);
        if (index % 2 === 1) {
          // The first failure in scope order settles last, so "first" is not completion order.
          await new Promise((resolve) => {
            setTimeout(resolve, index === 1 ? 20 : 1);
          });
          throw Object.assign(new Error(`read ${index} failed`), { code: `E${index}` });
        }
        return [opportunityEntity({ id: siteId, siteId })];
      }),
    };
    const result = await readSiteRecords({ Opportunity, sites: many, log });
    expect(result.unavailableSiteIds)
      .to.deep.equal(many.filter((site, i) => i % 2 === 1).map((site) => site.id));
    expect(log.warn).to.have.been.calledOnce;
    expect(log.warn.firstCall.args[1]).to.deep.include({
      failedSites: 6, totalSites: 12, message: 'read 1 failed', code: 'E1',
    });
  });

  it('logs nothing when every site read', async () => {
    const log = { warn: sinon.stub() };
    const Opportunity = { allByIndexKeys: sinon.stub().resolves([]) };
    await readSiteRecords({ Opportunity, sites, log });
    expect(log.warn).to.not.have.been.called;
  });

  it('logs the one summary line before it answers input-unavailable for a total outage', async () => {
    const log = { warn: sinon.stub() };
    const Opportunity = { allByIndexKeys: sinon.stub().rejects(new Error('boom')) };
    const error = await readSiteRecords({ Opportunity, sites, log }).catch((e) => e);
    expect(error.viewFailure).to.equal('input-unavailable');
    expect(log.warn).to.have.been.calledOnce;
    expect(log.warn.firstCall.args[1]).to.deep.include({
      failedSites: 2, totalSites: 2, message: 'boom',
    });
  });

  it('treats a non-array answer, or an entity that cannot be mapped, as a failed site', async () => {
    const Opportunity = {
      allByIndexKeys: sinon.stub().callsFake(async ({ siteId }) => (
        siteId === SITE_1 ? null : [{ ...opportunityEntity(), getTags: () => { throw new Error('bad'); } }]
      )),
    };
    await readSiteRecords({ Opportunity, sites }).then(
      () => expect.fail('every site failed'),
      (error) => expect(error.viewFailure).to.equal('input-unavailable'),
    );
  });

  it('answers input-unavailable when there are sites and every read failed', async () => {
    const Opportunity = { allByIndexKeys: sinon.stub().rejects(new Error('boom')) };
    const error = await readSiteRecords({ Opportunity, sites }).catch((e) => e);
    expect(error.viewFailure).to.equal('input-unavailable');
  });

  it('reads nothing for an empty scope and does not fail', async () => {
    const Opportunity = { allByIndexKeys: sinon.stub() };
    const result = await readSiteRecords({ Opportunity, sites: [] });
    expect(result.recordsBySite.size).to.equal(0);
    expect(result.unavailableSiteIds).to.deep.equal([]);
    expect(Opportunity.allByIndexKeys).to.not.have.been.called;
  });

  it('runs at most five site reads at once and keeps scope order', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: uuid(100 + i) }));
    let inFlight = 0;
    let peak = 0;
    const Opportunity = {
      allByIndexKeys: sinon.stub().callsFake(async ({ siteId }) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick();
        inFlight -= 1;
        return [opportunityEntity({ id: siteId, siteId })];
      }),
    };
    const { recordsBySite } = await readSiteRecords({ Opportunity, sites: many });
    expect(peak).to.be.at.most(5).and.at.least(2);
    expect([...recordsBySite.keys()]).to.deep.equal(many.map((site) => site.id));
  });

  it('logs nothing when no logger is given', async () => {
    const Opportunity = { allByIndexKeys: sinon.stub().rejects(new Error('boom')) };
    await readSiteRecords({ Opportunity, sites: [sites[0]] }).catch(() => {});
  });
});

describe('opportunity index sources: resolveEffectiveScope', () => {
  let sandbox;
  let resolveEffectiveScope;
  let getBrandById;
  let filterSitesForProductCode;
  let resolveViewableSiteIds;
  let orgSites;
  let organization;
  let base;
  const postgrestClient = { from: () => {} };

  before(async () => {
    ({ resolveEffectiveScope } = await esmock('../../../src/support/opportunity-view/index-sources.js', {
      '../../../src/support/brands-storage.js': { getBrandById: (...a) => getBrandById(...a) },
      '../../../src/support/utils.js': {
        filterSitesForProductCode: (...a) => filterSitesForProductCode(...a),
      },
      '../../../src/support/facs-site-visibility.js': {
        resolveViewableSiteIds: (...a) => resolveViewableSiteIds(...a),
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    // The org read order is NOT the baseURL order, which pins both orderings.
    orgSites = [
      siteEntity(SITE_3, 'https://c.example.com'),
      siteEntity(SITE_1, 'https://a.example.com'),
      siteEntity(SITE_2, 'https://b.example.com'),
    ];
    organization = { getId: () => ORG };
    getBrandById = sandbox.stub().resolves({
      baseUrl: 'https://a.example.com',
      urls: [{ value: 'https://b.example.com/shop' }],
    });
    filterSitesForProductCode = sandbox.stub().callsFake(async (ctx, org, sites) => sites);
    resolveViewableSiteIds = sandbox.stub().resolves(null);
    base = {
      context: { marker: 'ctx' },
      organization,
      get orgSites() { return orgSites; },
      brandId: 'all',
      siteId: undefined,
      accessControlUtil: { marker: 'acl', hasAdminAccess: () => false },
      postgrestClient,
    };
  });

  afterEach(() => sandbox.restore());

  const resolve = (overrides = {}) => resolveEffectiveScope({ ...base, orgSites, ...overrides });

  it('narrows to the siteId site and returns no brand for all', async () => {
    resolveViewableSiteIds.resolves(new Set([SITE_1, SITE_2]));
    const result = await resolve({ siteId: SITE_1 });
    expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_1]);
    expect(result).to.not.have.property('routeSites');
    expect(result.brand).to.equal(null);
  });

  it('returns the looked-up brand and narrows its matched scope to the siteId site', async () => {
    const brand = { baseUrl: 'https://a.example.com', urls: [{ value: 'https://b.example.com' }] };
    getBrandById.resolves(brand);
    const result = await resolve({ brandId: BRAND, siteId: SITE_2 });
    expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_2]);
    expect(result.brand).to.equal(brand);
  });

  describe('the all entry', () => {
    it('covers every org site in org order for an unscoped caller, reading FACS once and nothing else', async () => {
      const result = await resolve();
      expect(result.brandSiteMatch).to.equal('all-brands');
      expect(result.sites).to.deep.equal([
        { id: SITE_3, baseURL: 'https://c.example.com' },
        { id: SITE_1, baseURL: 'https://a.example.com' },
        { id: SITE_2, baseURL: 'https://b.example.com' },
      ]);
      expect(resolveViewableSiteIds)
        .to.have.been.calledOnceWithExactly(base.context, organization, {});
      expect(getBrandById).to.not.have.been.called;
      expect(filterSitesForProductCode).to.not.have.been.called;
    });

    it('includes sites without an LLMO configuration', async () => {
      orgSites.push(siteEntity('019ee4aa-0000-7000-8000-000000000a09', 'https://bare.example.com', null));
      expect((await resolve()).sites).to.have.length(4);
    });

    it('does not apply entitlement or enrollment to an administrator either', async () => {
      base.accessControlUtil = { hasAdminAccess: () => true };
      expect((await resolve()).sites).to.have.length(3);
      expect(filterSitesForProductCode).to.not.have.been.called;
      expect(resolveViewableSiteIds).to.have.been.calledOnce;
    });

    it('narrows to one site that is in scope', async () => {
      const result = await resolve({ siteId: SITE_1 });
      expect(result.sites).to.deep.equal([{ id: SITE_1, baseURL: 'https://a.example.com' }]);
      expect(result.brandSiteMatch).to.equal('all-brands');
    });

    it('rejects a site outside the organization with 403', async () => {
      const error = await resolve({ siteId: '019ee4aa-0000-7000-8000-0000000000ff' }).catch((e) => e);
      expect(isIndexRejection(error)).to.equal(true);
      expect(error.status).to.equal(403);
      expect(error.message).to.equal('Site does not belong to the organization or brand');
    });

    describe('for a resource-scoped caller', () => {
      it('covers only the FACS-viewable organization sites, in org read order', async () => {
        resolveViewableSiteIds.resolves(new Set([SITE_2, SITE_3]));
        const result = await resolve();
        expect(result.brandSiteMatch).to.equal('all-brands');
        // Org read order, not the Set's: the site FACS withholds (SITE_1) is not in scope.
        expect(result.sites).to.deep.equal([
          { id: SITE_3, baseURL: 'https://c.example.com' },
          { id: SITE_2, baseURL: 'https://b.example.com' },
        ]);
        expect(resolveViewableSiteIds)
          .to.have.been.calledOnceWithExactly(base.context, organization, {});
        expect(getBrandById).to.not.have.been.called;
        expect(filterSitesForProductCode).to.not.have.been.called;
      });

      it('keeps a viewable site that is not LLMO-configured, as for an unscoped caller', async () => {
        const bare = '019ee4aa-0000-7000-8000-000000000a09';
        orgSites.push(siteEntity(bare, 'https://bare.example.com', null));
        resolveViewableSiteIds.resolves(new Set([bare]));
        expect((await resolve()).sites).to.deep.equal([{ id: bare, baseURL: 'https://bare.example.com' }]);
      });

      it('ignores a viewable id that is not an organization site', async () => {
        resolveViewableSiteIds.resolves(new Set(['019ee4aa-0000-7000-8000-0000000000ff', SITE_1]));
        expect((await resolve()).sites.map((site) => site.id)).to.deep.equal([SITE_1]);
      });

      it('covers no site when FACS lets the caller view none', async () => {
        resolveViewableSiteIds.resolves(new Set());
        const result = await resolve();
        expect(result.sites).to.deep.equal([]);
        expect(result.brandSiteMatch).to.equal('all-brands');
      });

      it('narrows to one site that FACS lets the caller view', async () => {
        resolveViewableSiteIds.resolves(new Set([SITE_1, SITE_2]));
        const result = await resolve({ siteId: SITE_2 });
        expect(result.sites).to.deep.equal([{ id: SITE_2, baseURL: 'https://b.example.com' }]);
      });

      it('rejects a site FACS withholds with 403, though it belongs to the organization', async () => {
        resolveViewableSiteIds.resolves(new Set([SITE_1]));
        const error = await resolve({ siteId: SITE_3 }).catch((e) => e);
        expect(isIndexRejection(error)).to.equal(true);
        expect(error.status).to.equal(403);
        expect(error.message).to.equal('Site does not belong to the organization or brand');
      });

      it('rejects every site with 403 when FACS lets the caller view none', async () => {
        resolveViewableSiteIds.resolves(new Set());
        const error = await resolve({ siteId: SITE_1 }).catch((e) => e);
        expect(error.status).to.equal(403);
      });
    });

    describe('when the FACS lookup cannot answer', () => {
      [
        ['throws', () => resolveViewableSiteIds.rejects(new Error('boom'))],
        ['returns its 503 Response', () => resolveViewableSiteIds.resolves(new Response('', { status: 503 }))],
        ['returns an array', () => resolveViewableSiteIds.resolves([SITE_1])],
        ['returns undefined', () => resolveViewableSiteIds.resolves(undefined)],
      ].forEach(([name, arrange]) => {
        it(`answers scope-unavailable when it ${name}`, async () => {
          arrange();
          const error = await resolve().catch((e) => e);
          expect(isIndexRejection(error)).to.equal(false);
          expect(error.viewFailure).to.equal('scope-unavailable');
        });
      });

      it('answers scope-unavailable before a siteId is checked', async () => {
        resolveViewableSiteIds.rejects(new Error('boom'));
        const error = await resolve({ siteId: SITE_1 }).catch((e) => e);
        expect(error.viewFailure).to.equal('scope-unavailable');
      });
    });
  });

  describe('a specific brand', () => {
    it('matches the brand\'s URLs to visible sites and keeps the org read order', async () => {
      const result = await resolve({ brandId: BRAND });
      expect(result.brandSiteMatch).to.equal('matched');
      // Matched A then B in candidate order, returned in org order (B was read before... A, B).
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_1, SITE_2]);
      expect(getBrandById).to.have.been.calledOnceWithExactly(ORG, BRAND, postgrestClient);
      expect(filterSitesForProductCode).to.have.been.calledOnceWithExactly(
        base.context,
        organization,
        orgSites,
        'LLMO',
        base.accessControlUtil,
      );
      expect(resolveViewableSiteIds).to.have.been.calledOnceWithExactly(
        base.context,
        organization,
        { routeNamesResource: true },
      );
    });

    it('falls back to the whole organization when no visible site matches', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      const result = await resolve({ brandId: BRAND });
      expect(result.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_3, SITE_1, SITE_2]);
    });

    it('reads FACS once on the fallback too', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      await resolve({ brandId: BRAND, siteId: SITE_1 });
      expect(resolveViewableSiteIds).to.have.been.calledOnceWithExactly(
        base.context,
        organization,
        { routeNamesResource: true },
      );
    });

    it('asks the FACS lookup to rebuild the marker the wrapper does not set on a brand route', async () => {
      // facsWrapper admits a caller holding one brand grant on the brand resource and sets no
      // attributes.facs; without the option the lookup would answer null and the fallback
      // would widen to every organization site.
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      resolveViewableSiteIds.callsFake(async (ctx, org, options) => (
        options?.routeNamesResource === true ? new Set([SITE_2]) : null));
      const result = await resolve({ brandId: BRAND });
      expect(result.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_2]);
    });

    it('does not ask for it on the all entry, which the wrapper defers with the marker set', async () => {
      await resolve();
      expect(resolveViewableSiteIds).to.have.been.calledOnceWithExactly(
        base.context,
        organization,
        {},
      );
    });

    it('falls back to the FACS-viewable organization sites for a resource-scoped caller', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      resolveViewableSiteIds.resolves(new Set([SITE_3, SITE_2]));
      const result = await resolve({ brandId: BRAND });
      expect(result.brandSiteMatch).to.equal('none-fell-back-to-all');
      // Org read order, not the Set's: the site FACS withholds (SITE_1) is not in scope.
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_3, SITE_2]);
    });

    it('falls back to the FACS-viewable sites even when they are not entitled or LLMO-configured', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      resolveViewableSiteIds.resolves(new Set([SITE_1]));
      filterSitesForProductCode.resolves([]);
      orgSites[1] = siteEntity(SITE_1, 'https://a.example.com', null);
      const result = await resolve({ brandId: BRAND });
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_1]);
    });

    it('falls back to an empty scope when FACS lets the caller view no organization site', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      resolveViewableSiteIds.resolves(new Set());
      const result = await resolve({ brandId: BRAND });
      expect(result.brandSiteMatch).to.equal('none-fell-back-to-all');
      expect(result.sites).to.deep.equal([]);
    });

    it('matches only sites that are entitled, FACS-visible and LLMO-configured', async () => {
      orgSites[1] = siteEntity(SITE_1, 'https://a.example.com', { dataFolder: 'f', brand: '' });
      orgSites[2] = siteEntity(SITE_2, 'https://b.example.com', { dataFolder: '', brand: 'b' });
      const result = await resolve({ brandId: BRAND });
      // Neither of the brand's sites is configured, so the brand matches nothing visible.
      expect(result.brandSiteMatch).to.equal('none-fell-back-to-all');
    });

    it('treats a site without a config as unconfigured', async () => {
      orgSites[1] = { ...siteEntity(SITE_1, 'https://a.example.com'), getConfig: () => undefined };
      orgSites[2] = { ...siteEntity(SITE_2, 'https://b.example.com'), getConfig: undefined };
      expect((await resolve({ brandId: BRAND })).brandSiteMatch).to.equal('none-fell-back-to-all');
    });

    it('drops sites the entitlement or enrollment filter removed', async () => {
      filterSitesForProductCode.resolves(orgSites.filter((site) => site.getId() !== SITE_2));
      const result = await resolve({ brandId: BRAND });
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_1]);
      expect(result.brandSiteMatch).to.equal('matched');
    });

    it('does not filter an administrator by entitlement or enrollment, as the UI\'s admin site list', async () => {
      base.accessControlUtil = { hasAdminAccess: () => true };
      filterSitesForProductCode.resolves([]);
      const result = await resolve({ brandId: BRAND });
      expect(result.brandSiteMatch).to.equal('matched');
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_1, SITE_2]);
      expect(filterSitesForProductCode).to.not.have.been.called;
      expect(resolveViewableSiteIds).to.have.been.calledOnce;
    });

    it('narrows to the sites FACS lets the caller see', async () => {
      resolveViewableSiteIds.resolves(new Set([SITE_2]));
      const result = await resolve({ brandId: BRAND });
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_2]);
      expect(result.brandSiteMatch).to.equal('matched');
    });

    const lower = '019ee4aa-0000-7000-8000-0000000000a1';
    const higher = '019ee4aa-0000-7000-8000-0000000000a9';
    [
      ['the higher id first', [higher, lower]],
      ['the lower id first', [lower, higher]],
    ].forEach(([name, order]) => {
      it(`breaks a tie between sites with one base URL by id when read with ${name}`, async () => {
        getBrandById.resolves({ baseUrl: 'https://twin.example.com', urls: [] });
        orgSites = order.map((id) => siteEntity(id, 'https://twin.example.com'));
        const result = await resolve({ brandId: BRAND });
        expect(result.sites.map((site) => site.id)).to.deep.equal([lower]);
      });
    });

    it('is deterministic: the same brand resolves to the same sites in any site order', async () => {
      const forward = await resolve({ brandId: BRAND });
      orgSites = [...orgSites].reverse();
      const backward = await resolve({ brandId: BRAND });
      expect(backward.sites.map((site) => site.id))
        .to.have.members(forward.sites.map((site) => site.id));
      expect(backward.brandSiteMatch).to.equal(forward.brandSiteMatch);
    });

    it('serves a brand that is no longer active (the lookup filters by organization and id)', async () => {
      getBrandById.resolves({ status: 'deleted', baseUrl: 'https://a.example.com', urls: [] });
      expect((await resolve({ brandId: BRAND })).brandSiteMatch).to.equal('matched');
    });

    it('narrows to one matched site and rejects one outside the brand with 403', async () => {
      const narrowed = await resolve({ brandId: BRAND, siteId: SITE_2 });
      expect(narrowed.sites.map((site) => site.id)).to.deep.equal([SITE_2]);
      const error = await resolve({ brandId: BRAND, siteId: SITE_3 }).catch((e) => e);
      expect(isIndexRejection(error)).to.equal(true);
      expect(error.status).to.equal(403);
    });

    it('allows any org site under the fallback scope of an unscoped caller', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      const result = await resolve({ brandId: BRAND, siteId: SITE_3 });
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_3]);
      expect(result.brandSiteMatch).to.equal('none-fell-back-to-all');
    });

    it('allows a FACS-viewable org site under the fallback scope of a resource-scoped caller', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      resolveViewableSiteIds.resolves(new Set([SITE_2]));
      const result = await resolve({ brandId: BRAND, siteId: SITE_2 });
      expect(result.sites.map((site) => site.id)).to.deep.equal([SITE_2]);
      expect(result.brandSiteMatch).to.equal('none-fell-back-to-all');
    });

    it('rejects an org site FACS withholds with 403 under the fallback scope', async () => {
      getBrandById.resolves({ baseUrl: 'https://unknown.net', urls: [] });
      resolveViewableSiteIds.resolves(new Set([SITE_2]));
      const error = await resolve({ brandId: BRAND, siteId: SITE_3 }).catch((e) => e);
      expect(isIndexRejection(error)).to.equal(true);
      expect(error.status).to.equal(403);
      expect(error.message).to.equal('Site does not belong to the organization or brand');
    });

    it('answers 404 for an unknown brand, before any visibility read', async () => {
      getBrandById.resolves(null);
      const error = await resolve({ brandId: BRAND }).catch((e) => e);
      expect(isIndexRejection(error)).to.equal(true);
      expect(error.status).to.equal(404);
      expect(error.message).to.equal(`Brand not found: ${BRAND}`);
      expect(filterSitesForProductCode).to.not.have.been.called;
      expect(resolveViewableSiteIds).to.not.have.been.called;
    });

    it('answers scope-unavailable without a PostgREST client', async () => {
      const error = await resolve({ brandId: BRAND, postgrestClient: undefined }).catch((e) => e);
      expect(error.viewFailure).to.equal('scope-unavailable');
      expect(getBrandById).to.not.have.been.called;
    });

    it('answers scope-unavailable when the brand lookup throws', async () => {
      getBrandById.rejects(new Error('boom'));
      const error = await resolve({ brandId: BRAND }).catch((e) => e);
      expect(error.viewFailure).to.equal('scope-unavailable');
    });

    it('answers scope-unavailable when the entitlement or enrollment read throws', async () => {
      filterSitesForProductCode.rejects(new Error('boom'));
      const error = await resolve({ brandId: BRAND }).catch((e) => e);
      expect(error.viewFailure).to.equal('scope-unavailable');
    });

    it('answers scope-unavailable when the FACS lookup throws or returns its 503 Response', async () => {
      resolveViewableSiteIds.rejects(new Error('boom'));
      expect((await resolve({ brandId: BRAND }).catch((e) => e)).viewFailure)
        .to.equal('scope-unavailable');
      resolveViewableSiteIds.resolves(new Response('', { status: 503 }));
      expect((await resolve({ brandId: BRAND }).catch((e) => e)).viewFailure)
        .to.equal('scope-unavailable');
      resolveViewableSiteIds.resolves([SITE_1]);
      expect((await resolve({ brandId: BRAND }).catch((e) => e)).viewFailure)
        .to.equal('scope-unavailable');
    });
  });
});

describe('opportunity index sources: loadActiveSuggestionCounts', () => {
  const clientOf = (rpc) => ({ rpc });
  const answerWith = (value = 1) => sinon.stub().callsFake(async (name, args) => ({
    data: rpcRows(args.p_opportunity_ids, value), error: null,
  }));

  it('calls exactly rpc_opportunity_suggestion_counts with the ids and the five active statuses', async () => {
    const rpc = answerWith(4);
    const list = ids(3);
    const result = await loadActiveSuggestionCounts(clientOf(rpc), list);
    expect(rpc).to.have.been.calledOnce;
    expect(rpc.firstCall.args).to.deep.equal([
      'rpc_opportunity_suggestion_counts',
      { p_opportunity_ids: list, p_statuses: ACTIVE },
    ]);
    expect(COUNT_RPC_NAME).to.equal('rpc_opportunity_suggestion_counts');
    expect(result.failed).to.equal(false);
    expect([...result.counts]).to.deep.equal(list.map((id) => [id, 4]));
    expect(result.chunks).to.equal(1);
    expect(result.failedChunks).to.equal(0);
  });

  it('never asks for a terminal status', async () => {
    const rpc = answerWith();
    await loadActiveSuggestionCounts(clientOf(rpc), ids(1));
    const { p_statuses: statuses } = rpc.firstCall.args[1];
    ['DEPLOYED', 'REJECTED', 'VERIFICATION_FAILED', 'VERIFICATION_ERROR', 'REVERTED', 'FIXED',
      'SKIPPED', 'OUTDATED'].forEach((status) => expect(statuses).to.not.include(status));
  });

  it('makes no call for no ids', async () => {
    const rpc = answerWith();
    const result = await loadActiveSuggestionCounts(clientOf(rpc), []);
    expect(rpc).to.not.have.been.called;
    expect(result).to.deep.equal({
      counts: new Map(), failed: false, chunks: 0, failedChunks: 0,
    });
  });

  it('chunks by the RPC cap: 500 is one call, 501 is two, 1,200 is three', async () => {
    expect(COUNT_RPC_MAX_IDS).to.equal(500);
    const sizes = async (count) => {
      const rpc = answerWith();
      const result = await loadActiveSuggestionCounts(clientOf(rpc), ids(count));
      expect(result.counts.size).to.equal(count);
      return rpc.getCalls().map((call) => call.args[1].p_opportunity_ids.length);
    };
    expect(await sizes(500)).to.deep.equal([500]);
    expect(await sizes(501)).to.deep.equal([500, 1]);
    expect(await sizes(1200)).to.deep.equal([500, 500, 200]);
  });

  it('runs at most three calls at once', async () => {
    expect(COUNT_RPC_CONCURRENCY).to.equal(3);
    let inFlight = 0;
    let peak = 0;
    const rpc = sinon.stub().callsFake(async (name, args) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await tick();
      inFlight -= 1;
      return { data: rpcRows(args.p_opportunity_ids), error: null };
    });
    await loadActiveSuggestionCounts(clientOf(rpc), ids(3200));
    expect(rpc).to.have.callCount(7);
    expect(peak).to.equal(3);
  });

  it('sends each id once', async () => {
    const rpc = answerWith();
    await loadActiveSuggestionCounts(clientOf(rpc), [uuid(1), uuid(2), uuid(1)]);
    expect(rpc.firstCall.args[1].p_opportunity_ids).to.deep.equal([uuid(1), uuid(2)]);
  });

  describe('parsing', () => {
    const one = uuid(1);
    const countOf = async (suggestionCount) => {
      const rpc = sinon.stub().resolves({
        data: [{ opportunity_id: one, suggestion_count: suggestionCount }], error: null,
      });
      return loadActiveSuggestionCounts(clientOf(rpc), [one]);
    };

    [[0, 0], [7, 7], ['0', 0], ['2285', 2285], [2 ** 53 - 1, 2 ** 53 - 1]].forEach(([input, expected]) => {
      it(`accepts ${inspect(input)} as ${expected}`, async () => {
        const result = await countOf(input);
        expect(result.failed).to.equal(false);
        expect(result.counts.get(one)).to.equal(expected);
      });
    });

    [-1, 1.5, 2 ** 53, NaN, Infinity, '-1', '1.5', '01', ' 3', '3 ', '1e3', '9007199254740993',
      'many', '', null, undefined, true, {}, []].forEach((input) => {
      it(`rejects ${inspect(input)} as a failed chunk`, async () => {
        const result = await countOf(input);
        expect(result.failed).to.equal(true);
        expect(result.counts.size).to.equal(0);
      });
    });

    it('fails the chunk when a requested id is missing from a successful answer', async () => {
      const rpc = sinon.stub().resolves({ data: rpcRows([uuid(1)]), error: null });
      const result = await loadActiveSuggestionCounts(clientOf(rpc), [uuid(1), uuid(2)]);
      expect(result.failed).to.equal(true);
      expect(result.counts.size).to.equal(0);
    });

    [null, 'x', 4, { suggestion_count: 1 }, { opportunity_id: 7, suggestion_count: 1 }].forEach((row) => {
      it(`fails the chunk on the malformed row ${inspect(row)}`, async () => {
        const rpc = sinon.stub().resolves({ data: [row], error: null });
        const result = await loadActiveSuggestionCounts(clientOf(rpc), [uuid(1)]);
        expect(result.failed).to.equal(true);
      });
    });

    it('fails the chunk on a duplicate row for a requested id', async () => {
      const twice = [...rpcRows([uuid(1)]), ...rpcRows([uuid(1)])];
      const rpc = sinon.stub().resolves({ data: twice, error: null });
      expect((await loadActiveSuggestionCounts(clientOf(rpc), [uuid(1)])).failed).to.equal(true);
    });

    [null, undefined, {}, 'rows', 3].forEach((data) => {
      it(`fails the chunk on the non-array answer ${inspect(data)}`, async () => {
        const rpc = sinon.stub().resolves({ data, error: null });
        const result = await loadActiveSuggestionCounts(clientOf(rpc), [uuid(1)]);
        expect(result.failed).to.equal(true);
      });
    });

    it('ignores an answer for an id nobody asked for', async () => {
      const rpc = sinon.stub().resolves({
        data: [...rpcRows([uuid(1)], 3), { opportunity_id: uuid(99), suggestion_count: 'garbage' }],
        error: null,
      });
      const result = await loadActiveSuggestionCounts(clientOf(rpc), [uuid(1)]);
      expect(result.failed).to.equal(false);
      expect([...result.counts]).to.deep.equal([[uuid(1), 3]]);
    });
  });

  describe('failures degrade instead of throwing', () => {
    const failing = (response) => (
      loadActiveSuggestionCounts(clientOf(sinon.stub().resolves(response)), [uuid(1)])
    );

    it('a thrown error', async () => {
      const result = await loadActiveSuggestionCounts(clientOf(sinon.stub().rejects(new Error('boom'))), [uuid(1)]);
      expect(result).to.include({ failed: true, failedChunks: 1, chunks: 1 });
      expect(result.counts.size).to.equal(0);
    });

    [
      ['42501 (permission denied)', { data: null, error: { code: '42501', message: 'permission denied' } }],
      ['PGRST202 (function not found)', { data: null, error: { code: 'PGRST202', message: 'not found' } }],
      ['PGRST301 (a JWT problem)', { data: null, error: { code: 'PGRST301', message: 'jwt expired' } }],
      ['57014 (statement timeout)', { data: null, error: { code: '57014', message: 'timeout' } }],
      ['a 5xx error', { data: null, error: { message: 'bad gateway' }, status: 502 }],
      ['an error without a message', { data: null, error: {} }],
      ['an Error instance', { data: null, error: new Error('boom') }],
      ['a bare 401', { data: null, error: null, status: 401 }],
      ['a bare 403', { data: null, error: null, status: 403 }],
      ['a bare 503', { data: [], error: null, status: 503 }],
      ['no response at all', undefined],
    ].forEach(([name, response]) => {
      it(name, async () => {
        const result = await failing(response);
        expect(result.failed).to.equal(true);
        expect(result.counts.size).to.equal(0);
      });
    });

    [{}, { rpc: 'nope' }, undefined, null].forEach((client) => {
      it(`${inspect(client)} as the client`, async () => {
        const result = await loadActiveSuggestionCounts(client, [uuid(1)]);
        expect(result.failed).to.equal(true);
      });
    });

    it('keeps the numbers of the chunks that succeeded', async () => {
      const list = ids(1200);
      const rpc = sinon.stub().callsFake(async (name, args) => {
        if (args.p_opportunity_ids[0] === list[500]) {
          return { data: null, error: { code: '57014', message: 'timeout' } };
        }
        return { data: rpcRows(args.p_opportunity_ids, 2), error: null };
      });
      const result = await loadActiveSuggestionCounts(clientOf(rpc), list);
      expect(result.failed).to.equal(true);
      expect(result.failedChunks).to.equal(1);
      expect(result.chunks).to.equal(3);
      expect(result.counts.size).to.equal(700);
      expect(result.counts.has(list[0])).to.equal(true);
      expect(result.counts.has(list[500])).to.equal(false);
      expect(result.counts.has(list[1199])).to.equal(true);
    });
  });

  describe('logging', () => {
    it('logs once per request, with the chunk count and no ids', async () => {
      const log = { warn: sinon.stub() };
      const list = ids(1200);
      const rpc = sinon.stub().rejects(Object.assign(new Error(`failed for ${list[0]}`), { code: '57014' }));
      await loadActiveSuggestionCounts(clientOf(rpc), list, { log });
      expect(log.warn).to.have.been.calledOnce;
      const [message, payload] = log.warn.firstCall.args;
      expect(message).to.equal('[opportunity-view-index] suggestion counts unavailable');
      expect(payload).to.include({ chunks: 3, failedChunks: 3, code: '57014' });
      expect(Object.keys(payload).sort()).to.deep.equal(['chunks', 'code', 'failedChunks', 'message', 'name', 'status']);
    });

    it('does not log a successful request', async () => {
      const log = { warn: sinon.stub() };
      await loadActiveSuggestionCounts(clientOf(answerWith()), ids(2), { log });
      expect(log.warn).to.not.have.been.called;
    });

    it('does not require a logger', async () => {
      const result = await loadActiveSuggestionCounts(clientOf(sinon.stub().rejects(new Error('x'))), ids(1));
      expect(result.failed).to.equal(true);
    });
  });
});

describe('opportunity index sources: isIndexRejection', () => {
  it('recognizes a rejection by name and nothing else', () => {
    const rejection = Object.assign(new Error('x'), { name: 'IndexRejection', status: 404 });
    expect(isIndexRejection(rejection)).to.equal(true);
    expect(isIndexRejection(new Error('x'))).to.equal(false);
    expect(isIndexRejection(null)).to.equal(false);
    expect(isIndexRejection(undefined)).to.equal(false);
  });
});
