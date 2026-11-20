/* eslint-disable header/header */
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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import chaiAsPromised from 'chai-as-promised';
import nock from 'nock';
import { createDataAccess } from '@adobe-aem-sites/spacecat-shared-data-access';
import * as brandsStorage from '../../src/support/brands-storage.js';
import { ErrorWithStatusCode } from '../../src/support/utils.js';
import {
  removedCompetitors,
  syncCompetitorBenchmarksForProject,
} from '../../src/support/serenity/competitor-benchmarks.js';
import {
  listBrands,
  brandBelongsToSite,
  getBrandById,
  getBrandContext,
  parseBrandProfileInput,
  setBrandProfile,
  setBrandSocialStatus,
  setBrandUrlStatus,
  setBrandCompetitorStatus,
  setBrandAssociatedBrandStatus,
  getBrandIdentity,
  getBrandBaseSiteId,
  edsSlugify,
  resolveBrandDataFolder,
  getBrandAliases,
  getBrandUrlSources,
  getBrandCompetitors,
  getIgnoredBrandCompetitors,
  getBrandCompetitorRecoveryState,
  getBrandBySite,
  getBrandsBySite,
  listBrandIdsForSite,
  listSiteIdsForBrands,
  isSemrushMarketMirrorSite,
  upsertBrand,
  updateBrand,
  deleteBrand,
  setBrandStatus,
  listRegions,
  setBrandClaimsEnabled,
  setBrandBrand24ProjectId,
  getBrandForBrand24,
  setBrandBrand24Enabled,
  setBrandPromptPreferences,
  prefillBrandContext,
  readSerenityFlagScopes,
  withSerenityState,
  normalizeBrandName,
  assertNoDuplicateActiveBrandName,
  assertSharedPrimarySiteEligible,
  assertPrimarySiteAvailable,
  withoutReviewCandidates,
  persistSemrushBrandBinding,
} from '../../src/support/brands-storage.js';

use(sinonChai);
use(chaiAsPromised);

function createChainableQuery(resolveWith = { data: [], error: null }) {
  const handler = {
    get(target, prop) {
      if (prop === 'then') {
        return (resolve) => resolve(resolveWith);
      }
      return sinon.stub().returns(new Proxy({}, handler));
    },
  };
  return new Proxy({}, handler);
}

describe('brands-storage', () => {
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const BRAND_ID = '22222222-2222-4222-8222-222222222222';
  const PRODUCT_SITE_ID = '33333333-3333-4333-8333-333333333333';

  describe('withPreviousNameAlias', () => {
    const { withPreviousNameAlias } = brandsStorage;
    const acme = { name: 'Acme', regions: ['de'] };

    it('adds the previous name as an all-regions alias', () => {
      expect(withPreviousNameAlias([acme], ' AIR ', 'Foxchase'))
        .to.deep.equal([acme, { name: 'AIR', regions: [] }]);
    });

    it('treats a missing alias list as empty', () => {
      expect(withPreviousNameAlias(undefined, 'AIR', 'Foxchase'))
        .to.deep.equal([{ name: 'AIR', regions: [] }]);
    });

    it('keeps the list when the previous name is blank or only re-cased', () => {
      expect(withPreviousNameAlias([acme], '', 'Foxchase')).to.deep.equal([acme]);
      expect(withPreviousNameAlias([acme], 'foxchase', 'Foxchase ')).to.deep.equal([acme]);
      expect(withPreviousNameAlias([acme], 'AIR')).to.deep.equal([acme, { name: 'AIR', regions: [] }]);
    });

    it('does not duplicate an existing alias, compared case-insensitively', () => {
      expect(withPreviousNameAlias(['air', acme], 'AIR', 'Foxchase')).to.deep.equal(['air', acme]);
    });

    it('does not re-add a previous name that the same edit removed', () => {
      expect(withPreviousNameAlias([acme], 'AIR', 'Foxchase', [acme, { name: 'Air' }, null]))
        .to.deep.equal([acme]);
    });
  });

  describe('prepareBrandCompetitors', () => {
    it('fails closed when an omitted URL cannot be checked against stored identity', async () => {
      const client = {
        from: () => createChainableQuery({ data: null, error: { message: 'reader unavailable' } }),
      };
      await expect(brandsStorage.prepareBrandCompetitors({
        competitors: [{ name: 'Rival' }],
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        postgrestClient: client,
      })).to.be.rejectedWith('Failed to validate competitors: reader unavailable');
    });
  });

  describe('brandBelongsToSite', () => {
    ['primary', 'linked'].forEach((membership) => {
      [false, true].forEach((uppercaseRequest) => {
        it(`compares ${membership} UUIDs ignoring case with uppercase ${uppercaseRequest ? 'request' : 'stored value'}`, () => {
          const lower = 'abcdefab-cdef-4abc-8def-abcdefabcdef';
          const stored = uppercaseRequest ? lower : lower.toUpperCase();
          const requested = uppercaseRequest ? lower.toUpperCase() : lower;
          const brand = {
            status: 'pending',
            baseSiteId: membership === 'primary' ? stored : null,
            siteIds: membership === 'linked' ? [stored] : [],
          };
          expect(brandBelongsToSite(brand, requested)).to.equal(true);
        });
      });
    });

    [null, undefined, 1, {}].forEach((invalidId) => {
      it(`ignores non-string primary and linked identities ${JSON.stringify(invalidId)}`, () => {
        expect(brandBelongsToSite(
          { baseSiteId: invalidId, siteIds: [invalidId] },
          PRODUCT_SITE_ID,
        )).to.equal(false);
      });
    });

    it('accepts primary and product-visible linked sites only', () => {
      expect(brandBelongsToSite(
        { baseSiteId: PRODUCT_SITE_ID, siteIds: [] },
        PRODUCT_SITE_ID,
      )).to.equal(true);
      expect(brandBelongsToSite(
        { baseSiteId: 'other', siteIds: [PRODUCT_SITE_ID] },
        PRODUCT_SITE_ID,
      )).to.equal(true);
      expect(brandBelongsToSite(
        { baseSiteId: 'other', siteIds: [] },
        PRODUCT_SITE_ID,
      )).to.equal(false);
      expect(brandBelongsToSite(null, PRODUCT_SITE_ID)).to.equal(false);
      expect(brandBelongsToSite(
        { baseSiteId: PRODUCT_SITE_ID, siteIds: [] },
        '',
      )).to.equal(false);
    });
  });

  /**
   * Builds a minimal brand DB row using the new normalized schema.
   * All child table arrays default to empty so tests only need to specify
   * what they're actually testing.
   */
  function makeBrandRow(overrides = {}) {
    return {
      id: BRAND_ID,
      name: 'TestBrand',
      status: 'active',
      origin: 'human',
      description: null,
      brand_context: null,
      mention_sentiment_guidance: null,
      vertical: null,
      regions: [],
      brand_aliases: [],
      brand_social_accounts: [],
      brand_earned_sources: [],
      competitors: [],
      brand_sites: [],
      brand_urls: [],
      created_at: '2026-01-01T00:00:00Z',
      created_by: 'system',
      updated_at: '2026-01-01',
      updated_by: 'system',
      ...overrides,
    };
  }

  describe('listBrands', () => {
    it('returns empty array when postgrestClient is missing', async () => {
      expect(await listBrands(ORG_ID, null)).to.deep.equal([]);
    });

    it('returns empty array when postgrestClient has no from method', async () => {
      expect(await listBrands(ORG_ID, {})).to.deep.equal([]);
    });

    it('lists brands and maps to V2 shape', async () => {
      const dbRow = makeBrandRow({
        name: 'TestBrand',
        regions: ['US'],
        brand_aliases: [{ alias: 'TB', regions: ['US'] }],
        brand_social_accounts: [{ url: 'https://twitter.com/test', regions: ['US'] }],
        brand_earned_sources: [{ name: 'TechCrunch', url: 'https://techcrunch.com', regions: [] }],
        competitors: [{ name: 'Rival', url: 'https://rival.com', regions: ['US'] }],
        brand_sites: [{ site_id: 'site-uuid-1', paths: [], sites: { base_url: 'https://test.com' } }],
        updated_by: 'user@test.com',
      });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);

      expect(result).to.have.length(1);
      expect(result[0]).to.include({ name: 'TestBrand', status: 'active' });
      expect(result[0].brandContext).to.equal(null);
      expect(result[0].mentionSentimentGuidance).to.equal(null);
      expect(result[0].businessGoals).to.equal(null);
      expect(result[0].region).to.deep.equal(['US']);
      expect(result[0].brandAliases).to.deep.equal([{ name: 'TB', regions: ['US'] }]);
      expect(result[0].socialAccounts).to.deep.equal([{
        url: 'https://twitter.com/test', regions: ['US'], source: 'customer', status: 'active',
      }]);
      expect(result[0].earnedContent).to.deep.equal([{ name: 'TechCrunch', url: 'https://techcrunch.com', regions: [] }]);
      expect(result[0].competitors).to.deep.equal([{
        name: 'Rival',
        url: 'https://rival.com',
        aliases: [],
        regions: ['US'],
        source: 'customer',
        status: 'active',
      }]);
      expect(result[0].urls).to.deep.equal([
        {
          value: 'https://test.com',
          onboarded: true,
          siteId: 'site-uuid-1',
          source: 'customer',
          status: 'active',
        },
      ]);
      expect(result[0].createdAt).to.equal('2026-01-01T00:00:00Z');
      expect(result[0].createdBy).to.equal('system');
      expect(result[0].updatedAt).to.equal('2026-01-01');
      expect(result[0].updatedBy).to.equal('user@test.com');
    });

    it('expands brand_sites paths into flat URL list', async () => {
      const dbRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-1',
          paths: ['/products', '/help'],
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].urls).to.deep.equal([
        {
          value: 'https://adobe.com/products',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://adobe.com/help',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('includes type on base-URL entry when brand_sites has type', async () => {
      const dbRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-1',
          paths: ['/', '/products'],
          type: 'base',
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].urls).to.deep.equal([
        {
          value: 'https://adobe.com',
          onboarded: true,
          siteId: 'site-1',
          type: 'base',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://adobe.com/products',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('omits type when brand_sites has no type', async () => {
      const dbRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-1',
          paths: [],
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].urls).to.deep.equal([
        {
          value: 'https://adobe.com',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
      ]);
      expect(result[0].urls[0]).to.not.have.property('type');
    });

    it('handles null arrays and defaults status in brand rows', async () => {
      const dbRow = makeBrandRow({
        status: null,
        regions: null,
        brand_aliases: null,
        competitors: null,
        brand_social_accounts: null,
        brand_earned_sources: null,
        brand_sites: null,
        brand_urls: null,
      });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].status).to.equal('active');
      expect(result[0].region).to.deep.equal([]);
      expect(result[0].brandAliases).to.deep.equal([]);
      expect(result[0].competitors).to.deep.equal([]);
      expect(result[0].siteIds).to.deep.equal([]);
    });

    it('returns empty array when data is null', async () => {
      const query = createChainableQuery({ data: null, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result).to.deep.equal([]);
    });

    it('throws on database error', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };

      await expect(listBrands(ORG_ID, postgrestClient)).to.be.rejectedWith('Failed to list brands');
    });

    it('maps brand guidance columns to flat V2 fields', async () => {
      const dbRow = makeBrandRow({
        brand_context: 'Context for this brand',
        mention_sentiment_guidance: 'Sentiment guidance',
        business_goals: 'Win the modular sofa business',
      });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].brandContext).to.equal('Context for this brand');
      expect(result[0].mentionSentimentGuidance).to.equal('Sentiment guidance');
      expect(result[0].businessGoals).to.equal('Win the modular sofa business');
    });

    it('maps brand_context_status, defaulting to active', async () => {
      const query = createChainableQuery({
        data: [
          makeBrandRow({ brand_context_status: 'pending' }),
          makeBrandRow({ id: 'b2', name: 'B2' }),
        ],
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].brandContextStatus).to.equal('pending');
      expect(result[1].brandContextStatus).to.equal('active');
    });

    it('preserves empty string guidance values from the database', async () => {
      const dbRow = makeBrandRow({
        brand_context: '',
        mention_sentiment_guidance: '',
        business_goals: '',
      });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].brandContext).to.equal('');
      expect(result[0].mentionSentimentGuidance).to.equal('');
      expect(result[0].businessGoals).to.equal('');
    });

    it('maps prompt_preferences to promptPreferences', async () => {
      const dbRow = makeBrandRow({
        prompt_preferences: { topic: { preferred_topics: ['pricing'] } },
      });
      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].promptPreferences).to.deep.equal({ topic: { preferred_topics: ['pricing'] } });
    });

    it('defaults promptPreferences to {} when the column is absent', async () => {
      const query = createChainableQuery({ data: [makeBrandRow()], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].promptPreferences).to.deep.equal({});
    });

    it('maps brand_claims_enabled to brandClaimsEnabled', async () => {
      const dbRow = makeBrandRow({ brand_claims_enabled: true });
      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].brandClaimsEnabled).to.equal(true);
    });

    it('defaults brandClaimsEnabled to false when the column is absent', async () => {
      const query = createChainableQuery({ data: [makeBrandRow()], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient);
      expect(result[0].brandClaimsEnabled).to.equal(false);
    });
  });

  describe('parseBrandProfileInput', () => {
    it('maps response names to stored keys, cleaning lists and text', () => {
      const { fields, error } = parseBrandProfileInput({
        keyProducts: [' Sofa ', 'sofa', '', 'Chair'],
        certifications: null,
        brandTagline: '  Designed for Life ',
        missionStatement: null,
      });

      expect(error).to.equal(null);
      expect(fields).to.deep.equal({
        key_products: ['Sofa', 'Chair'],
        certifications: [],
        brand_tagline: 'Designed for Life',
        mission_statement: '',
      });
    });

    it('accepts the { value, source } object a GET returns and ignores its source', () => {
      const { fields } = parseBrandProfileInput({
        supportChannels: { value: ['email'], source: 'ai_generated' },
        sustainabilityPosture: { value: 'Net zero', source: 'discovered' },
      });

      expect(fields).to.deep.equal({ support_channels: ['email'], sustainability_posture: 'Net zero' });
    });

    it('returns no fields for an empty body and rejects unknown fields by name', () => {
      expect(parseBrandProfileInput({})).to.deep.equal({ fields: null, error: null });
      expect(parseBrandProfileInput(undefined)).to.deep.equal({ fields: null, error: null });
      expect(parseBrandProfileInput({ brandTagline: 'x', brandVoice: ['a'], name: 'y' }).error)
        .to.equal('Unknown brand profile field(s): brandVoice, name');
    });

    it('rejects inherited Object.prototype names as unknown fields', () => {
      expect(parseBrandProfileInput({ brandTagline: 'Edited', constructor: 'unexpected' })).to.deep.equal({
        fields: null,
        error: 'Unknown brand profile field(s): constructor',
      });
      expect(parseBrandProfileInput({ toString: 'x', hasOwnProperty: 'y', valueOf: 'z' }).error)
        .to.equal('Unknown brand profile field(s): toString, hasOwnProperty, valueOf');
      // JSON.parse makes `__proto__` an own key, unlike an object literal.
      const parsed = JSON.parse('{"brandTagline":"Edited","__proto__":{"brandTagline":"x"}}');
      expect(parseBrandProfileInput(parsed)).to.deep.equal({
        fields: null,
        error: 'Unknown brand profile field(s): __proto__',
      });
    });

    it('names an unknown field whatever characters it holds', () => {
      expect(parseBrandProfileInput({ 'bad\r\nname': 1, 'a \u2014 b': 2 }).error)
        .to.equal('Unknown brand profile field(s): bad\r\nname, a \u2014 b');
    });

    it('strips control, invisible and bidi characters before trimming and de-duplicating', () => {
      const { fields } = parseBrandProfileInput({
        keyProducts: ['Sofa', 'So\u200bfa', '\u202eChair\u0007', '\u200b\u2060'],
        brandTagline: '\u200b Designed\u0000 for Life\u202e ',
        missionStatement: '\u200b\u2060',
      });

      expect(fields).to.deep.equal({
        key_products: ['Sofa', 'Chair'],
        brand_tagline: 'Designed for Life',
        mission_statement: '',
      });
    });

    it('measures the caps after sanitizing', () => {
      const padded = `${'a'.repeat(500)}\u200b\u200b`;

      expect(parseBrandProfileInput({ brandTagline: padded }).error).to.equal(null);
      expect(parseBrandProfileInput({ brandTagline: `${padded}b` }).error)
        .to.equal('brandTagline must be at most 500 characters');
    });

    it('parses a per-persona buyerPersonas edit into the RPC shape', () => {
      const { fields, error } = parseBrandProfileInput({
        buyerPersonas: {
          upsert: [
            {
              name: ' \u200bCFO ',
              description: ' Owns\u0007 budget ',
              primaryProductLines: ['Payments', 'payments', ' '],
              topicPriorities: null,
            },
            { name: 'IT buyer' },
          ],
          remove: [' Old ', 'old', ''],
        },
      });

      expect(error).to.equal(null);
      expect(fields).to.deep.equal({
        buyer_personas: {
          upsert: [
            {
              name: 'CFO', description: 'Owns budget', primary_product_lines: ['Payments'], topic_priorities: [],
            },
            {
              name: 'IT buyer', description: '', primary_product_lines: [], topic_priorities: [],
            },
          ],
          remove: ['Old'],
        },
      });
      expect(parseBrandProfileInput({ buyerPersonas: { remove: ['A'] } }).fields)
        .to.deep.equal({ buyer_personas: { remove: ['A'] } });
    });

    it('rejects invalid buyerPersonas edits', () => {
      const error = (buyerPersonas) => parseBrandProfileInput({ buyerPersonas }).error;
      const persona = (extra) => ({ upsert: [{ name: 'A', ...extra }] });

      expect(error([])).to.equal('buyerPersonas must be an object with upsert and/or remove');
      expect(error({ replace: [] })).to.equal('buyerPersonas must be an object with upsert and/or remove');
      expect(error({})).to.equal('buyerPersonas needs at least one upsert or remove');
      expect(error({ upsert: 'A' })).to.equal('buyerPersonas upsert and remove must be arrays');
      expect(error({ remove: Array.from({ length: 21 }, (_, i) => `n${i}`) }))
        .to.equal('buyerPersonas allows at most 20 upserts and removes per edit');
      expect(error({ remove: [1] })).to.equal('buyerPersonas remove must be an array of names');
      expect(error({ remove: ['x'.repeat(201)] })).to.equal('buyerPersonas remove names must be at most 200 characters');
      expect(error({ upsert: ['A'] })).to.match(/^A persona must be an object with only/);
      expect(error({ upsert: [{ name: 'A', age: 3 }] })).to.match(/^A persona must be an object with only/);
      expect(error({ upsert: [{ name: '\u200b ' }] })).to.equal('A persona needs a name of at most 200 characters');
      expect(error({ upsert: [{ name: 'x'.repeat(201) }] })).to.equal('A persona needs a name of at most 200 characters');
      expect(error({ upsert: [{ name: 'A' }, { name: ' a ' }] })).to.equal('buyerPersonas upsert holds the name "a" twice');
      expect(error(persona({ description: 5 }))).to.equal('A persona description must be a string or null');
      expect(error(persona({ description: 'x'.repeat(2001) }))).to.equal('A persona description must be at most 2000 characters');
      expect(error(persona({ topicPriorities: 'x' }))).to.equal('A persona topicPriorities must be an array of strings');
      expect(error(persona({ primaryProductLines: [1] }))).to.equal('A persona primaryProductLines must be an array of strings');
      expect(error(persona({ topicPriorities: Array.from({ length: 21 }, (_, i) => `t${i}`) })))
        .to.match(/^A persona topicPriorities must have at most 20 items/);
      expect(error(persona({ primaryProductLines: ['x'.repeat(201)] })))
        .to.match(/^A persona primaryProductLines must have at most 20 items/);
      expect(error(persona({ description: 'x'.repeat(2000), topicPriorities: ['t'.repeat(200)] }))).to.equal(null);
    });

    it('rejects wrong types and values over the caps', () => {
      const error = (body) => parseBrandProfileInput(body).error;

      expect(error({ keyProducts: 'Sofa' })).to.equal('keyProducts must be an array of strings');
      expect(error({ brandVoiceAttributes: ['ok', 5] })).to.equal('brandVoiceAttributes must be an array of strings');
      expect(error({ keyProducts: Array.from({ length: 201 }, (_, i) => `p${i}`) }))
        .to.equal('keyProducts must have at most 200 items');
      expect(error({ supportChannels: Array.from({ length: 21 }, (_, i) => `s${i}`) }))
        .to.equal('supportChannels must have at most 20 items');
      expect(error({ brandTagline: 5 })).to.equal('brandTagline must be a string or null');
      expect(error({ keyProducts: ['x'.repeat(201)] }))
        .to.equal('keyProducts items must be at most 200 characters');
      expect(parseBrandProfileInput({ keyProducts: ['x'.repeat(200)] }).error).to.equal(null);
      expect(error({ brandTagline: 'x'.repeat(501) })).to.equal('brandTagline must be at most 500 characters');
      expect(error({ missionStatement: 'x'.repeat(2001) }))
        .to.equal('missionStatement must be at most 2000 characters');
      expect(parseBrandProfileInput({ brandTagline: 'x'.repeat(500) }).error).to.equal(null);
    });
  });

  describe('setBrandProfile', () => {
    const params = {
      organizationId: ORG_ID, brandId: BRAND_ID, fields: { brand_tagline: 'x' }, updatedBy: 'a@b.c',
    };

    it('throws without a PostgREST client', async () => {
      await expect(setBrandProfile({ ...params, postgrestClient: null }))
        .to.be.rejectedWith('PostgREST client is required');
    });

    it('calls wrpc_set_brand_profile with the edited keys', async () => {
      const rpc = sinon.stub().resolves({ data: {}, error: null });

      await setBrandProfile({ ...params, postgrestClient: { rpc } });

      expect(rpc).to.have.been.calledOnceWith('wrpc_set_brand_profile', {
        p_organization_id: ORG_ID,
        p_brand_id: BRAND_ID,
        p_fields: { brand_tagline: 'x' },
        p_updated_by: 'a@b.c',
      });
    });

    it('maps a database validation error to a fixed 400, a missing RPC to a coded 503, and logs the raw detail', async () => {
      const log = { warn: sinon.stub(), error: sinon.stub() };
      const rejected = sinon.stub().resolves({
        data: null, error: { code: '22023', message: 'Brand 123 has no website' },
      });
      const attempt = (rpc) => setBrandProfile({
        ...params, log, postgrestClient: { rpc },
      }).catch((e) => e);
      const err400 = await attempt(rejected);
      expect(err400.status).to.equal(400);
      expect(err400.message).to.not.include('123');
      expect(log.warn).to.have.been.calledWithMatch('Brand 123 has no website');

      const missing = sinon.stub().resolves({
        data: null, error: { code: 'PGRST202', message: 'no function' },
      });
      const err503 = await attempt(missing);
      expect(err503.status).to.equal(503);
      expect(err503.code).to.equal('brand_profile_unavailable');
      expect(log.error).to.have.been.calledWithMatch('PGRST202');

      // Logging is optional.
      await expect(setBrandProfile({ ...params, postgrestClient: { rpc: rejected } }))
        .to.be.rejected.and.eventually.have.property('status', 400);
      await expect(setBrandProfile({ ...params, postgrestClient: { rpc: missing } }))
        .to.be.rejected.and.eventually.have.property('status', 503);

      const failed = sinon.stub().resolves({ data: null, error: { code: 'XX000', message: 'boom' } });
      await expect(setBrandProfile({ ...params, postgrestClient: { rpc: failed } }))
        .to.be.rejectedWith('Failed to set brand profile: boom');
    });
  });

  describe('getBrandContext', () => {
    it('returns null without a postgrest client, organizationId or brandId', async () => {
      expect(await getBrandContext(ORG_ID, BRAND_ID, null)).to.be.null;
      expect(await getBrandContext('', BRAND_ID, { from: () => {} })).to.be.null;
      expect(await getBrandContext(ORG_ID, '', { from: () => {} })).to.be.null;
    });

    it('maps the governed record to a camelCase DTO with canonical business goals', async () => {
      const row = {
        brand_id: BRAND_ID,
        organization_id: 'org-1',
        company_name: 'Lovesac',
        company_website: 'https://www.lovesac.com',
        industry: 'Home Furnishings',
        market_segment: ['Modular Sofas'],
        identity: {
          aliases: ['Lovesac'],
          headquarters: 'Stamford, CT',
          support_channels: [' help center ', ''],
          certifications: ['B Corp'],
          sustainability_posture: ' Net zero by 2030 ',
          product_line_categories: ['Sactionals'],
          buyer_personas: [
            {
              name: 'Home Furnishing Shopper',
              description: 'Buys modular furniture for a growing family',
              primary_product_lines: ['Sactionals'],
              topic_priorities: ['Durability', 'Modularity'],
            },
            { name: 'Minimal Persona' },
          ],
          top_competitors: [
            { name: 'Burrow', origin: 'Found Through Web Search' },
            { name: 'Sactionals Sub-brand', origin: 'Customer Configured' },
          ],
        },
        focus_areas: [{ name: 'Modular sofas', business_relevance: 0.8, rank: 1 }],
        field_provenance: { company_name: 'Found Through Web Search' },
        references: [{ url: 'https://investor.lovesac.com', via: 'web_search', title: 'Investor' }],
        // Generation-time snapshot label: superseded by the canonical goals below.
        business_goals_source: 'inferred',
        is_estimated: false,
        generated_at: '2026-09-23T00:00:00Z',
        status: 'active',
        updated_at: '2026-09-23T01:00:00Z',
        // Embedded canonical goals from brands.business_goals.
        brand: { business_goals: 'Win in the modular sofas market' },
      };
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: row, error: null }),
      };
      const result = await getBrandContext(ORG_ID, BRAND_ID, { from: sinon.stub().returns(query) });

      // Org-scoped as well as brand-scoped (defense in depth).
      expect(query.eq).to.have.been.calledWith('organization_id', ORG_ID);
      expect(query.eq).to.have.been.calledWith('brand_id', BRAND_ID);
      expect(query.eq).to.have.been.calledWith('status', 'active');
      expect(result.companyName).to.equal('Lovesac');
      expect(result.companyWebsite).to.equal('https://www.lovesac.com');
      expect(result.marketSegment).to.deep.equal(['Modular Sofas']);
      expect(result.identity.headquarters).to.equal('Stamford, CT');
      expect(result.identity.productLineCategories).to.deep.equal(['Sactionals']);
      expect(result.identity.supportChannels).to.deep.equal(['help center']);
      expect(result.identity.certifications).to.deep.equal(['B Corp']);
      expect(result.identity.sustainabilityPosture).to.equal('Net zero by 2030');
      // per-item competitor Origin surfaced (LLMO-7617)
      expect(result.identity.topCompetitors).to.deep.equal([
        { name: 'Burrow', origin: 'Found Through Web Search' },
        { name: 'Sactionals Sub-brand', origin: 'Customer Configured' },
      ]);
      // Focus areas are an Offsite-pipeline output, not part of the Brand Foundation DTO.
      expect(result).to.not.have.property('extended');
      expect(result).to.not.have.property('focusAreas');
      expect(result.references[0].url).to.equal('https://investor.lovesac.com');
      expect(result.fieldProvenance).to.deep.equal({ company_name: 'Found Through Web Search' });
      // Canonical goals come from brands.business_goals, not the roll-up snapshot.
      expect(result.businessGoals).to.equal('Win in the modular sofas market');
      // Describes the canonical value returned, not the generation-time snapshot.
      expect(result.businessGoalsSource).to.equal('customer');
      expect(result.isEstimated).to.be.false;
      expect(result.status).to.equal('active');
    });

    it('returns null when there is no active record', async () => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: null }),
      };
      const result = await getBrandContext(ORG_ID, BRAND_ID, { from: sinon.stub().returns(query) });
      expect(result).to.be.null;
    });

    it('reports businessGoalsSource=empty when the brand has no canonical goals', async () => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({
          data: {
            brand_id: BRAND_ID,
            organization_id: ORG_ID,
            company_name: 'Lovesac',
            business_goals_source: 'customer',
            status: 'active',
            brand: { business_goals: null },
          },
          error: null,
        }),
      };
      const result = await getBrandContext(ORG_ID, BRAND_ID, { from: sinon.stub().returns(query) });
      expect(result.businessGoals).to.equal(null);
      expect(result.businessGoalsSource).to.equal('empty');
      expect(result.identity.topCompetitors).to.deep.equal([]);
      expect(result.isEstimated).to.equal(true);
    });

    [
      ['identity keys are missing (legacy rows)', {}],
      ['sustainability posture is an empty string', { support_channels: [], sustainability_posture: '' }],
    ].forEach(([title, identity]) => {
      it(`returns empty profile identity values when ${title}`, async () => {
        const query = {
          select: sinon.stub().returnsThis(),
          eq: sinon.stub().returnsThis(),
          maybeSingle: sinon.stub().resolves({
            data: {
              brand_id: BRAND_ID,
              organization_id: ORG_ID,
              identity,
              status: 'active',
            },
            error: null,
          }),
        };
        const client = { from: sinon.stub().returns(query) };
        const result = await getBrandContext(ORG_ID, BRAND_ID, client);
        expect(result).to.not.have.property('extended');
        expect(result.identity.supportChannels).to.deep.equal([]);
        expect(result.identity.sustainabilityPosture).to.equal(null);
      });
    });

    it('throws when PostgREST returns an error', async () => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: { message: 'boom' } }),
      };
      await expect(getBrandContext(ORG_ID, BRAND_ID, { from: sinon.stub().returns(query) }))
        .to.be.rejectedWith('Failed to get brand context: boom');
    });
  });

  describe('setBrandSocialStatus', () => {
    it('returns null without a client or url', async () => {
      expect(await setBrandSocialStatus(BRAND_ID, 'https://x.com', 'active', null, 'a@b.co')).to.be.null;
      expect(await setBrandSocialStatus(BRAND_ID, '', 'active', { from: () => {} }, 'a@b.co')).to.be.null;
    });

    it('updates the row status (approve) and returns the mapped entry', async () => {
      const row = {
        url: 'https://linkedin.com/lovesac',
        regions: ['US'],
        source: 'discovered',
        status: 'active',
        brand: { semrush_sub_workspace_id: null },
      };
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: row, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      const result = await setBrandSocialStatus(BRAND_ID, row.url, 'active', client, 'a@b.co');
      expect(query.update.firstCall.args[0]).to.include({ status: 'active' });
      // Candidate-scoped: customer-authored rows are never approved/rejected.
      expect(query.neq).to.have.been.calledOnceWithExactly('source', 'customer');
      // Lifecycle-scoped: a soft-deleted or expired row is never revived by a review decision.
      expect(query.in).to.have.been.calledOnceWithExactly('status', ['pending', 'active', 'ignored']);
      expect(result).to.deep.equal({
        url: row.url, regions: ['US'], source: 'discovered', status: 'active',
      });
    });

    it('returns null when the url is not found', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      expect(await setBrandSocialStatus(BRAND_ID, 'https://x.com', 'ignored', client, 'a@b.co')).to.be.null;
    });
    it('throws when PostgREST returns an error', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: { message: 'boom' } }),
      };
      const client = { from: sinon.stub().returns(query) };
      await expect(setBrandSocialStatus(BRAND_ID, 'https://x.com', 'active', client, 'a@b.co'))
        .to.be.rejectedWith('Failed to set social status: boom');
    });

    it('returns null without a brand id', async () => {
      const client = { from: sinon.stub() };
      expect(await setBrandSocialStatus('', 'https://x.com', 'active', client, 'a@b.co')).to.be.null;
      expect(client.from).to.not.have.been.called;
    });
  });

  describe('setBrandUrlStatus', () => {
    it('returns null without a client or url', async () => {
      expect(await setBrandUrlStatus(BRAND_ID, 'https://x.com', 'active', null, 'a@b.co')).to.be.null;
      expect(await setBrandUrlStatus(BRAND_ID, '', 'active', { from: () => {} }, 'a@b.co')).to.be.null;
    });

    it('updates the row status (approve) and returns the mapped entry', async () => {
      const row = { url: 'https://sactionals.com/', source: 'discovered', status: 'active' };
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: row, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      const result = await setBrandUrlStatus(BRAND_ID, row.url, 'active', client, 'a@b.co');
      expect(query.update.firstCall.args[0]).to.include({ status: 'active' });
      // Candidate-scoped: customer-authored rows are never approved/rejected.
      expect(query.neq).to.have.been.calledOnceWithExactly('source', 'customer');
      // Lifecycle-scoped: a soft-deleted or expired row is never revived by a review decision.
      expect(query.in).to.have.been.calledOnceWithExactly('status', ['pending', 'active', 'ignored']);
      expect(result).to.deep.equal({ value: row.url, source: 'discovered', status: 'active' });
    });

    it('returns null when the url is not found', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      expect(await setBrandUrlStatus(BRAND_ID, 'https://x.com', 'ignored', client, 'a@b.co')).to.be.null;
    });

    it('throws when PostgREST returns an error', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: { message: 'boom' } }),
      };
      const client = { from: sinon.stub().returns(query) };
      await expect(setBrandUrlStatus(BRAND_ID, 'https://x.com', 'active', client, 'a@b.co'))
        .to.be.rejectedWith('Failed to set url status: boom');
    });
  });

  describe('setBrandCompetitorStatus', () => {
    [null, '', 'https://user:password@rival.example'].forEach((url) => {
      it(`rejects approval of an invalid stored URL ${JSON.stringify(url)} without writing`, async () => {
        const query = {
          select: sinon.stub().returnsThis(),
          eq: sinon.stub().returnsThis(),
          neq: sinon.stub().returnsThis(),
          in: sinon.stub().returnsThis(),
          update: sinon.spy(),
          maybeSingle: sinon.stub().resolves({
            data: {
              id: 'rival', url, source: 'discovered', status: 'pending',
            },
            error: null,
          }),
        };
        await expect(setBrandCompetitorStatus(BRAND_ID, 'Rival', 'active', { from: () => query }, 'reviewer')).to.be.rejectedWith('Competitor "Rival"');
        expect(query.update).not.to.have.been.called;
      });
    });

    it('returns null without a client or name', async () => {
      expect(await setBrandCompetitorStatus(BRAND_ID, 'La-Z-Boy', 'active', null, 'a@b.co')).to.be.null;
      expect(await setBrandCompetitorStatus(BRAND_ID, '', 'active', { from: () => {} }, 'a@b.co')).to.be.null;
    });

    it('updates the row status (approve) and returns the mapped entry', async () => {
      const row = {
        id: '44444444-4444-4444-8444-444444444444',
        updated_at: '2026-10-16T08:00:00Z',
        name: 'La-Z-Boy',
        url: 'https://la-z-boy.com',
        aliases: [],
        regions: ['US'],
        source: 'discovered',
        status: 'active',
        brand: { semrush_sub_workspace_id: null },
      };
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: row, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      const result = await setBrandCompetitorStatus(BRAND_ID, row.name, 'active', client, 'a@b.co');
      expect(query.update.firstCall.args[0]).to.include({ status: 'active' });
      expect(query.eq).to.have.been.calledWithExactly('updated_at', row.updated_at);
      // Candidate-scoped: customer-authored rows are never approved/rejected.
      expect(query.neq).to.have.been.calledTwice;
      expect(query.neq).to.have.been.calledWithExactly('source', 'customer');
      // Lifecycle-scoped: a soft-deleted or expired row is never revived by a review decision.
      expect(query.in).to.have.been.calledTwice;
      expect(query.in).to.have.been.calledWithExactly('status', ['pending', 'active', 'ignored']);
      expect(result).to.deep.equal({
        name: row.name, url: row.url, aliases: [], regions: ['US'], source: 'discovered', status: 'active',
      });
    });

    it('returns null when the competitor is not found', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      expect(await setBrandCompetitorStatus(BRAND_ID, 'Nope', 'ignored', client, 'a@b.co')).to.be.null;
    });

    it('distinguishes a missing approval candidate from a lost guarded approval', async () => {
      const candidate = {
        id: '44444444-4444-4444-8444-444444444444',
        url: 'https://rival.example',
        source: 'discovered',
        status: 'pending',
        updated_at: '2026-10-16T08:00:00Z',
      };
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub(),
      };
      const client = { from: () => query };
      query.maybeSingle.onCall(0).resolves({ data: null, error: null });
      expect(await setBrandCompetitorStatus(BRAND_ID, 'Rival', 'active', client, 'reviewer')).to.be.null;
      expect(query.update).not.to.have.been.called;
      query.maybeSingle.onCall(1).resolves({ data: candidate, error: null });
      query.maybeSingle.onCall(2).resolves({ data: null, error: null });
      const error = await setBrandCompetitorStatus(BRAND_ID, 'Rival', 'active', client, 'reviewer')
        .then(() => null, (caught) => caught);
      expect(error).to.include({ status: 409, code: 'brand_stale_write' });
      expect(query.update).to.have.been.calledOnce;
      expect(query.eq).to.have.been.calledWithExactly('id', candidate.id);
      expect(query.eq).to.have.been.calledWithExactly('url', candidate.url);
      expect(query.eq).to.have.been.calledWithExactly('updated_at', candidate.updated_at);
    });

    it('throws when PostgREST returns an error', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: { message: 'boom' } }),
      };
      const client = { from: sinon.stub().returns(query) };
      await expect(setBrandCompetitorStatus(BRAND_ID, 'La-Z-Boy', 'active', client, 'a@b.co'))
        .to.be.rejectedWith('Failed to read competitor status: boom');
    });
  });

  describe('setBrandAssociatedBrandStatus', () => {
    it('returns null without a client or name', async () => {
      expect(await setBrandAssociatedBrandStatus(BRAND_ID, 'StealthTech', 'active', null, 'a@b.co')).to.be.null;
      expect(await setBrandAssociatedBrandStatus(BRAND_ID, '', 'active', { from: () => {} }, 'a@b.co')).to.be.null;
    });

    it('updates the row status (approve) and returns the mapped entry', async () => {
      const row = {
        name: 'StealthTech',
        url: 'https://lovesac.com/stealthtech',
        regions: ['US'],
        source: 'ai_generated',
        status: 'active',
        brand: { semrush_sub_workspace_id: null },
      };
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: row, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      const result = await setBrandAssociatedBrandStatus(BRAND_ID, row.name, 'active', client, 'a@b.co');
      expect(query.update.firstCall.args[0]).to.include({ status: 'active' });
      // Candidate-scoped: customer-authored rows are never approved/rejected.
      expect(query.neq).to.have.been.calledOnceWithExactly('source', 'customer');
      // Lifecycle-scoped: a soft-deleted or expired row is never revived by a review decision.
      expect(query.in).to.have.been.calledOnceWithExactly('status', ['pending', 'active', 'ignored']);
      expect(result).to.deep.equal({
        name: row.name, url: row.url, regions: ['US'], source: 'ai_generated', status: 'active',
      });
    });

    it('returns null when the associated brand is not found', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: null }),
      };
      const client = { from: sinon.stub().returns(query) };
      expect(await setBrandAssociatedBrandStatus(BRAND_ID, 'Nope', 'ignored', client, 'a@b.co')).to.be.null;
    });

    it('throws when PostgREST returns an error', async () => {
      const query = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        in: sinon.stub().returnsThis(),
        select: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({ data: null, error: { message: 'boom' } }),
      };
      const client = { from: sinon.stub().returns(query) };
      await expect(setBrandAssociatedBrandStatus(BRAND_ID, 'StealthTech', 'active', client, 'a@b.co'))
        .to.be.rejectedWith('Failed to set associated brand status: boom');
    });
  });

  describe('V2 reads: review candidates are opt-in (LLMO-7617)', () => {
    const reviewRow = () => makeBrandRow({
      brand_social_accounts: [
        {
          url: 'https://x.com/mine', regions: [], source: 'customer', status: 'active',
        },
        {
          url: 'https://x.com/approved', regions: [], source: 'discovered', status: 'active',
        },
        {
          url: 'https://x.com/pending', regions: [], source: 'discovered', status: 'pending',
        },
        {
          url: 'https://x.com/rejected', regions: [], source: 'discovered', status: 'ignored',
        },
        {
          url: 'https://x.com/removed', regions: [], source: 'customer', status: 'deleted',
        },
      ],
      competitors: [
        {
          name: 'Mine', url: null, aliases: [], regions: [], source: 'customer', status: 'active',
        },
        {
          name: 'Approved', url: null, aliases: [], regions: [], source: 'discovered', status: 'active',
        },
        {
          name: 'Pending', url: null, aliases: [], regions: [], source: 'ai_generated', status: 'pending',
        },
        {
          name: 'Rejected', url: null, aliases: [], regions: [], source: 'discovered', status: 'ignored',
        },
      ],
      brand_associated_brands: [
        {
          name: 'SubMine', url: null, regions: [], source: 'customer', status: 'active',
        },
        {
          name: 'SubPending', url: null, regions: [], source: 'ai_generated', status: 'pending',
        },
        {
          name: 'SubRejected', url: null, regions: [], source: 'ai_generated', status: 'ignored',
        },
      ],
      brand_urls: [
        { url: 'https://mine.example', source: 'customer', status: 'active' },
        { url: 'https://approved.example', source: 'discovered', status: 'active' },
        { url: 'https://pending.example', source: 'discovered', status: 'pending' },
        { url: 'https://rejected.example', source: 'discovered', status: 'ignored' },
      ],
    });
    const clientFor = (data) => ({
      from: sinon.stub().returns(createChainableQuery({ data, error: null })),
    });
    const pick = (list, key) => list.map((entry) => entry[key]);

    it('getBrandById lists accepted entries only by default', async () => {
      const brand = await getBrandById(ORG_ID, BRAND_ID, clientFor(reviewRow()));
      expect(pick(brand.socialAccounts, 'url')).to.deep.equal([
        'https://x.com/mine', 'https://x.com/approved',
      ]);
      expect(pick(brand.competitors, 'name')).to.deep.equal(['Mine', 'Approved']);
      expect(pick(brand.relatedBrands, 'name')).to.deep.equal(['SubMine']);
      expect(pick(brand.urls, 'value')).to.deep.equal([
        'https://mine.example', 'https://approved.example',
      ]);
    });

    it('getBrandById adds pending candidates on request, never rejected or removed', async () => {
      const brand = await getBrandById(
        ORG_ID,
        BRAND_ID,
        clientFor(reviewRow()),
        { includeCandidates: true },
      );
      expect(pick(brand.socialAccounts, 'url')).to.deep.equal([
        'https://x.com/mine', 'https://x.com/approved', 'https://x.com/pending',
      ]);
      expect(brand.competitors[2]).to.include({
        name: 'Pending', source: 'ai_generated', status: 'pending',
      });
      expect(pick(brand.competitors, 'name')).to.deep.equal(['Mine', 'Approved', 'Pending']);
      expect(pick(brand.relatedBrands, 'name')).to.deep.equal(['SubMine', 'SubPending']);
      expect(pick(brand.urls, 'value')).to.deep.equal([
        'https://mine.example', 'https://approved.example', 'https://pending.example',
      ]);
    });

    it('listBrands applies the same visibility to every row', async () => {
      const client = clientFor([reviewRow(), reviewRow()]);
      const operational = await listBrands(ORG_ID, client);
      expect(operational.map((b) => pick(b.competitors, 'name'))).to.deep.equal([
        ['Mine', 'Approved'], ['Mine', 'Approved'],
      ]);
      const forReview = await listBrands(ORG_ID, client, { includeCandidates: true });
      expect(forReview.map((b) => pick(b.competitors, 'name'))).to.deep.equal([
        ['Mine', 'Approved', 'Pending'], ['Mine', 'Approved', 'Pending'],
      ]);
    });

    describe('legacy brand_sites URL fallback', () => {
      const legacySites = [{
        site_id: 'site-1', paths: [], sites: { base_url: 'https://legacy.example' },
      }];

      it('keeps a legacy brand\'s onboarded URLs when brand_urls holds only discoveries', async () => {
        const row = makeBrandRow({
          brand_sites: legacySites,
          brand_urls: [{ url: 'https://pending.example', source: 'discovered', status: 'pending' }],
        });
        const operational = await getBrandById(ORG_ID, BRAND_ID, clientFor(row));
        expect(operational.urls).to.deep.equal([{
          value: 'https://legacy.example',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        }]);
        const forReview = await getBrandById(
          ORG_ID,
          BRAND_ID,
          clientFor(row),
          { includeCandidates: true },
        );
        expect(forReview.urls[1]).to.deep.equal({
          value: 'https://pending.example', onboarded: false, source: 'discovered', status: 'pending',
        });
      });

      it('never surfaces a rejected discovery and de-duplicates an accepted one', async () => {
        const row = makeBrandRow({
          brand_sites: legacySites,
          brand_urls: [
            { url: 'https://rejected.example', source: 'discovered', status: 'ignored' },
            { url: 'https://legacy.example', source: 'discovered', status: 'active' },
          ],
        });
        const brand = await getBrandById(
          ORG_ID,
          BRAND_ID,
          clientFor(row),
          { includeCandidates: true },
        );
        expect(pick(brand.urls, 'value')).to.deep.equal(['https://legacy.example']);
        expect(brand.urls[0].source).to.equal('customer');
      });

      it('does not resurrect a customer URL whose brand_urls row is no longer active', async () => {
        const row = makeBrandRow({
          brand_sites: legacySites,
          brand_urls: [{ url: 'https://legacy.example', source: 'customer', status: 'deleted' }],
        });
        const brand = await getBrandById(ORG_ID, BRAND_ID, clientFor(row));
        expect(brand.urls).to.deep.equal([]);
      });
    });

    it('does not let a pending discovery un-hide a serenity market mirror site', async () => {
      const row = makeBrandRow({
        brand_sites: [{
          site_id: 'market-site', paths: [], type: 'serenity', sites: { base_url: 'https://market.example' },
        }],
        brand_urls: [{ url: 'https://market.example', source: 'discovered', status: 'pending' }],
      });
      const brand = await getBrandById(
        ORG_ID,
        BRAND_ID,
        clientFor(row),
        { includeCandidates: true },
      );
      expect(brand.siteIds).to.deep.equal([]);
      expect(brand.urls).to.deep.equal([{
        value: 'https://market.example', onboarded: false, source: 'discovered', status: 'pending',
      }]);
    });
  });

  describe('withoutReviewCandidates (LLMO-7617)', () => {
    it('drops echoed discovered/AI-generated entries from the reviewable collections', () => {
      const input = {
        name: 'Acme',
        urls: [
          { value: 'https://mine.example' },
          { value: 'https://found.example', source: 'discovered', status: 'pending' },
          { value: 'https://kept.example', source: 'customer', status: 'active' },
        ],
        socialAccounts: [{ url: 'https://x.com/ai', source: 'ai_generated', status: 'active' }],
        competitors: ['StringRival', { name: 'Found', source: 'discovered' }, { name: 'Mine' }],
        relatedBrands: [{ name: 'Sub', source: 'ai_generated', status: 'pending' }],
        brandAliases: [{ name: 'Alias', source: 'discovered' }],
      };
      const result = withoutReviewCandidates(input);
      expect(result).to.not.equal(input);
      expect(result.urls).to.deep.equal([
        { value: 'https://mine.example' },
        { value: 'https://kept.example', source: 'customer', status: 'active' },
      ]);
      expect(result.socialAccounts).to.deep.equal([]);
      expect(result.competitors).to.deep.equal(['StringRival', { name: 'Mine' }]);
      expect(result.relatedBrands).to.deep.equal([]);
      // Non-reviewable collections pass through untouched, and the input is not mutated.
      expect(result.brandAliases).to.equal(input.brandAliases);
      expect(input.urls).to.have.length(3);
    });

    it('returns the payload itself when there is nothing to strip', () => {
      const input = { name: 'Acme', competitors: [{ name: 'Mine', source: 'customer' }], urls: null };
      expect(withoutReviewCandidates(input)).to.equal(input);
      expect(withoutReviewCandidates(undefined)).to.equal(undefined);
      expect(withoutReviewCandidates(null)).to.equal(null);
    });
  });

  describe('getBrandById', () => {
    const profileClientFor = (row) => ({
      from: sinon.stub().returns(createChainableQuery({ data: row, error: null })),
    });

    it('returns null when postgrestClient is missing', async () => {
      expect(await getBrandById(ORG_ID, BRAND_ID, null)).to.be.null;
    });

    it('returns null when brandId is empty', async () => {
      expect(await getBrandById(ORG_ID, '', { from: () => {} })).to.be.null;
    });

    describe('section edits', () => {
      const EMBED = 'section_edits:brand_section_edits(section, updated_at, updated_by)';
      const readWith = async (embed, options) => {
        const selects = [];
        const query = {
          select: (columns) => {
            selects.push(columns);
            return query;
          },
          eq: () => query,
          maybeSingle: async () => ({ data: makeBrandRow({ section_edits: embed }), error: null }),
        };
        const brand = await getBrandById(ORG_ID, BRAND_ID, { from: () => query }, options);
        return { brand, select: selects[0] };
      };

      it('embeds and maps the rows to a section-keyed map only for an includeSectionEdits read', async () => {
        const rows = [
          { section: 'name', updated_at: '2026-11-16T10:00:00Z', updated_by: 'a@example.com' },
          { section: 'details.profile', updated_at: '2026-11-15T09:00:00Z', updated_by: 'b@example.com' },
        ];
        const { brand, select } = await readWith(rows, {
          includeSectionEdits: true, includeProfile: true,
        });

        expect(select).to.include(EMBED);
        expect(brand.sectionEdits).to.deep.equal({
          name: { updatedAt: '2026-11-16T10:00:00Z', updatedBy: 'a@example.com' },
          'details.profile': { updatedAt: '2026-11-15T09:00:00Z', updatedBy: 'b@example.com' },
        });

        const withoutProfile = await readWith(rows, { includeSectionEdits: true });
        expect(withoutProfile.brand.sectionEdits).to.deep.equal({
          name: { updatedAt: '2026-11-16T10:00:00Z', updatedBy: 'a@example.com' },
        });

        const plain = await readWith(rows, {});
        expect(plain.select).to.not.include('brand_section_edits');
        expect(plain.brand).to.not.have.property('sectionEdits');
      });

      it('maps an empty or missing embed to {}', async () => {
        for (const embed of [[], null, undefined]) {
          // eslint-disable-next-line no-await-in-loop
          const { brand } = await readWith(embed, { includeSectionEdits: true });
          expect(brand.sectionEdits).to.deep.equal({});
        }
      });
    });

    describe('brand-profile fields', () => {
      const EMPTY = {
        keyProducts: { value: [], source: null },
        brandVoiceAttributes: { value: [], source: null },
        certifications: { value: [], source: null },
        supportChannels: { value: [], source: null },
        brandTagline: { value: null, source: null },
        missionStatement: { value: null, source: null },
        sustainabilityPosture: { value: null, source: null },
        buyerPersonas: { value: [], source: null },
      };
      // One embedded row as BRAND_PROFILE_EMBED projects it: identity values and `<key>_label`s.
      const record = ({ identity = {}, field_provenance: labels = {}, ...rest } = {}) => ({
        status: 'active',
        organization_id: ORG_ID,
        ...identity,
        ...Object.fromEntries(Object.entries(labels).map(([k, v]) => [`${k}_label`, v])),
        ...rest,
      });
      const profileOf = async (embed) => getBrandById(
        ORG_ID,
        BRAND_ID,
        profileClientFor(makeBrandRow({ organization_id: ORG_ID, brand_profile: embed })),
        { includeProfile: true },
      );

      // Records the select string and filters of one brand read.
      const recordingClient = (data) => {
        const calls = { select: [], eq: [] };
        const query = {
          select: (columns) => {
            calls.select.push(columns);
            return query;
          },
          eq: (column, value) => {
            calls.eq.push([column, value]);
            return query;
          },
          neq: () => query,
          order: () => query,
          maybeSingle: async () => ({ data, error: null }),
          then: (resolve) => resolve({ data: [data], error: null }),
        };
        return { calls, client: { from: () => query } };
      };

      it('embeds, filters and projects the profile only for an includeProfile read', async () => {
        const plain = recordingClient(makeBrandRow());
        const brand = await getBrandById(ORG_ID, BRAND_ID, plain.client);

        expect(plain.calls.select[0]).to.not.include('brand_profile:brand_context(');
        expect(plain.calls.eq.map(([c]) => c)).to.not.include('brand_profile.status');
        expect(brand).to.not.have.property('keyProducts');

        const withProfile = recordingClient(
          makeBrandRow({ organization_id: ORG_ID, brand_profile: [] }),
        );
        const read = await getBrandById(
          ORG_ID,
          BRAND_ID,
          withProfile.client,
          { includeProfile: true },
        );

        expect(withProfile.calls.select[0]).to.include(
          'brand_profile:brand_context(status, organization_id, key_products:identity->key_products, '
          + 'key_products_label:field_provenance->>key_products',
        );
        // Only the projected keys, never the whole jsonb columns.
        expect(withProfile.calls.select[0]).to.not.match(/[(,]\s*(identity|field_provenance)\s*[,)]/);
        expect(withProfile.calls.eq).to.deep.include.members([
          ['brand_profile.status', 'active'],
          ['brand_profile.organization_id', ORG_ID],
        ]);
        expect(read).to.deep.include(EMPTY);
      });

      it('lists brands with the profile only for an includeProfile read', async () => {
        const plain = recordingClient(makeBrandRow());
        expect((await listBrands(ORG_ID, plain.client))[0]).to.not.have.property('keyProducts');
        expect(plain.calls.select[0]).to.not.include('brand_profile:brand_context(');

        const withProfile = recordingClient(
          makeBrandRow({ organization_id: ORG_ID, brand_profile: [] }),
        );
        const [listed] = await listBrands(ORG_ID, withProfile.client, { includeProfile: true });

        expect(withProfile.calls.select[0]).to.include('brand_profile:brand_context(');
        expect(withProfile.calls.eq).to.deep.include(['brand_profile.status', 'active']);
        expect(listed).to.deep.include(EMPTY);
      });

      it('maps values and labels to { value, source }, trimming and dropping blanks', async () => {
        const brand = await profileOf(record({
          identity: {
            key_products: [' Sactionals ', ' ', 42],
            brand_voice: ['bold'],
            certifications: ['B Corp'],
            support_channels: ['help center'],
            brand_tagline: ' Designed for Life ',
            mission_statement: '  ',
            sustainability_posture: 'Net zero',
            buyer_personas: [
              {
                name: ' CFO ', description: 'Owns budget', primary_product_lines: ['Payments'], topic_priorities: ['pricing'],
              },
              { description: 'no name' },
              null,
              { name: 'IT buyer' },
            ],
          },
          field_provenance: {
            key_products: 'Found Through Web Search',
            brand_voice: 'Customer-Configured',
            certifications: 'Found Through Web Search',
            support_channels: 'AI-discovered',
            brand_tagline: 'Unknown label',
            mission_statement: 'Found Through Web Search',
            sustainability_posture: 'AI-discovered',
            buyer_personas: 'Customer-Configured',
          },
        }));

        expect(brand).to.deep.include({
          keyProducts: { value: ['Sactionals'], source: 'discovered' },
          brandVoiceAttributes: { value: ['bold'], source: 'customer' },
          certifications: { value: ['B Corp'], source: 'discovered' },
          supportChannels: { value: ['help center'], source: 'ai_generated' },
          // A filled value with an unrecognized label keeps its value.
          brandTagline: { value: 'Designed for Life', source: null },
          missionStatement: { value: null, source: null },
          sustainabilityPosture: { value: 'Net zero', source: 'ai_generated' },
          buyerPersonas: {
            value: [
              {
                name: 'CFO', description: 'Owns budget', primaryProductLines: ['Payments'], topicPriorities: ['pricing'],
              },
              {
                name: 'IT buyer', description: null, primaryProductLines: [], topicPriorities: [],
              },
            ],
            source: 'customer',
          },
        });
      });

      it('accepts the embed as an object or as an array', async () => {
        const embed = record({ identity: { brand_tagline: 'Hi' }, field_provenance: { brand_tagline: 'AI-discovered' } });

        expect((await profileOf(embed)).brandTagline).to.deep.equal({ value: 'Hi', source: 'ai_generated' });
        expect((await profileOf([embed])).brandTagline).to.deep.equal({ value: 'Hi', source: 'ai_generated' });
      });

      it('returns empty fields without a record, with an empty array or with an empty record', async () => {
        for (const embed of [null, [], {}, record()]) {
          // eslint-disable-next-line no-await-in-loop
          expect(await profileOf(embed)).to.deep.include(EMPTY);
        }
      });

      it('ignores a record that is not active', async () => {
        for (const status of ['expired', 'ignored', 'deleted']) {
          // eslint-disable-next-line no-await-in-loop
          const brand = await profileOf(record({ status, identity: { brand_tagline: 'Old' } }));
          expect(brand.brandTagline).to.deep.equal({ value: null, source: null });
        }
      });

      it('picks the active record out of several', async () => {
        const brand = await profileOf([
          record({ status: 'expired', identity: { brand_tagline: 'Old' } }),
          record({ identity: { brand_tagline: 'Current' } }),
        ]);

        expect(brand.brandTagline.value).to.equal('Current');
      });

      it('ignores a record of another organization', async () => {
        const brand = await profileOf(record({
          organization_id: 'other-org',
          identity: { brand_tagline: 'Elsewhere' },
        }));

        expect(brand.brandTagline).to.deep.equal({ value: null, source: null });
      });

      it('returns a null source for labels that only exist on Object.prototype', async () => {
        const brand = await profileOf(record({
          identity: { brand_tagline: 'Hi', key_products: ['A'] },
          field_provenance: { brand_tagline: 'constructor', key_products: 'toString' },
        }));

        expect(brand.brandTagline.source).to.equal(null);
        expect(brand.keyProducts.source).to.equal(null);
      });

      it('tolerates values and labels of the wrong type', async () => {
        const brand = await profileOf(record({
          identity: { key_products: 'Sofa', brand_tagline: ['Hi'] },
          field_provenance: { key_products: ['Found Through Web Search'] },
        }));

        expect(brand).to.deep.include(EMPTY);
      });
    });

    it('returns mapped brand with all normalized child fields', async () => {
      const dbRow = makeBrandRow({
        regions: ['US'],
        brand_aliases: [{ alias: 'TB', regions: ['US'] }],
        brand_social_accounts: [{ url: 'https://twitter.com/test', regions: ['US'] }],
        brand_earned_sources: [{ name: 'Blog', url: 'https://blog.example.com', regions: [] }],
        competitors: [{ name: 'Rival', url: null, regions: [] }],
        brand_sites: [{ site_id: 'site-uuid-1', paths: [], sites: { base_url: 'https://example.com' } }],
        updated_by: 'user@test.com',
      });

      const query = createChainableQuery({ data: dbRow, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandById(ORG_ID, BRAND_ID, postgrestClient);

      expect(result).to.include({ id: BRAND_ID, name: 'TestBrand', status: 'active' });
      expect(result.brandAliases).to.deep.equal([{ name: 'TB', regions: ['US'] }]);
      expect(result.competitors).to.deep.equal([{
        name: 'Rival', url: null, aliases: [], regions: [], source: 'customer', status: 'active',
      }]);
      expect(result.siteIds).to.deep.equal(['site-uuid-1']);
      expect(result.urls).to.deep.equal([
        {
          value: 'https://example.com',
          onboarded: true,
          siteId: 'site-uuid-1',
          source: 'customer',
          status: 'active',
        },
      ]);
      expect(result.socialAccounts).to.deep.equal([{
        url: 'https://twitter.com/test', regions: ['US'], source: 'customer', status: 'active',
      }]);
      expect(result.earnedContent).to.deep.equal([{ name: 'Blog', url: 'https://blog.example.com', regions: [] }]);
    });

    it('excludes Serenity market-site rows (type=serenity) from urls[] and siteIds', async () => {
      // A brand is a shell with no domain of its own; each market has its own
      // domain → its own site, linked via a type=serenity brand_sites row. Those
      // rows are a pure backend linkage and must not surface in the brand response.
      const dbRow = makeBrandRow({
        brand_sites: [
          {
            site_id: 'own-site', paths: ['/'], type: 'base', sites: { base_url: 'https://acme.com' },
          },
          {
            site_id: 'market-site', paths: ['/'], type: 'serenity', sites: { base_url: 'https://acme.fr' },
          },
        ],
      });
      const query = createChainableQuery({ data: dbRow, error: null });
      const result = await getBrandById(ORG_ID, BRAND_ID, { from: sinon.stub().returns(query) });

      // market-site excluded from siteIds; its domain absent from urls[].
      expect(result.siteIds).to.deep.equal(['own-site']);
      const urlValues = result.urls.map((u) => u.value);
      expect(urlValues).to.include('https://acme.com');
      expect(urlValues).to.not.include('https://acme.fr');
    });

    it('surfaces a Serenity row when its domain is ALSO an explicit brand URL', async () => {
      // A market domain that the brand also lists as a brand URL IS a brand URL —
      // it must keep onboarded/siteId status rather than vanishing behind the
      // serenity exclusion. syncBrandSites collapses the overlap into one
      // serenity-typed row (one per (brand, site)); mapDbBrandToV2 surfaces it
      // because brand_urls references the same base.
      const dbRow = makeBrandRow({
        brand_urls: [{ url: 'https://acme.com' }],
        brand_sites: [
          {
            site_id: 'shared-site', paths: ['/'], type: 'serenity', sites: { base_url: 'https://acme.com' },
          },
        ],
      });
      const query = createChainableQuery({ data: dbRow, error: null });
      const result = await getBrandById(ORG_ID, BRAND_ID, { from: sinon.stub().returns(query) });

      // The brand URL stays onboarded and the site appears in siteIds.
      expect(result.siteIds).to.deep.equal(['shared-site']);
      const acme = result.urls.find((u) => u.value === 'https://acme.com');
      expect(acme).to.exist;
      expect(acme.onboarded).to.equal(true);
      expect(acme.siteId).to.equal('shared-site');
    });

    it('maps semrush_sub_workspace_id to semrushSubWorkspaceId (write-of-record), null when absent', async () => {
      const mirroredRow = makeBrandRow({ semrush_sub_workspace_id: 'ws-sub-123' });
      const mirroredQuery = createChainableQuery({ data: mirroredRow, error: null });
      const mirroredResult = await getBrandById(
        ORG_ID,
        BRAND_ID,
        { from: sinon.stub().returns(mirroredQuery) },
      );
      expect(mirroredResult.semrushSubWorkspaceId).to.equal('ws-sub-123');

      const flatQuery = createChainableQuery({ data: makeBrandRow(), error: null });
      const flatResult = await getBrandById(
        ORG_ID,
        BRAND_ID,
        { from: sinon.stub().returns(flatQuery) },
      );
      expect(flatResult.semrushSubWorkspaceId).to.equal(null);
    });

    it('maps pending_semrush_provisioning to pendingSemrushProvisioning (draft), null when absent', async () => {
      const draft = { primaryUrl: 'https://acme.com', markets: [{ market: 'US', languageCode: 'en' }] };
      const draftRow = makeBrandRow({ status: 'pending', pending_semrush_provisioning: draft });
      const draftQuery = createChainableQuery({ data: draftRow, error: null });
      const draftResult = await getBrandById(
        ORG_ID,
        BRAND_ID,
        { from: sinon.stub().returns(draftQuery) },
      );
      expect(draftResult.pendingSemrushProvisioning).to.deep.equal(draft);

      // Non-draft brand: no pending_semrush_provisioning column → null.
      const flatQuery = createChainableQuery({ data: makeBrandRow(), error: null });
      const flatResult = await getBrandById(
        ORG_ID,
        BRAND_ID,
        { from: sinon.stub().returns(flatQuery) },
      );
      expect(flatResult.pendingSemrushProvisioning).to.equal(null);
    });

    it('maps semrush_provisioning_* columns to the read-only semrushProvisioning* fields, null when absent', async () => {
      const startedAt = '2026-01-02T03:04:05.000Z';
      const row = makeBrandRow({
        semrush_provisioning_status: 'failed',
        semrush_provisioning_error: 'boom',
        semrush_provisioning_started_at: startedAt,
      });
      const result = await getBrandById(
        ORG_ID,
        BRAND_ID,
        { from: sinon.stub().returns(createChainableQuery({ data: row, error: null })) },
      );
      expect(result.semrushProvisioningStatus).to.equal('failed');
      expect(result.semrushProvisioningError).to.equal('boom');
      expect(result.semrushProvisioningStartedAt).to.equal(startedAt);

      const bare = await getBrandById(
        ORG_ID,
        BRAND_ID,
        { from: sinon.stub().returns(createChainableQuery({ data: makeBrandRow(), error: null })) },
      );
      expect(bare.semrushProvisioningStatus).to.equal(null);
      expect(bare.semrushProvisioningError).to.equal(null);
      expect(bare.semrushProvisioningStartedAt).to.equal(null);
    });

    [
      ['active', 'ready'],
      ['pending', 'pending'],
      ['active', 'failed'],
    ].forEach(([brandStatus, provStatus]) => {
      it(`emits populated semrushProvisioning* fields for a ${brandStatus} brand (${provStatus})`, async () => {
        const startedAt = '2026-01-02T03:04:05.000Z';
        const row = makeBrandRow({
          status: brandStatus,
          semrush_provisioning_status: provStatus,
          semrush_provisioning_error: 'boom',
          semrush_provisioning_started_at: startedAt,
        });
        const result = await getBrandById(
          ORG_ID,
          BRAND_ID,
          { from: sinon.stub().returns(createChainableQuery({ data: row, error: null })) },
        );
        expect(result.semrushProvisioningStatus).to.equal(provStatus);
        expect(result.semrushProvisioningError).to.equal(provStatus === 'failed' ? 'boom' : null);
        expect(result.semrushProvisioningStartedAt).to.equal(startedAt);
      });
    });

    ['deleted', 'ignored'].forEach((brandStatus) => {
      it(`returns null semrushProvisioning* fields for a ${brandStatus} brand even when populated`, async () => {
        const row = makeBrandRow({
          status: brandStatus,
          semrush_provisioning_status: 'failed',
          semrush_provisioning_error: 'boom',
          semrush_provisioning_started_at: '2026-01-02T03:04:05.000Z',
        });
        const result = await getBrandById(
          ORG_ID,
          BRAND_ID,
          { from: sinon.stub().returns(createChainableQuery({ data: row, error: null })) },
        );
        expect(result.status).to.equal(brandStatus);
        expect(result.semrushProvisioningStatus).to.equal(null);
        expect(result.semrushProvisioningError).to.equal(null);
        expect(result.semrushProvisioningStartedAt).to.equal(null);
      });
    });

    it('defaults to empty regions when competitor regions is missing', async () => {
      const dbRow = makeBrandRow({
        competitors: [{ name: 'Rival', url: null }], // no regions key — triggers || []
      });

      const query = createChainableQuery({ data: dbRow, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandById(ORG_ID, BRAND_ID, postgrestClient);
      expect(result.competitors).to.deep.equal([{
        name: 'Rival', url: null, aliases: [], regions: [], source: 'customer', status: 'active',
      }]);
    });

    it('applies || fallbacks for null origin, null regions on child rows, null base_url and null paths on brand_sites', async () => {
      const dbRow = makeBrandRow({
        origin: null, // || 'human'
        brand_social_accounts: [{ url: 'https://x.com', regions: null }], // regions: || []
        brand_earned_sources: [{ name: 'Blog', url: 'https://b.com', regions: null }], // || []
        brand_aliases: [{ alias: 'TB', regions: null }], // regions: || []
        brand_sites: [
          { site_id: 'site-1', paths: null, sites: { base_url: 'https://x.com' } }, // paths: || []
          { site_id: 'site-2', paths: [], sites: null }, // no base_url → skip
        ],
      });

      const query = createChainableQuery({ data: dbRow, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandById(ORG_ID, BRAND_ID, postgrestClient);
      expect(result.origin).to.equal('human');
      expect(result.socialAccounts).to.deep.equal([{
        url: 'https://x.com', regions: [], source: 'customer', status: 'active',
      }]);
      expect(result.earnedContent).to.deep.equal([{ name: 'Blog', url: 'https://b.com', regions: [] }]);
      expect(result.brandAliases).to.deep.equal([{ name: 'TB', regions: [] }]);
      // site-2 skipped (no base_url); site-1 null paths → [] → no paths → base URL returned
      expect(result.urls).to.deep.equal([
        {
          value: 'https://x.com',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('uses base_site join for baseSiteId and baseUrl when available', async () => {
      const dbRow = makeBrandRow({
        base_site: { id: 'joined-site-id', base_url: 'https://joined.com' },
        site_id: 'fallback-site-id',
      });

      const query = createChainableQuery({ data: dbRow, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandById(ORG_ID, BRAND_ID, postgrestClient);
      expect(result.baseSiteId).to.equal('joined-site-id');
      expect(result.baseUrl).to.equal('https://joined.com');
    });

    it('returns null when brand not found', async () => {
      const query = createChainableQuery({ data: null, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandById(ORG_ID, BRAND_ID, postgrestClient);
      expect(result).to.be.null;
    });

    it('throws on database error', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };

      await expect(getBrandById(ORG_ID, BRAND_ID, postgrestClient)).to.be.rejectedWith('Failed to get brand');
    });
  });

  describe('getBrandSiteMembership', () => {
    let query;
    let client;
    let row;

    beforeEach(() => {
      row = makeBrandRow({ site_id: '44444444-4444-4444-8444-444444444444' });
      query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().callsFake(async () => ({ data: row, error: null })),
      };
      client = { from: sinon.stub().returns(query) };
    });

    afterEach(() => sinon.restore());

    [null, undefined, {}].forEach((missingClient) => {
      it(`matches the identity reader for unavailable client ${JSON.stringify(missingClient)}`, async () => {
        expect(await brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, missingClient))
          .to.equal(null);
        expect(await getBrandIdentity(ORG_ID, BRAND_ID, missingClient)).to.equal(null);
      });
    });

    [undefined, null, ''].forEach((brandId) => {
      it(`matches the identity reader for absent or empty brand ID ${JSON.stringify(brandId)}`, async () => {
        expect(await brandsStorage.getBrandSiteMembership(ORG_ID, brandId, client)).to.equal(null);
        expect(await getBrandIdentity(ORG_ID, brandId, client)).to.equal(null);
        expect(client.from.called).to.equal(false);
      });
    });

    it('reads only org-scoped product-visible membership fields', async () => {
      const result = await brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, client);
      expect(result).to.deep.equal({ baseSiteId: row.site_id, siteIds: [] });
      expect(client.from.firstCall.args).to.deep.equal(['brands']);
      expect(query.eq.args).to.deep.equal([['organization_id', ORG_ID], ['id', BRAND_ID]]);
      expect(query.select.firstCall.args).to.deep.equal([
        'site_id, brand_sites(site_id, type, sites(base_url)), brand_urls(url, status)',
      ]);
    });

    [
      { type: undefined, status: undefined, visible: true },
      { type: 'citation', status: undefined, visible: true },
      { type: 'serenity', status: 'active', visible: true },
      { type: 'serenity', status: undefined, visible: true },
      { type: 'serenity', status: 'pending', visible: false },
      { type: 'serenity', status: 'ignored', visible: false },
      { type: 'serenity', status: 'deleted', visible: false },
    ].forEach(({ type, status, visible }) => {
      it(`preserves membership visibility for ${type}/${status}`, async () => {
        row.brand_sites = [{
          site_id: PRODUCT_SITE_ID, type, sites: { base_url: 'https://example.com' },
        }];
        row.brand_urls = [{ url: 'https://example.com/path', status }];
        const membership = await brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, client);
        const fullBrand = await getBrandById(ORG_ID, BRAND_ID, client);
        expect(membership.siteIds).to.deep.equal(visible ? [PRODUCT_SITE_ID] : []);
        expect(membership.siteIds).to.deep.equal(fullBrand.siteIds);
      });
    });

    it('excludes a backend-only mirror without an accepted brand URL', async () => {
      row.brand_sites = [{
        site_id: PRODUCT_SITE_ID, type: 'serenity', sites: { base_url: 'https://example.com' },
      }];
      expect((await brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, client)).siteIds)
        .to.deep.equal([]);
    });

    it('returns exactly the primary and linked membership fields', async () => {
      row.competitors = { invalid: 'unrelated collection' };
      const result = await brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, client);
      expect(result).to.have.all.keys('baseSiteId', 'siteIds');
      expect(result.siteIds).to.deep.equal([]);
    });

    it('returns null for a missing or cross-org row', async () => {
      row = null;
      expect(await brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, client)).to.equal(null);
    });

    it('preserves a null primary site for linked-only brands', async () => {
      row.site_id = null;
      expect((await brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, client)).baseSiteId)
        .to.equal(null);
    });

    it('keeps provider failures marked and wrapped', async () => {
      const cause = { message: 'private provider detail' };
      query.maybeSingle.resolves({ data: null, error: cause });
      await expect(brandsStorage.getBrandSiteMembership(ORG_ID, BRAND_ID, client))
        .to.be.rejectedWith('Failed to get brand site membership')
        .and.eventually.include({ brandLookupCategory: 'postgrest_failure', cause });
    });
  });

  describe('getBrandIdentity', () => {
    let sandbox;
    beforeEach(() => {
      sandbox = sinon.createSandbox();
    });
    afterEach(() => sandbox.restore());

    it('projects the default market from the same organization-scoped identity read', async () => {
      const query = {
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({
          data: {
            id: BRAND_ID,
            name: 'TestBrand',
            default_market_location_id: 2840,
            default_market_language: 'en',
          },
          error: null,
        }),
      };
      const client = { from: sandbox.stub().returns(query) };
      const identity = await getBrandIdentity(ORG_ID, BRAND_ID, client);
      expect(identity).to.include({ defaultMarketLocationId: 2840, defaultMarketLanguage: 'en' });
      expect(client.from).to.have.been.calledOnceWithExactly('brands');
      expect(query.select.firstCall.args[0]).to.include('default_market_location_id')
        .and.include('default_market_language');
      expect(query.eq.getCalls().map((call) => call.args)).to.deep.equal([
        ['organization_id', ORG_ID], ['id', BRAND_ID],
      ]);
    });

    it('returns null when postgrestClient is missing', async () => {
      expect(await getBrandIdentity(ORG_ID, BRAND_ID, null)).to.be.null;
    });

    it('returns null when brandId is empty', async () => {
      expect(await getBrandIdentity(ORG_ID, '', { from: () => {} })).to.be.null;
    });

    it('returns the lightweight identity with the primary Site id', async () => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves({
          data: {
            id: BRAND_ID,
            name: 'TestBrand',
            site_id: 'site-1',
            created_by: 'llmo-slack-onboarding',
            status: 'active',
          },
          error: null,
        }),
      };
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandIdentity(ORG_ID, BRAND_ID, postgrestClient);

      expect(result).to.deep.equal({
        id: BRAND_ID,
        name: 'TestBrand',
        baseSiteId: 'site-1',
        createdBy: 'llmo-slack-onboarding',
        status: 'active',
        defaultMarketLocationId: null,
        defaultMarketLanguage: null,
      });
      expect(postgrestClient.from).to.have.been.calledOnceWithExactly('brands');
      expect(query.select).to.have.been.calledOnceWithExactly(
        'id, name, site_id, created_by, status, default_market_location_id, default_market_language',
      );
      expect(query.eq.getCalls().map((call) => call.args)).to.deep.equal([
        ['organization_id', ORG_ID], ['id', BRAND_ID],
      ]);
    });

    it('returns a null primary Site id for an unanchored brand', async () => {
      const query = createChainableQuery({
        data: { id: BRAND_ID, name: 'TestBrand', site_id: null },
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };

      expect(await getBrandIdentity(ORG_ID, BRAND_ID, postgrestClient)).to.deep.equal({
        id: BRAND_ID,
        name: 'TestBrand',
        baseSiteId: null,
        status: null,
        defaultMarketLocationId: null,
        defaultMarketLanguage: null,
      });
    });

    it('surfaces the soft-delete status so callers can reject deleted brands', async () => {
      const query = createChainableQuery({
        data: {
          id: BRAND_ID, name: 'TestBrand_deleted', site_id: 'site-1', status: 'deleted',
        },
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };

      expect(await getBrandIdentity(ORG_ID, BRAND_ID, postgrestClient)).to.deep.equal({
        id: BRAND_ID,
        name: 'TestBrand_deleted',
        baseSiteId: 'site-1',
        status: 'deleted',
        defaultMarketLocationId: null,
        defaultMarketLanguage: null,
      });
    });

    it('returns null when the brand does not exist in the org', async () => {
      const query = createChainableQuery({ data: null, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandIdentity(ORG_ID, BRAND_ID, postgrestClient);
      expect(result).to.be.null;
    });

    it('throws on database error', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };

      await expect(getBrandIdentity(ORG_ID, BRAND_ID, postgrestClient))
        .to.be.rejectedWith('Failed to get brand identity');
    });
  });

  describe('brandOwnsPrimarySite', () => {
    const siteId = 'cd829501-0000-4000-8000-000000000004';
    const brand = { id: BRAND_ID, baseSiteId: siteId, status: 'active' };

    [
      ['active primary owner', {}, siteId, true],
      ['uppercase site UUID', {}, siteId.toUpperCase(), true],
      ['mixed-case site UUID', {}, siteId.replace('cd', 'cD'), true],
      ['uppercase stored UUID', { baseSiteId: siteId.toUpperCase() }, siteId, true],
      ['another primary site', { baseSiteId: PRODUCT_SITE_ID }, siteId, false],
      ['unanchored brand', { baseSiteId: null }, siteId, false],
      ['missing primary site', { baseSiteId: undefined }, siteId, false],
      ['pending brand', { status: 'pending' }, siteId, false],
      ['deleted brand', { status: 'deleted' }, siteId, false],
      ['null status', { status: null }, siteId, false],
      ['missing status', { status: undefined }, siteId, false],
      ['citation-only link', { baseSiteId: null, brandSites: [{ siteId }] }, siteId, false],
      ['market-mirror link', { baseSiteId: PRODUCT_SITE_ID, brandSites: [{ siteId }] }, siteId, false],
      ['missing requested site', {}, undefined, false],
      ['null requested site', {}, null, false],
      ['empty requested site', {}, '', false],
      ['non-string requested site', {}, 42, false],
    ].forEach(([label, overrides, requestedSiteId, expected]) => {
      it(`recognizes ${label} directly from the authorized identity`, () => {
        expect(brandsStorage.brandOwnsPrimarySite({ ...brand, ...overrides }, requestedSiteId))
          .to.equal(expected);
      });
    });

    it('rejects an absent authorized identity', () => {
      expect(brandsStorage.brandOwnsPrimarySite(null, siteId)).to.equal(false);
      expect(brandsStorage.brandOwnsPrimarySite(undefined, siteId)).to.equal(false);
    });
  });

  describe('isPreservedSlackDraft', () => {
    [
      ['omitted status', undefined, {}, true],
      ['active status', 'active', {}, true],
      ['explicit pending', 'pending', {}, true],
      ['legacy null', null, {}, true],
      ['legacy empty status', '', {}, true],
      ['unsupported status', 'deleted', {}, false],
      ['mixed-case status', 'Active', {}, false],
      ['ordinary provenance', 'active', { created_by: 'human' }, false],
      ['missing provenance', 'active', { created_by: undefined }, false],
      ['active stored brand', 'active', { status: 'active' }, false],
      ['deleted stored brand', 'active', { status: 'deleted' }, false],
      ['missing stored status', 'active', { status: undefined }, false],
    ].forEach(([label, requestedStatus, overrides, expected]) => {
      it(`classifies ${label} from persisted provenance`, () => {
        expect(brandsStorage.isPreservedSlackDraft({
          status: 'pending', created_by: 'llmo-slack-onboarding', ...overrides,
        }, requestedStatus)).to.equal(expected);
      });
    });

    it('does not infer persisted Slack provenance for a fresh identity', () => {
      expect(brandsStorage.isPreservedSlackDraft(null, 'active')).to.equal(false);
      expect(brandsStorage.isPreservedSlackDraft(undefined, 'pending')).to.equal(false);
    });
  });

  describe('getBrandBaseSiteId', () => {
    // Can't-scope-the-query cases THROW (not return null) so a best-effort caller's
    // catch fails safe and skips primary-site-dependent cleanup, rather than
    // proceeding with a null primary that would disable the guard (LLMO-6405 review).
    it('throws when postgrestClient is missing', async () => {
      await expect(getBrandBaseSiteId(ORG_ID, BRAND_ID, null))
        .to.be.rejectedWith('organizationId, brandId, and a postgrest client are all required');
    });

    it('throws when brandId is empty', async () => {
      await expect(getBrandBaseSiteId(ORG_ID, '', { from: () => {} }))
        .to.be.rejectedWith('organizationId, brandId, and a postgrest client are all required');
    });

    it('throws when organizationId is missing (fail-safe: unresolved, not "no primary")', async () => {
      await expect(getBrandBaseSiteId('', BRAND_ID, { from: () => {} }))
        .to.be.rejectedWith('organizationId, brandId, and a postgrest client are all required');
    });

    it('returns the brand primary site_id', async () => {
      const query = createChainableQuery({ data: { site_id: 'primary-site-1' }, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await getBrandBaseSiteId(ORG_ID, BRAND_ID, postgrestClient)).to.equal('primary-site-1');
    });

    it('returns null when the brand has no primary site (or is not found)', async () => {
      const noRow = createChainableQuery({ data: null, error: null });
      expect(await getBrandBaseSiteId(ORG_ID, BRAND_ID, { from: sinon.stub().returns(noRow) }))
        .to.be.null;
      const nullSite = createChainableQuery({ data: { site_id: null }, error: null });
      expect(await getBrandBaseSiteId(ORG_ID, BRAND_ID, { from: sinon.stub().returns(nullSite) }))
        .to.be.null;
    });

    it('throws on database error', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };
      await expect(getBrandBaseSiteId(ORG_ID, BRAND_ID, postgrestClient))
        .to.be.rejectedWith('Failed to get brand primary site');
    });
  });

  describe('getBrandAliases', () => {
    it('returns [] when postgrestClient is missing', async () => {
      expect(await getBrandAliases(BRAND_ID, null)).to.deep.equal([]);
    });

    it('returns [] when brandId is empty', async () => {
      expect(await getBrandAliases('', { from: () => {} })).to.deep.equal([]);
    });

    it('returns de-duplicated { name, regions }, dropping blank aliases', async () => {
      const query = createChainableQuery({
        data: [
          { alias: 'Acme Inc', regions: ['us'] },
          { alias: 'ACME', regions: null }, // null regions → []
          { alias: 'acme inc', regions: ['de'] }, // case-insensitive dup → dropped
          { alias: '' }, // empty dropped (hasText)
          { alias: null }, // null dropped
        ],
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };
      const result = await getBrandAliases(BRAND_ID, postgrestClient);
      expect(postgrestClient.from).to.have.been.calledWith('brand_aliases');
      expect(postgrestClient.from).to.have.been.calledOnce;
      expect(result).to.deep.equal([
        { name: 'Acme Inc', regions: ['us'] },
        { name: 'ACME', regions: [] },
      ]);
    });

    it('returns [] when the brand has no aliases (null data)', async () => {
      const query = createChainableQuery({ data: null, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await getBrandAliases(BRAND_ID, postgrestClient)).to.deep.equal([]);
    });

    it('throws when the alias and binding snapshot read fails', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };
      await expect(getBrandAliases(BRAND_ID, postgrestClient))
        .to.be.rejectedWith('Failed to get brand aliases');
    });

    it('includes the alias read failure context', async () => {
      const client = { from: sinon.stub() };
      client.from.withArgs('brand_aliases').returns(createChainableQuery({
        data: null, error: { message: 'alias unavailable' },
      }));
      await expect(getBrandAliases(BRAND_ID, client))
        .to.be.rejectedWith('Failed to get brand aliases: alias unavailable');
    });
  });

  describe('getBrandUrlSources', () => {
    const EMPTY = { urls: [], socialAccounts: [], earnedContent: [] };

    it('returns empty collections when postgrestClient is missing', async () => {
      expect(await getBrandUrlSources(BRAND_ID, null)).to.deep.equal(EMPTY);
    });

    it('returns empty collections when brandId is empty', async () => {
      expect(await getBrandUrlSources('', { from: () => {} })).to.deep.equal(EMPTY);
    });

    it('maps the brand URL sources to the V2 shape', async () => {
      const query = createChainableQuery({
        data: {
          brand_urls: [{ url: 'https://acme.com' }, { url: 'https://blog.acme.com' }],
          brand_social_accounts: [{ url: 'https://x.com/acme', regions: ['us'] }],
          brand_earned_sources: [{ url: 'https://news.example/acme', regions: null }],
        },
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };
      const result = await getBrandUrlSources(BRAND_ID, postgrestClient);
      expect(postgrestClient.from).to.have.been.calledOnceWith('brands');
      expect(result).to.deep.equal({
        urls: [{ value: 'https://acme.com' }, { value: 'https://blog.acme.com' }],
        socialAccounts: [{ url: 'https://x.com/acme', regions: ['us'] }],
        earnedContent: [{ url: 'https://news.example/acme', regions: [] }],
      });
    });

    it('defaults a social account with no regions to an empty array', async () => {
      // brand_social_accounts row with falsy regions exercises the `s.regions || []`
      // fallback (distinct from the earnedContent fallback already covered above).
      const query = createChainableQuery({
        data: {
          brand_urls: [],
          brand_social_accounts: [{ url: 'https://x.com/acme', regions: null }],
          brand_earned_sources: [],
        },
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };
      const result = await getBrandUrlSources(BRAND_ID, postgrestClient);
      expect(result.socialAccounts).to.deep.equal([{ url: 'https://x.com/acme', regions: [] }]);
    });

    it('returns empty collections when the brand row is not found (null data)', async () => {
      const query = createChainableQuery({ data: null, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await getBrandUrlSources(BRAND_ID, postgrestClient)).to.deep.equal(EMPTY);
    });

    it('defaults missing child arrays to empty', async () => {
      const query = createChainableQuery({ data: {}, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await getBrandUrlSources(BRAND_ID, postgrestClient)).to.deep.equal(EMPTY);
    });

    it('throws on database error', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };
      await expect(getBrandUrlSources(BRAND_ID, postgrestClient))
        .to.be.rejectedWith('Failed to get brand URL sources');
    });

    it('excludes unreviewed and rejected urls and social accounts (LLMO-7617)', async () => {
      // This list is propagated onto newly created markets. A 'pending' row is an
      // AI/web-search discovery the customer has not accepted, and an 'ignored' row is
      // one they explicitly REJECTED -- re-adding either would hand the customer back
      // data they never chose, or already refused.
      const query = createChainableQuery({
        data: {
          brand_urls: [
            { url: 'https://acme.com', status: 'active' },
            { url: 'https://no-status.acme.com' },
            { url: 'https://pending.acme.com', status: 'pending' },
            { url: 'https://rejected.acme.com', status: 'ignored' },
            { url: 'https://removed.acme.com', status: 'deleted' },
          ],
          brand_social_accounts: [
            { url: 'https://x.com/acme', regions: ['us'], status: 'active' },
            { url: 'https://x.com/pending', regions: ['us'], status: 'pending' },
            { url: 'https://x.com/rejected', regions: ['us'], status: 'ignored' },
            { url: 'https://x.com/removed', regions: ['us'], status: 'deleted' },
          ],
          brand_earned_sources: [],
        },
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };
      const result = await getBrandUrlSources(BRAND_ID, postgrestClient);

      expect(result.urls).to.deep.equal([
        { value: 'https://acme.com' },
        { value: 'https://no-status.acme.com' },
      ]);
      expect(result.socialAccounts).to.deep.equal([
        { url: 'https://x.com/acme', regions: ['us'] },
      ]);
    });
  });

  describe('getIgnoredBrandCompetitors', () => {
    it('returns [] when postgrestClient or brandId is missing', async () => {
      expect(await getIgnoredBrandCompetitors(BRAND_ID, null)).to.deep.equal([]);
      expect(await getIgnoredBrandCompetitors('', { from: () => {} })).to.deep.equal([]);
    });

    it('returns only ignored rows that have a url', async () => {
      const query = createChainableQuery({
        data: [
          {
            name: 'Active', url: 'https://active.com', aliases: [], regions: [], status: 'active',
          },
          {
            name: 'NoStatus', url: 'https://nostatus.com', aliases: [], regions: [],
          },
          {
            name: 'Pending', url: 'https://pending.com', aliases: [], regions: [], status: 'pending',
          },
          {
            name: 'Rejected',
            url: 'https://rejected.com',
            aliases: ['Rej'],
            regions: ['us'],
            status: 'ignored',
          },
          {
            name: 'Bare', url: 'https://bare.com', aliases: null, regions: null, status: 'ignored',
          },
          {
            name: 'NoUrl', url: '', aliases: [], regions: [], status: 'ignored',
          },
        ],
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await getIgnoredBrandCompetitors(BRAND_ID, postgrestClient)).to.deep.equal([
        {
          name: 'Rejected', url: 'https://rejected.com', aliases: ['Rej'], regions: ['us'],
        },
        {
          name: 'Bare', url: 'https://bare.com', aliases: [], regions: [],
        },
      ]);
      expect(postgrestClient.from).to.have.been.calledOnceWith('competitors');
    });

    it('returns [] when null data and throws when the read fails', async () => {
      const empty = {
        from: sinon.stub().returns(createChainableQuery({ data: null, error: null })),
      };
      expect(await getIgnoredBrandCompetitors(BRAND_ID, empty)).to.deep.equal([]);
      const failing = {
        from: sinon.stub().returns(createChainableQuery({ data: null, error: { message: 'DB error' } })),
      };
      await expect(getIgnoredBrandCompetitors(BRAND_ID, failing))
        .to.be.rejectedWith('Failed to get brand competitors: DB error');
    });
  });

  describe('getBrandCompetitors', () => {
    it('returns [] when postgrestClient is missing', async () => {
      expect(await getBrandCompetitors(BRAND_ID, null)).to.deep.equal([]);
    });

    it('returns [] when brandId is empty', async () => {
      expect(await getBrandCompetitors('', { from: () => {} })).to.deep.equal([]);
    });

    it('returns name + url + aliases + regions, skipping url-less competitors', async () => {
      const query = createChainableQuery({
        data: [
          {
            name: 'A', url: 'https://a.com', aliases: ['Ay'], regions: ['us'],
          },
          {
            name: 'B', url: 'https://b.com', aliases: null, regions: null,
          },
          { url: '', regions: [] }, // skipped (no url)
          { name: 'no-url', regions: [] }, // skipped (no url)
        ],
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };
      const result = await getBrandCompetitors(BRAND_ID, postgrestClient);
      expect(postgrestClient.from).to.have.been.calledWith('competitors');
      expect(postgrestClient.from).to.have.been.calledOnce;
      expect(result).to.deep.equal([
        {
          name: 'A', url: 'https://a.com', aliases: ['Ay'], regions: ['us'],
        },
        {
          name: 'B', url: 'https://b.com', aliases: [], regions: [],
        },
      ]);
    });

    it('returns [] when null data', async () => {
      const query = createChainableQuery({ data: null, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await getBrandCompetitors(BRAND_ID, postgrestClient)).to.deep.equal([]);
    });

    it('throws when the competitor and binding snapshot read fails', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };
      await expect(getBrandCompetitors(BRAND_ID, postgrestClient))
        .to.be.rejectedWith('Failed to get brand competitors');
    });

    it('includes the competitor read failure context', async () => {
      const client = { from: sinon.stub() };
      client.from.withArgs('competitors').returns(createChainableQuery({
        data: null, error: { message: 'competitor unavailable' },
      }));
      await expect(getBrandCompetitors(BRAND_ID, client))
        .to.be.rejectedWith('Failed to get brand competitors: competitor unavailable');
    });

    it('excludes unreviewed and rejected competitors (LLMO-7617)', async () => {
      // These competitors are pushed upstream to Semrush as benchmarks the customer
      // chose. A 'pending' row is an unreviewed discovery and an 'ignored' row was
      // rejected outright, so neither may be propagated.
      const query = createChainableQuery({
        data: [
          {
            name: 'Active',
            url: 'https://active.com',
            aliases: [],
            regions: [],
            status: 'active',
          },
          {
            name: 'NoStatus', url: 'https://nostatus.com', aliases: [], regions: [],
          },
          {
            name: 'Pending',
            url: 'https://pending.com',
            aliases: [],
            regions: [],
            status: 'pending',
          },
          {
            name: 'Rejected',
            url: 'https://rejected.com',
            aliases: [],
            regions: [],
            status: 'ignored',
          },
          {
            name: 'Removed',
            url: 'https://removed.com',
            aliases: [],
            regions: [],
            status: 'deleted',
          },
        ],
        error: null,
      });
      const postgrestClient = { from: sinon.stub().returns(query) };
      const result = await getBrandCompetitors(BRAND_ID, postgrestClient);

      expect(result.map((c) => c.name)).to.deep.equal(['Active', 'NoStatus']);
    });
  });

  describe('listBrandIdsForSite', () => {
    const SITE_ID = '44444444-4444-4444-8444-444444444444';

    it('returns empty set when postgrestClient / org / site are missing', async () => {
      expect(await listBrandIdsForSite(ORG_ID, SITE_ID, null)).to.deep.equal(new Set());
      expect(await listBrandIdsForSite(ORG_ID, SITE_ID, {})).to.deep.equal(new Set());
      expect(await listBrandIdsForSite('', SITE_ID, { from: () => {} })).to.deep.equal(new Set());
      expect(await listBrandIdsForSite(ORG_ID, '', { from: () => {} })).to.deep.equal(new Set());
    });

    it('unions the primary brand (brands.site_id) and linked brands (brand_sites)', async () => {
      const from = sinon.stub();
      from.withArgs('brands').returns(createChainableQuery({ data: [{ id: 'brand-A' }], error: null }));
      from.withArgs('brand_sites').returns(createChainableQuery({
        data: [{ brand_id: 'brand-A' }, { brand_id: 'brand-B' }], error: null,
      }));
      const result = await listBrandIdsForSite(ORG_ID, SITE_ID, { from });
      expect(result).to.deep.equal(new Set(['brand-A', 'brand-B']));
    });

    it('throws when the brands query errors', async () => {
      const from = sinon.stub();
      from.withArgs('brands').returns(createChainableQuery({ data: null, error: { message: 'boom' } }));
      from.withArgs('brand_sites').returns(createChainableQuery({ data: [], error: null }));
      await expect(listBrandIdsForSite(ORG_ID, SITE_ID, { from }))
        .to.be.rejectedWith(/Failed to resolve brands for site: boom/);
    });

    it('throws when the brand_sites query errors', async () => {
      const from = sinon.stub();
      from.withArgs('brands').returns(createChainableQuery({ data: [], error: null }));
      from.withArgs('brand_sites').returns(createChainableQuery({ data: null, error: { message: 'nope' } }));
      await expect(listBrandIdsForSite(ORG_ID, SITE_ID, { from }))
        .to.be.rejectedWith(/Failed to resolve brand-site links for site: nope/);
    });
  });

  describe('listSiteIdsForBrands', () => {
    const BRAND_IDS = new Set(['brand-A', 'brand-B']);

    it('returns empty set when postgrestClient / org / brandIds are missing or empty', async () => {
      expect(await listSiteIdsForBrands(ORG_ID, BRAND_IDS, null)).to.deep.equal(new Set());
      expect(await listSiteIdsForBrands(ORG_ID, BRAND_IDS, {})).to.deep.equal(new Set());
      expect(await listSiteIdsForBrands('', BRAND_IDS, { from: () => {} })).to.deep.equal(new Set());
      const noop = { from: () => {} };
      expect(await listSiteIdsForBrands(ORG_ID, new Set(), noop)).to.deep.equal(new Set());
      expect(await listSiteIdsForBrands(ORG_ID, null, noop)).to.deep.equal(new Set());
    });

    it('unions primary sites (brands.site_id) and linked sites (brand_sites.site_id)', async () => {
      const from = sinon.stub();
      from.withArgs('brands').returns(createChainableQuery({ data: [{ site_id: 'site-1' }], error: null }));
      from.withArgs('brand_sites').returns(createChainableQuery({
        data: [{ site_id: 'site-1' }, { site_id: 'site-2' }], error: null,
      }));
      const result = await listSiteIdsForBrands(ORG_ID, BRAND_IDS, { from });
      expect(result).to.deep.equal(new Set(['site-1', 'site-2']));
    });

    it('accepts an array of brand ids', async () => {
      const from = sinon.stub();
      from.withArgs('brands').returns(createChainableQuery({ data: [{ site_id: 'site-1' }], error: null }));
      from.withArgs('brand_sites').returns(createChainableQuery({ data: [], error: null }));
      const result = await listSiteIdsForBrands(ORG_ID, ['brand-A'], { from });
      expect(result).to.deep.equal(new Set(['site-1']));
    });

    it('throws when the brands query errors', async () => {
      const from = sinon.stub();
      from.withArgs('brands').returns(createChainableQuery({ data: null, error: { message: 'boom' } }));
      from.withArgs('brand_sites').returns(createChainableQuery({ data: [], error: null }));
      await expect(listSiteIdsForBrands(ORG_ID, BRAND_IDS, { from }))
        .to.be.rejectedWith(/Failed to resolve sites for brands: boom/);
    });

    it('throws when the brand_sites query errors', async () => {
      const from = sinon.stub();
      from.withArgs('brands').returns(createChainableQuery({ data: [], error: null }));
      from.withArgs('brand_sites').returns(createChainableQuery({ data: null, error: { message: 'nope' } }));
      await expect(listSiteIdsForBrands(ORG_ID, BRAND_IDS, { from }))
        .to.be.rejectedWith(/Failed to resolve brand-site links for brands: nope/);
    });
  });

  describe('getBrandsBySite', () => {
    const SITE_ID = PRODUCT_SITE_ID;
    const SECOND_ID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';

    function pagedClient(pages) {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        order: sinon.stub().returnsThis(),
        range: sinon.stub().returnsThis(),
        then: (resolve) => resolve(pages.shift()),
      };
      return { from: sinon.stub().returns(query), query };
    }

    it('returns a genuine empty complete result', async () => {
      const client = pagedClient([{ data: [], count: 0, error: null }]);
      expect(await getBrandsBySite(ORG_ID, SITE_ID, client)).to.deep.equal([]);
      expect(client.from).to.have.been.calledOnceWith('brands');
      expect(client.query.eq.args).to.deep.equal([
        ['organization_id', ORG_ID], ['status', 'active'], ['site_id', SITE_ID],
      ]);
      expect(client.query.select.firstCall.args[1]).to.deep.equal({ count: 'exact' });
    });

    it('keeps database detail in the cause rather than the public message', async () => {
      const detail = { message: 'relation private_relation_marker does not exist' };
      const client = pagedClient([{ error: detail }]);
      const failure = await expect(getBrandsBySite(ORG_ID, SITE_ID, client)).to.be.rejected;
      expect(failure.message).to.equal('Failed to resolve brand for site');
      expect(failure.cause).to.deep.equal({ reason: 'database-error', error: detail });
    });

    it('sanitizes rejected query errors as well as PostgREST error results', async () => {
      const detail = new Error('private_relation_marker');
      const failure = await expect(getBrandsBySite(ORG_ID, SITE_ID, {
        from: () => { throw detail; },
      })).to.be.rejected;
      expect(failure.message).to.equal('Failed to resolve brand for site');
      expect(failure.cause).to.deep.equal({ reason: 'query-error', error: detail });
    });

    [
      ['missing-count', { data: [] }],
      ['invalid-count', { data: [], count: -1 }],
      ['invalid-data', { data: null, count: 0 }],
      ['empty-page', { data: [], count: 1 }],
      ['excess-rows', { data: [makeBrandRow()], count: 0 }],
      ['invalid-id', { data: [{ id: null }], count: 1 }],
    ].forEach(([reason, result]) => {
      it(`preserves the ${reason} diagnostic without changing the public message`, async () => {
        const client = pagedClient([result]);
        const failure = await expect(getBrandsBySite(ORG_ID, SITE_ID, client)).to.be.rejected;
        expect(failure.message).to.equal('Incomplete primary-brand discovery');
        expect(failure.cause.reason).to.equal(reason);
      });
    });

    it('fetches all owners when the server returns smaller pages than requested', async () => {
      const client = pagedClient([
        { data: [makeBrandRow({ site_id: SITE_ID })], count: 2, error: null },
        { data: [makeBrandRow({ id: SECOND_ID, name: 'Sibling', site_id: SITE_ID })], count: 2, error: null },
      ]);
      const brands = await getBrandsBySite(ORG_ID, SITE_ID, client);
      expect(brands.map((brand) => brand.id)).to.deep.equal([BRAND_ID, SECOND_ID]);
      expect(brands.every((brand) => brand.baseSiteId === SITE_ID)).to.equal(true);
      expect(client.query.range.args).to.deep.equal([[0, 999], [1, 1000]]);
      expect(client.query.order).to.have.been.calledWith('id', { ascending: true });
    });

    for (const [label, response] of [
      ['missing count', { data: [] }],
      ['null rows', { data: null, count: 0 }],
      ['negative count', { data: [], count: -1 }],
      ['noninteger count', { data: [], count: 0.5 }],
      ['truncated empty page', { data: [], count: 1 }],
      ['too many rows', { data: [makeBrandRow()], count: 0 }],
      ['missing brand ID', { data: [{ id: null }], count: 1 }],
    ]) {
      it(`rejects ${label} rather than returning successful discovery`, async () => {
        await expect(getBrandsBySite(ORG_ID, SITE_ID, pagedClient([response])))
          .to.be.rejectedWith('Incomplete primary-brand discovery');
      });
    }

    it('rejects a changing total across pages', async () => {
      const client = pagedClient([
        { data: [makeBrandRow()], count: 2 },
        { data: [makeBrandRow({ id: SECOND_ID })], count: 3 },
      ]);
      const failure = await expect(getBrandsBySite(ORG_ID, SITE_ID, client)).to.be.rejected;
      expect(failure.message).to.equal('Incomplete primary-brand discovery');
      expect(failure.cause.reason).to.equal('count-drift');
    });

    it('rejects duplicate owners across pages', async () => {
      const client = pagedClient([
        { data: [makeBrandRow()], count: 2 },
        { data: [makeBrandRow()], count: 2 },
      ]);
      const failure = await expect(getBrandsBySite(ORG_ID, SITE_ID, client)).to.be.rejected;
      expect(failure.message).to.equal('Incomplete primary-brand discovery');
      expect(failure.cause.reason).to.equal('duplicate-id');
    });

    it('propagates a later-page database failure instead of returning a partial list', async () => {
      const client = pagedClient([
        { data: [makeBrandRow()], count: 2 },
        { error: { message: 'page failed' } },
      ]);
      await expect(getBrandsBySite(ORG_ID, SITE_ID, client))
        .to.be.rejectedWith('Failed to resolve brand for site');
    });

    it('detects ambiguity even when each server page contains only one owner', async () => {
      const client = pagedClient([
        { data: [makeBrandRow({ name: 'Z-last' })], count: 2 },
        { data: [makeBrandRow({ id: SECOND_ID, name: 'A-first' })], count: 2 },
      ]);
      await expect(getBrandBySite(ORG_ID, SITE_ID, client))
        .to.be.rejected.and.eventually.include({ status: 409, code: 'brand_site_ambiguous' });
    });
  });

  describe('getBrandBySite', () => {
    const SITE_ID = '33333333-3333-4333-8333-333333333333';

    it('rejects when postgrestClient is missing', async () => {
      await expect(getBrandBySite(ORG_ID, SITE_ID, null)).to.be.rejectedWith('Brand storage unavailable');
    });

    it('rejects when postgrestClient has no from method', async () => {
      await expect(getBrandBySite(ORG_ID, SITE_ID, {})).to.be.rejectedWith('Brand storage unavailable');
    });

    it('rejects when organizationId is missing', async () => {
      await expect(getBrandBySite('', SITE_ID, { from: () => {} })).to.be.rejectedWith('Organization and site IDs');
    });

    it('rejects when siteId is missing', async () => {
      await expect(getBrandBySite(ORG_ID, '', { from: () => {} })).to.be.rejectedWith('Organization and site IDs');
    });

    it('returns brand from primary site_id match', async () => {
      const dbRow = makeBrandRow({
        site_id: SITE_ID,
        brand_sites: [{ site_id: SITE_ID, paths: [], sites: { base_url: 'https://site.com' } }],
      });
      const query = createChainableQuery({ data: [dbRow], error: null, count: 1 });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await getBrandBySite(ORG_ID, SITE_ID, postgrestClient);
      expect(result).to.include({ id: BRAND_ID, name: 'TestBrand', status: 'active' });
    });

    it('returns null when no brand has site_id matching the site', async () => {
      // brand_sites is intentionally NOT used as a fallback (it stores
      // citation entries too), so a brand with site_id=NULL never matches.
      const query = createChainableQuery({ data: [], error: null, count: 0 });
      const postgrestClient = { from: sinon.stub().returns(query) };

      expect(await getBrandBySite(ORG_ID, SITE_ID, postgrestClient)).to.be.null;
    });

    it('rejects ambiguity instead of selecting the first owner', async () => {
      const r1 = makeBrandRow({ id: 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa', name: 'A-Brand' });
      const r2 = makeBrandRow({ id: 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb', name: 'B-Brand' });
      const query = createChainableQuery({ data: [r1, r2], error: null, count: 2 });
      const postgrestClient = { from: sinon.stub().returns(query) };
      const log = { warn: sinon.stub() };

      await expect(getBrandBySite(ORG_ID, SITE_ID, postgrestClient, log))
        .to.be.rejected.and.eventually.include({ status: 409, code: 'brand_site_ambiguous' });
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[0]).to.include('brand_site_ambiguous');
      expect(log.warn.firstCall.args[0]).to.not.include(r1.id);
    });

    it('logs nothing when log has no warn method (single match)', async () => {
      const dbRow = makeBrandRow({ site_id: SITE_ID });
      const query = createChainableQuery({ data: [dbRow], error: null, count: 1 });
      const postgrestClient = { from: sinon.stub().returns(query) };

      // No log argument at all — must not throw.
      const result = await getBrandBySite(ORG_ID, SITE_ID, postgrestClient);
      expect(result.id).to.equal(BRAND_ID);
    });

    it('throws on database error', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };

      await expect(getBrandBySite(ORG_ID, SITE_ID, postgrestClient))
        .to.be.rejectedWith('Failed to resolve brand for site');
    });
  });

  describe('isSemrushMarketMirrorSite', () => {
    const SITE_ID = '33333333-3333-4333-8333-333333333333';

    it('returns false on missing client / org / site', async () => {
      expect(await isSemrushMarketMirrorSite(ORG_ID, SITE_ID, null)).to.equal(false);
      expect(await isSemrushMarketMirrorSite(ORG_ID, SITE_ID, {})).to.equal(false);
      expect(await isSemrushMarketMirrorSite('', SITE_ID, { from: () => {} })).to.equal(false);
      expect(await isSemrushMarketMirrorSite(ORG_ID, '', { from: () => {} })).to.equal(false);
    });

    it('returns true when a serenity-typed brand_sites row exists for the site', async () => {
      const query = createChainableQuery({ data: [{ site_id: SITE_ID }], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await isSemrushMarketMirrorSite(ORG_ID, SITE_ID, postgrestClient)).to.equal(true);
      expect(postgrestClient.from).to.have.been.calledOnceWith('brand_sites');
    });

    it('returns false when no serenity brand_sites row matches', async () => {
      const query = createChainableQuery({ data: [], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };
      expect(await isSemrushMarketMirrorSite(ORG_ID, SITE_ID, postgrestClient)).to.equal(false);
    });

    it('throws on database error (so the caller can fail closed)', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };
      await expect(isSemrushMarketMirrorSite(ORG_ID, SITE_ID, postgrestClient))
        .to.be.rejectedWith('Failed to resolve market-mirror link for site');
    });
  });

  describe('listBrands (status filtering)', () => {
    it('filters by status when status option is provided', async () => {
      const dbRow = makeBrandRow({ status: 'pending' });

      const query = createChainableQuery({ data: [dbRow], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listBrands(ORG_ID, postgrestClient, { status: 'pending' });
      expect(result).to.have.length(1);
      expect(result[0].status).to.equal('pending');
    });

    it('uses neq deleted filter when no status option provided', async () => {
      const query = createChainableQuery({ data: [], error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      await listBrands(ORG_ID, postgrestClient);
      expect(postgrestClient.from).to.have.been.calledWith('brands');
    });
  });

  describe('listRegions', () => {
    it('returns empty array when postgrestClient is missing', async () => {
      expect(await listRegions(null)).to.deep.equal([]);
    });

    it('returns regions from database', async () => {
      const regions = [{ code: 'US', name: 'United States' }];
      const query = createChainableQuery({ data: regions, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listRegions(postgrestClient);
      expect(result).to.deep.equal(regions);
      expect(postgrestClient.from).to.have.been.calledWith('regions');
    });

    it('returns empty array when data is null', async () => {
      const query = createChainableQuery({ data: null, error: null });
      const postgrestClient = { from: sinon.stub().returns(query) };

      const result = await listRegions(postgrestClient);
      expect(result).to.deep.equal([]);
    });

    it('throws on database error', async () => {
      const query = createChainableQuery({ data: null, error: { message: 'DB error' } });
      const postgrestClient = { from: sinon.stub().returns(query) };

      await expect(listRegions(postgrestClient)).to.be.rejectedWith('Failed to list regions');
    });
  });

  /**
   * Creates a per-table mock postgrestClient. The `tableMap` argument is an
   * object keyed by table name; each value is a result object
   * `{ data, error }` that is returned when that table is resolved.
   * A `callCount` map tracks how many times each table has been queried so
   * you can supply multiple sequential responses via an array.
   */
  function createTableMockClient(tableMap) {
    const callCounts = {};

    const makeQuery = (table) => {
      const responses = tableMap[table];
      if (!responses) {
        return createChainableQuery({ data: null, error: null });
      }
      const arr = Array.isArray(responses) ? responses : [responses];
      callCounts[table] = (callCounts[table] || 0);
      const idx = Math.min(callCounts[table], arr.length - 1);
      callCounts[table] += 1;
      return createChainableQuery(arr[idx]);
    };

    return {
      rpc: sinon.stub().callsFake((name) => {
        expect(name).to.equal('wrpc_write_brand_primary_binding');
        return makeQuery('brands');
      }),
      from: sinon.stub().callsFake((table) => new Proxy({}, {
        get: (target, prop) => (...args) => {
          if (table === 'brands' && prop === 'select' && args[0] === 'id, semrush_sub_workspace_id') {
            return createChainableQuery(tableMap.primaryOwners
              || { data: [], count: 0, error: null });
          }
          return makeQuery(table)[prop](...args);
        },
      })),
    };
  }

  // Like createTableMockClient, but records rows passed to write methods so
  // tests can assert exactly what was written. Also records neq() filter calls
  // so tests can verify which filters were applied to queries.
  function createCapturingClient(tableMap) {
    const calls = {
      rpc: [],
      upsert: [],
      insert: [],
      update: [],
      delete: [],
      select: [],
      or: [],
      neq: [],
      eq: [],
      is: [],
      not: [],
      in: [],
    };
    const callCounts = {};
    const makeQuery = (table) => {
      const responses = tableMap[table] || [{ data: null, error: null }];
      const arr = Array.isArray(responses) ? responses : [responses];
      callCounts[table] = callCounts[table] || 0;
      const idx = Math.min(callCounts[table], arr.length - 1);
      callCounts[table] += 1;
      const resolveWith = arr[idx];
      const handler = {
        get(target, prop) {
          if (prop === 'then') {
            return (resolve) => resolve(resolveWith);
          }
          if (prop === 'select') {
            return (columns) => {
              calls.select.push({ table, columns });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'upsert') {
            return (row, opts) => {
              calls.upsert.push({ table, row, opts });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'insert') {
            return (row) => {
              calls.insert.push({ table, row });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'not') {
            return (column, operator, value) => {
              calls.not.push({
                table, column, operator, value,
              });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'update') {
            return (row) => {
              calls.update.push({ table, row });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'delete') {
            return () => {
              calls.delete.push({ table });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'or') {
            return (filter) => {
              calls.or.push({ table, filter });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'neq') {
            return (col, val) => {
              calls.neq.push({ table, col, val });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'eq') {
            return (col, val) => {
              calls.eq.push({ table, col, val });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'is') {
            return (col, val) => {
              calls.is.push({ table, col, val });
              return new Proxy({}, handler);
            };
          }
          if (prop === 'in') {
            return (col, val) => {
              calls.in.push({ table, col, val });
              return new Proxy({}, handler);
            };
          }
          return sinon.stub().returns(new Proxy({}, handler));
        },
      };
      return new Proxy({}, handler);
    };
    return {
      rpc: sinon.stub().callsFake((name, args) => {
        calls.rpc.push({ name, args });
        if (name === 'wrpc_admit_brand_primary_binding') {
          return Promise.resolve(tableMap.admission || {
            data: {
              admitted: true,
              expected_updated_at: args.p_expected_updated_at,
              qualification_revision: 'qualified-fixture-revision',
            },
            error: null,
          });
        }
        expect(name).to.equal('wrpc_write_brand_primary_binding');
        if (tableMap.bindingWrite) {
          return createChainableQuery(tableMap.bindingWrite);
        }
        return makeQuery('brands');
      }),
      from: sinon.stub().callsFake((table) => new Proxy({}, {
        get: (target, prop) => (...args) => {
          if (table === 'brands' && prop === 'select' && args[0] === 'id, semrush_sub_workspace_id') {
            const query = new Proxy(createChainableQuery(tableMap.primaryOwners
              || { data: [], count: 0, error: null }), {
              get(ownerQuery, key) {
                if (key === 'eq') {
                  return (col, val) => {
                    calls.eq.push({ table, col, val });
                    return query;
                  };
                }
                return ownerQuery[key];
              },
            });
            return query;
          }
          return makeQuery(table)[prop](...args);
        },
      })),
      capturedCalls: calls,
    };
  }

  describe('shared primary-site eligibility (LLMO-8295)', () => {
    const SITE_ID = 'site-shared';
    const SIBLING_ID = 'sibling-brand';
    let log;

    beforeEach(() => {
      log = { warn: sinon.stub(), error: sinon.stub() };
    });

    afterEach(() => {
      nock.cleanAll();
    });

    function policyClient(overrides = {}) {
      const {
        feature_flags: serenityFlags = { data: [{ flag_value: true }], error: null },
        rolloutFlags = { data: [{ flag_value: true }], error: null },
        ...tables
      } = overrides;
      return createCapturingClient({
        primaryOwners: {
          data: [{ id: SIBLING_ID, semrush_sub_workspace_id: 'sibling-workspace' }],
          count: 1,
          error: null,
        },
        organizations: { data: { semrush_workspace_id: 'org-workspace' }, error: null },
        feature_flags: [rolloutFlags, serenityFlags],
        ...tables,
      });
    }

    function check(postgrestClient, overrides = {}) {
      return assertSharedPrimarySiteEligible({
        organizationId: ORG_ID,
        siteId: SITE_ID,
        brandId: BRAND_ID,
        semrushSubWorkspaceId: 'candidate-workspace',
        postgrestClient,
        log,
        ...overrides,
      });
    }

    it('preserves an unowned or single-owner legacy binding without reading flags', async () => {
      for (const owners of [[], [{ id: BRAND_ID }]]) {
        const client = policyClient({
          primaryOwners: { data: owners, count: owners.length, error: null },
        });
        // eslint-disable-next-line no-await-in-loop
        await check(client, { semrushSubWorkspaceId: null });
        expect(client.from).to.have.been.calledOnceWith('brands');
      }
    });

    it('allows eligible siblings independently of returned order', async () => {
      const owners = [
        { id: SIBLING_ID, semrush_sub_workspace_id: 'sibling-workspace' },
        { id: 'another-brand', semrush_sub_workspace_id: 'another-workspace' },
        { id: BRAND_ID, semrush_sub_workspace_id: 'candidate-workspace' },
      ];
      for (const data of [owners, [...owners].reverse()]) {
        // eslint-disable-next-line no-await-in-loop
        await check(policyClient({ primaryOwners: { data, count: data.length, error: null } }));
      }
    });

    [
      ['an unprovisioned candidate', {}, { semrushSubWorkspaceId: null }],
      ['a duplicate workspace', {}, { semrushSubWorkspaceId: 'sibling-workspace' }],
      ['an unprovisioned sibling', {
        primaryOwners: { data: [{ id: SIBLING_ID }], count: 1, error: null },
      }, {}],
      ['a workspace-less organization', { organizations: { data: {}, error: null } }, {}],
      ['a missing organization', { organizations: { data: null, error: null } }, {}],
      ['classic-only owners', { feature_flags: { data: [], error: null } }, {}],
      ['a sibling false override', {
        feature_flags: {
          data: [{ flag_value: true }, { brand_id: SIBLING_ID, flag_value: false }],
          error: null,
        },
      }, {}],
      ['a candidate false override', {
        feature_flags: {
          data: [{ flag_value: true }, { brand_id: BRAND_ID, flag_value: false }],
          error: null,
        },
      }, {}],
    ].forEach(([label, overrides, candidate]) => {
      it(`rejects ${label} with a typed conflict`, async () => {
        const err = await check(policyClient(overrides), candidate).catch((e) => e);
        expect(err.status).to.equal(409);
        expect(err.code).to.equal('shared_site_not_eligible');
        expect(log.warn).to.have.been.calledOnce;
      });
    });

    it('honors true brand overrides when the organization Serenity flag is off', async () => {
      await check(policyClient({
        feature_flags: {
          data: [
            { flag_value: false },
            { brand_id: BRAND_ID, flag_value: true },
            { brand_id: SIBLING_ID, flag_value: true },
          ],
          error: null,
        },
      }));
      expect(log.warn).to.not.have.been.called;
      expect(log.error).to.not.have.been.called;
    });

    it('uses the org flag for a fresh brand without a UUID', async () => {
      await check(policyClient(), { brandId: undefined });
      expect(log.warn).to.not.have.been.called;
      expect(log.error).to.not.have.been.called;
    });

    [
      [],
      [{ flag_value: false }],
      [{ brand_id: BRAND_ID, flag_value: true }],
    ].forEach((rows) => {
      it('keeps sharing off unless the organization rollout flag is explicitly true', async () => {
        const client = policyClient({ rolloutFlags: { data: rows, error: null } });
        const err = await check(client).catch((e) => e);
        expect(err.status).to.equal(409);
        expect(err.code).to.equal('shared_sites_not_enabled');
        expect(client.from).to.not.have.been.calledWith('organizations');
      });
    });

    for (const [label, overrides] of [
      ['owner read error', { primaryOwners: { data: null, error: { message: 'offline' } } }],
      ['truncated owners', { primaryOwners: { data: [], count: 2, error: null } }],
      ['missing count', { primaryOwners: { data: [], error: null } }],
      ['org read error', { organizations: { data: null, error: { message: 'offline' } } }],
      ['flag read error', { feature_flags: { data: null, error: { message: 'offline' } } }],
      ['rollout read error', { rolloutFlags: { data: null, error: { message: 'offline' } } }],
    ]) {
      it(`fails closed on ${label}`, async () => {
        await expect(check(policyClient(overrides))).to.be.rejectedWith('Failed to');
      });
    }

    [
      ['owner', { primaryOwners: { data: null, error: { message: 'private-db-detail' } } }],
      ['organization', { organizations: { data: null, error: { message: 'private-db-detail' } } }],
      ['Serenity flag', { feature_flags: { data: null, error: { message: 'private-db-detail' } } }],
      ['rollout flag', { rolloutFlags: { data: null, error: { message: 'private-db-detail' } } }],
    ].forEach(([label, overrides]) => {
      it(`sanitizes ${label} read failures while logging diagnostic context`, async () => {
        const err = await check(policyClient(overrides)).catch((error) => error);
        expect(err.message).to.match(/^Failed to/);
        expect(err.message).to.not.include('private-db-detail');
        expect(log.error).to.have.been.calledOnce;
        expect(log.error.firstCall.args[1]).to.include({ organizationId: ORG_ID, siteId: SITE_ID });
        if (label.endsWith('flag')) {
          expect(log.error.firstCall.args[1]).to.include({
            error: 'Failed to read feature flag', detail: 'private-db-detail',
          });
        } else {
          expect(log.error.firstCall.args[1].error).to.include('private-db-detail');
        }
      });
    });

    [
      ['Serenity', 'feature_flags'],
      ['rollout', 'rolloutFlags'],
    ].forEach(([label, table]) => {
      it(`bounds private ${label} flag diagnostics without changing the public failure`, async () => {
        const providerMessage = `private-db-detail-${'x'.repeat(1024)}`;
        const err = await check(policyClient({
          [table]: { data: null, error: { message: providerMessage } },
        })).catch((error) => error);
        expect(err.message).to.match(/^Failed to read shared primary-site/);
        expect(err.message).to.not.include('private-db-detail');
        expect(log.error).to.have.been.calledOnce;
        expect(log.error.firstCall.args[1]).to.include({
          organizationId: ORG_ID,
          siteId: SITE_ID,
          error: 'Failed to read feature flag',
          detail: providerMessage.slice(0, 512),
        });
      });
    });

    it('requires a structured logger instead of falling back to console', async () => {
      const client = policyClient();
      await expect(check(client, { log: undefined })).to.be.rejectedWith('requires a structured logger');
      expect(client.from).to.not.have.been.called;
    });

    it('propagates transactional admission denial without a direct writer fallback', async () => {
      const client = policyClient({
        brands: { data: makeBrandRow({ site_id: SITE_ID }), error: null },
        sites: { data: { id: SITE_ID }, error: null },
        admission: { data: null, error: { code: 'PT409', message: 'shared_site_not_eligible' } },
      });
      const err = await assertPrimarySiteAvailable({
        organizationId: ORG_ID, siteId: SITE_ID, brandId: BRAND_ID, postgrestClient: client, log,
      }).catch((error) => error);
      expect(err).to.include({ status: 409, code: 'shared_site_not_eligible' });
      expect(client.from).to.not.have.been.calledWith('feature_flags');
      expect(client.capturedCalls.update).to.be.empty;
    });

    it('returns the qualified RPC snapshot for an eligible shared candidate', async () => {
      const current = makeBrandRow({
        site_id: SITE_ID, semrush_sub_workspace_id: 'candidate-workspace',
      });
      const client = policyClient({
        brands: { data: current, error: null },
        sites: { data: { id: SITE_ID }, error: null },
      });
      const result = await assertPrimarySiteAvailable({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        siteId: SITE_ID,
        brandStatus: 'active',
        provisioning: true,
        environment: 'stage',
        withAdmission: true,
        postgrestClient: client,
        log,
      });
      expect(result).to.deep.equal({
        existing: current,
        candidateId: BRAND_ID,
        siteId: SITE_ID,
        admission: {
          admitted: true,
          expected_updated_at: current.updated_at,
          qualification_revision: 'qualified-fixture-revision',
        },
      });
      expect(client.capturedCalls.rpc).to.have.length(1);
      expect(client.capturedCalls.rpc[0]).to.deep.equal({
        name: 'wrpc_admit_brand_primary_binding',
        args: {
          p_organization_id: ORG_ID,
          p_brand_id: BRAND_ID,
          p_site_id: SITE_ID,
          p_status: 'active',
          p_expected_updated_at: current.updated_at,
          p_qualification_revision: null,
          p_environment: 'stage',
          p_provisioning: true,
          p_metadata: { semrush_sub_workspace_id: 'candidate-workspace' },
        },
      });
      expect(client.capturedCalls.update).to.be.empty;
      expect(client.capturedCalls.insert).to.be.empty;
    });

    it('types a concurrently missing admission candidate without issuing an RPC or write', async () => {
      const client = policyClient({ brands: { data: null, error: null } });
      await expect(assertPrimarySiteAvailable({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        siteId: SITE_ID,
        postgrestClient: client,
        log,
      })).to.be.rejected.and.eventually.include({ status: 404, code: 'brand_not_found' });
      expect(client.capturedCalls.rpc).to.be.empty;
      expect(client.capturedCalls.update).to.be.empty;
      expect(client.capturedCalls.insert).to.be.empty;
    });

    ['missing RPC', 'qualification denial'].forEach((unavailable) => {
      it(`fails closed on ${unavailable} without a direct parent write`, async () => {
        const client = policyClient({
          brands: { data: makeBrandRow({ site_id: SITE_ID }), error: null },
          sites: { data: { id: SITE_ID }, error: null },
          admission: {
            data: null,
            error: { code: 'PT503', message: 'shared_site_qualification_unavailable' },
          },
        });
        if (unavailable === 'missing RPC') {
          delete client.rpc;
        }
        await expect(assertPrimarySiteAvailable({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          siteId: SITE_ID,
          postgrestClient: client,
          log,
        })).to.be.rejected.and.eventually.include({
          status: 503,
          code: unavailable === 'missing RPC'
            ? 'shared_site_admission_unavailable' : 'shared_site_qualification_unavailable',
        });
        expect(client.capturedCalls.update).to.be.empty;
        expect(client.capturedCalls.insert).to.be.empty;
      });
    });

    it('forwards an old admitted timestamp and rejects the concurrent writer response without retry', async () => {
      const client = policyClient({
        brands: { data: makeBrandRow({ site_id: SITE_ID }), error: null },
        bindingWrite: {
          data: null, error: { code: 'PT409', message: 'brand_stale_write' },
        },
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Candidate', status: 'active' },
        admission: {
          admitted: true,
          expected_updated_at: '2025-12-31T23:59:59.000Z',
          qualification_revision: 'qualified-before-concurrent-write',
        },
        postgrestClient: client,
        log,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
      expect(client.capturedCalls.rpc).to.have.length(1);
      expect(client.capturedCalls.rpc[0].args).to.include({
        p_expected_updated_at: '2025-12-31T23:59:59.000Z',
        p_qualification_revision: 'qualified-before-concurrent-write',
      });
      expect(client.capturedCalls.update).to.be.empty;
      expect(client.capturedCalls.insert).to.be.empty;
    });

    it('fails closed when a binding writer has no RPC transport', async () => {
      const client = policyClient({
        brands: { data: makeBrandRow({ site_id: SITE_ID }), error: null },
      });
      delete client.rpc;
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Candidate', status: 'active' },
        postgrestClient: client,
        log,
      })).to.be.rejected.and.eventually.include({
        status: 503, code: 'shared_site_admission_unavailable',
      });
      expect(client.capturedCalls.update).to.be.empty;
      expect(client.capturedCalls.insert).to.be.empty;
      expect(client.capturedCalls.upsert).to.be.empty;
    });

    [undefined, 'active', 'deleted', 'Active', 'invalid'].forEach((brandStatus) => {
      it(`propagates sibling admission rejection using the saved anchor (status=${brandStatus})`, async () => {
        const client = policyClient({
          admission: { data: null, error: { code: 'PT409', message: 'shared_site_not_eligible' } },
          brands: {
            data: {
              id: BRAND_ID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
            },
            error: null,
          },
          sites: { data: { id: SITE_ID }, error: null },
        });
        const err = await assertPrimarySiteAvailable({
          organizationId: ORG_ID,
          siteId: 'different-request-site',
          brandName: 'Candidate',
          brandStatus,
          provisioning: true,
          postgrestClient: client,
          log,
        }).catch((error) => error);
        expect(err).to.include({ status: 409, code: 'shared_site_not_eligible' });
        expect(client.capturedCalls.rpc[0].args).to.include({ p_site_id: SITE_ID });
        expect(client.capturedCalls.eq).to.deep.include({
          table: 'sites', col: 'id', val: SITE_ID,
        });
        expect(client.from.withArgs('sites')).to.have.been.calledOnce;
        expect(client.from).to.not.have.been.calledWith('feature_flags');
      });
    });

    [undefined, 'active', null, ''].forEach((brandStatus) => {
      [true, false].forEach((provisioning) => {
        it(`preserves pending Slack enrichment without promotion admission (status=${brandStatus}, provisioning=${provisioning})`, async () => {
          const existing = {
            id: BRAND_ID,
            site_id: SITE_ID,
            status: 'pending',
            created_by: 'llmo-slack-onboarding',
            semrush_sub_workspace_id: null,
          };
          const client = policyClient({ brands: { data: existing, error: null } });
          expect(await assertPrimarySiteAvailable({
            organizationId: ORG_ID,
            brandName: 'Candidate',
            brandStatus,
            provisioning,
            postgrestClient: client,
            log,
          })).to.equal(existing);
          expect(client.from.withArgs('brands')).to.have.been.calledOnce;
          expect(client.from).to.not.have.been.calledWith('sites');
          expect(client.capturedCalls.upsert).to.be.empty;
        });
      });
    });

    ['deleted', 'Active'].forEach((brandStatus) => {
      [true, false].forEach((provisioning) => {
        it(`checks saved-site admission for unsupported Slack intent (status=${brandStatus}, provisioning=${provisioning})`, async () => {
          const client = policyClient({
            admission: { data: null, error: { code: 'PT409', message: 'shared_site_not_eligible' } },
            brands: {
              data: {
                id: BRAND_ID,
                site_id: SITE_ID,
                status: 'pending',
                created_by: 'llmo-slack-onboarding',
              },
              error: null,
            },
            sites: { data: { id: SITE_ID }, error: null },
          });
          const error = await assertPrimarySiteAvailable({
            organizationId: ORG_ID,
            siteId: 'different-request-site',
            brandName: 'Candidate',
            brandStatus,
            provisioning,
            postgrestClient: client,
            log,
          }).catch((err) => err);
          expect(error).to.include({ status: 409, code: 'shared_site_not_eligible' });
          expect(client.capturedCalls.eq).to.deep.include({
            table: 'sites', col: 'id', val: SITE_ID,
          });
          expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal(SITE_ID);
          expect(client.from.withArgs('sites')).to.have.been.calledOnce;
          expect(client.capturedCalls.upsert).to.be.empty;
        });
      });
    });

    [undefined, 'active', null, '', 'deleted', 'Active'].forEach((brandStatus) => {
      [true, false].forEach((provisioning) => {
        ['own', 'sibling', 'foreign'].forEach((anchor) => {
          it(`checks ${anchor} admission for a pending identity (status=${brandStatus}, provisioning=${provisioning})`, async () => {
            const existing = {
              id: BRAND_ID, site_id: SITE_ID, status: 'pending', semrush_sub_workspace_id: null,
            };
            const client = policyClient({
              ...(anchor === 'sibling' ? {
                admission: { data: null, error: { code: 'PT409', message: 'shared_site_not_eligible' } },
              } : {}),
              brands: { data: existing, error: null },
              sites: { data: anchor === 'foreign' ? null : { id: SITE_ID }, error: null },
              primaryOwners: {
                data: [{ id: anchor === 'own' ? BRAND_ID : SIBLING_ID }],
                count: 1,
                error: null,
              },
            });
            const result = await assertPrimarySiteAvailable({
              organizationId: ORG_ID,
              siteId: 'different-request-site',
              brandName: 'Candidate',
              brandStatus,
              provisioning,
              postgrestClient: client,
              log,
            }).catch((error) => error);
            if (anchor === 'own') {
              expect(result).to.equal(existing);
            } else {
              expect(result).to.include({
                status: 409,
                code: anchor === 'foreign' ? 'brand_site_org_mismatch' : 'shared_site_not_eligible',
              });
            }
            expect(client.from.withArgs('sites')).to.have.been.calledOnce;
            expect(client.capturedCalls.eq).to.deep.include({
              table: 'sites', col: 'id', val: SITE_ID,
            });
            expect(client.capturedCalls.upsert).to.be.empty;
          });
        });
      });
    });

    [true, false].forEach((provisioning) => {
      it(`preserves an explicit pending identity re-save without admission (provisioning=${provisioning})`, async () => {
        const existing = {
          id: BRAND_ID, site_id: SITE_ID, status: 'pending', semrush_sub_workspace_id: null,
        };
        const client = policyClient({ brands: { data: existing, error: null } });
        expect(await assertPrimarySiteAvailable({
          organizationId: ORG_ID,
          brandName: 'Candidate',
          brandStatus: 'pending',
          provisioning,
          postgrestClient: client,
          log,
        })).to.equal(existing);
        expect(client.from.withArgs('brands')).to.have.been.calledOnce;
        expect(client.from).to.not.have.been.calledWith('sites');
      });
    });

    [undefined, null].forEach((brandStatus) => {
      it(`allows the own row in the first-workspace preflight (status=${brandStatus})`, async () => {
        const existing = {
          id: BRAND_ID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
        };
        const client = policyClient({
          brands: { data: existing, error: null },
          sites: { data: { id: SITE_ID }, error: null },
          primaryOwners: { data: [{ id: BRAND_ID }], count: 1, error: null },
        });
        const result = await assertPrimarySiteAvailable({
          organizationId: ORG_ID,
          brandName: 'Candidate',
          brandStatus,
          provisioning: true,
          postgrestClient: client,
          log,
        });
        expect(result).to.equal(existing);
        expect(client.from.withArgs('sites')).to.have.been.calledOnce;
        expect(client.from.withArgs('brands')).to.have.been.calledOnce;
        expect(client.capturedCalls.rpc[0].args).to.include({
          p_brand_id: BRAND_ID, p_site_id: SITE_ID, p_provisioning: true,
        });
        expect(log.warn).to.not.have.been.called;
      });
    });

    [
      ['flat re-save', false, 'active', null],
      ['pending request', true, 'pending', null],
      ['provisioned re-save', true, 'active', 'live-workspace'],
    ].forEach(([label, provisioning, brandStatus, workspace]) => {
      it(`skips first-workspace admission for an explicit ${label} with a sibling owner`, async () => {
        const existing = {
          id: BRAND_ID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: workspace,
        };
        const client = policyClient({ brands: { data: existing, error: null } });
        expect(await assertPrimarySiteAvailable({
          organizationId: ORG_ID,
          brandName: 'Candidate',
          brandStatus,
          provisioning,
          postgrestClient: client,
          log,
        })).to.equal(existing);
        expect(client.from.withArgs('brands')).to.have.been.calledOnce;
        expect(client.from).to.not.have.been.calledWith('sites');
      });
    });

    it('rejects a foreign saved anchor in the first-workspace preflight with the brand name', async () => {
      const client = policyClient({
        brands: {
          data: {
            id: BRAND_ID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
          },
          error: null,
        },
        sites: { data: null, error: null },
      });
      const err = await assertPrimarySiteAvailable({
        organizationId: ORG_ID,
        brandName: 'Candidate',
        provisioning: true,
        postgrestClient: client,
        log,
      }).catch((error) => error);
      expect(err).to.include({ status: 409, code: 'brand_site_org_mismatch' });
      expect(err.message).to.include('brand "Candidate"');
      expect(client.from.withArgs('sites')).to.have.been.calledOnce;
      expect(client.from.withArgs('brands')).to.have.been.calledOnce;
    });

    [[], [{ id: BRAND_ID }]].forEach((owners) => {
      it('allows an available target or the requested owner without rejection logs', async () => {
        const client = policyClient({
          brands: { data: makeBrandRow({ site_id: SITE_ID }), error: null },
          sites: { data: { id: SITE_ID }, error: null },
          primaryOwners: { data: owners, count: owners.length, error: null },
        });
        await assertPrimarySiteAvailable({
          organizationId: ORG_ID, siteId: SITE_ID, brandId: BRAND_ID, postgrestClient: client, log,
        });
        expect(log.warn).to.not.have.been.called;
        expect(log.error).to.not.have.been.called;
        expect(client.capturedCalls.eq).to.include.deep.members([
          { table: 'sites', col: 'organization_id', val: ORG_ID },
        ]);
      });
    });

    it('sanitizes the create availability existing binding read failure', async () => {
      const client = policyClient({
        brands: { data: null, error: { message: 'private-db-detail' } },
      });
      const err = await assertPrimarySiteAvailable({
        organizationId: ORG_ID,
        siteId: SITE_ID,
        brandName: 'Candidate',
        postgrestClient: client,
        log,
      }).catch((error) => error);
      expect(err.message).to.match(/^Failed to/);
      expect(err.message).not.to.include('private-db-detail');
      expect(log.error).to.have.been.calledOnce;
      expect(log.error.firstCall.args[1].error).to.include('private-db-detail');
      expect(client.capturedCalls.upsert).to.be.empty;
    });

    it('sanitizes the create availability site organization read failure', async () => {
      const client = policyClient({
        brands: { data: null, error: null },
        sites: { data: null, error: { message: 'private-db-detail' } },
      });
      const err = await assertPrimarySiteAvailable({
        organizationId: ORG_ID,
        siteId: SITE_ID,
        brandName: 'Candidate',
        postgrestClient: client,
        log,
      }).catch((error) => error);
      expect(err.message).to.equal('Primary-site admission is temporarily unavailable.');
      expect(err).to.include({ status: 503, code: 'shared_site_admission_unavailable' });
      expect(err).not.to.have.property('cause');
      expect(log.error).to.have.been.calledOnce;
      expect(JSON.stringify(log.error.firstCall.args)).not.to.include('private-db-detail');
      expect(client.capturedCalls.upsert).to.be.empty;
    });

    it('rejects a foreign or missing target with the existing organization-mismatch contract', async () => {
      const client = policyClient({
        brands: { data: makeBrandRow({ site_id: SITE_ID }), error: null },
        sites: { data: null, error: null },
      });
      const err = await assertPrimarySiteAvailable({
        organizationId: ORG_ID, siteId: SITE_ID, brandId: BRAND_ID, postgrestClient: client, log,
      }).catch((error) => error);
      expect(err).to.include({ status: 409, code: 'brand_site_org_mismatch' });
      expect(client.capturedCalls.rpc).to.be.empty;
    });

    it('propagates writer rejection for create and anchored pending drafts', async () => {
      for (const status of ['active', 'pending']) {
        const client = policyClient({
          bindingWrite: { data: null, error: { code: 'PT409', message: 'shared_site_not_eligible' } },
          brands: [
            { data: null, error: null },
            { data: [], error: null },
          ],
          sites: { data: { id: SITE_ID }, error: null },
        });
        // eslint-disable-next-line no-await-in-loop
        const err = await upsertBrand({
          organizationId: ORG_ID,
          brand: { name: 'Candidate', status, baseSiteId: SITE_ID },
          postgrestClient: client,
          log,
        }).catch((e) => e);
        expect(err.code).to.equal('shared_site_not_eligible');
        expect(client.capturedCalls.upsert).to.be.empty;
      }
    });

    it('propagates writer rejection for explicit re-point and promotion', async () => {
      for (const updates of [{ baseSiteId: SITE_ID }, { status: 'active' }]) {
        const client = policyClient({
          bindingWrite: { data: null, error: { code: 'PT409', message: 'shared_site_not_eligible' } },
          brands: [
            { data: { name: 'Candidate', site_id: SITE_ID, status: 'pending' }, error: null },
            { data: [], error: null },
          ],
          sites: { data: { id: SITE_ID }, error: null },
        });
        // eslint-disable-next-line no-await-in-loop
        const err = await updateBrand({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          updates: updates.baseSiteId ? { baseSiteId: 'other-shared-site' } : updates,
          postgrestClient: client,
          log,
        }).catch((e) => e);
        expect(err.code).to.equal('shared_site_not_eligible');
        expect(client.capturedCalls.update).to.be.empty;
      }
    });

    it('propagates writer rejection for status-route promotion', async () => {
      const client = policyClient({
        bindingWrite: { data: null, error: { code: 'PT409', message: 'shared_site_not_eligible' } },
        brands: [
          { data: { name: 'Candidate', site_id: SITE_ID, status: 'pending' }, error: null },
          { data: [], error: null },
        ],
      });
      const selectedFields = [];
      const originalFrom = client.from;
      client.from = sinon.stub().callsFake((table) => {
        const query = originalFrom(table);
        if (table !== 'brands') {
          return query;
        }
        return new Proxy(query, {
          get(target, property) {
            if (property === 'select') {
              return (...args) => {
                selectedFields.push(args[0]);
                return target.select(...args);
              };
            }
            return target[property];
          },
        });
      });
      const err = await setBrandStatus({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        status: 'active',
        postgrestClient: client,
        log,
      }).catch((e) => e);
      expect(err.code).to.equal('shared_site_not_eligible');
      expect(client.capturedCalls.update).to.be.empty;
      expect(selectedFields[0].split(', ')).to.include.members([
        'site_id', 'semrush_sub_workspace_id',
      ]);
    });

    ['active', 'pending'].forEach((status) => {
      it(`preserves an unchanged shared ${status} upsert when sharing is disabled`, async () => {
        const client = policyClient({
          rolloutFlags: { data: [{ flag_value: false }], error: null },
          brands: [
            {
              data: {
                id: BRAND_ID,
                site_id: SITE_ID,
                status,
                semrush_sub_workspace_id: 'candidate-workspace',
              },
              error: null,
            },
            { data: { id: BRAND_ID }, error: null },
            { data: makeBrandRow({ site_id: SITE_ID, status }), error: null },
          ],
        });
        await upsertBrand({
          organizationId: ORG_ID,
          brand: { name: 'Candidate', status, baseSiteId: SITE_ID },
          postgrestClient: client,
          log,
        });
        expect(client.capturedCalls.rpc).to.have.lengthOf(1);
        expect(client.capturedCalls.rpc[0].args).to.include({
          p_site_id: SITE_ID, p_status: status,
        });
        expect(client.capturedCalls.rpc[0].args.p_metadata)
          .to.not.have.property('semrush_sub_workspace_id');
        expect(client.from).to.not.have.been.calledWith('feature_flags');
        expect(log.warn).to.not.have.been.called;
      });
    });

    [
      ['a fresh shared create', null, 'pending', undefined],
      ['a first shared anchor', {
        id: BRAND_ID,
        site_id: null,
        status: 'pending',
        semrush_sub_workspace_id: 'candidate-workspace',
      }, 'pending', undefined],
      ['a shared pending-to-active upsert', {
        id: BRAND_ID,
        site_id: SITE_ID,
        status: 'pending',
        semrush_sub_workspace_id: 'candidate-workspace',
      }, 'active', undefined],
      ['a first shared workspace', {
        id: BRAND_ID,
        site_id: SITE_ID,
        status: 'active',
        semrush_sub_workspace_id: null,
      }, 'active', 'replacement-workspace'],
    ].forEach(([label, existing, status, workspace]) => {
      it(`propagates writer rejection for ${label} when sharing is disabled`, async () => {
        const client = policyClient({
          bindingWrite: { data: null, error: { code: 'PT409', message: 'shared_sites_not_enabled' } },
          rolloutFlags: { data: [{ flag_value: false }], error: null },
          brands: [{ data: existing, error: null }, { data: [], error: null }],
          sites: { data: { id: SITE_ID }, error: null },
        });
        const error = await upsertBrand({
          organizationId: ORG_ID,
          brand: { name: 'Candidate', status, baseSiteId: SITE_ID },
          semrushSubWorkspaceId: workspace,
          postgrestClient: client,
          log,
        }).catch((err) => err);
        expect(error.status).to.equal(409);
        expect(error.code).to.equal('shared_sites_not_enabled');
        expect(client.capturedCalls.upsert).to.be.empty;
        expect(client.capturedCalls.insert).to.be.empty;
        expect(client.capturedCalls.update).to.be.empty;
        expect(log.warn).to.have.been.calledOnce;
      });
    });

    it('retains an existing sub-workspace on an eligible re-upsert', async () => {
      const client = policyClient({
        brands: [
          {
            data: {
              id: BRAND_ID,
              site_id: SITE_ID,
              status: 'active',
              semrush_sub_workspace_id: 'candidate-workspace',
            },
            error: null,
          },
          { data: { id: BRAND_ID }, error: null },
          { data: makeBrandRow({ site_id: SITE_ID }), error: null },
        ],
      });
      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Candidate', baseSiteId: SITE_ID },
        postgrestClient: client,
        log,
      });
      expect(client.capturedCalls.rpc[0].args.p_metadata)
        .to.not.have.property('semrush_sub_workspace_id');
    });

    it('allows a provisioned create through to persistence', async () => {
      const client = policyClient({
        brands: [
          { data: null, error: null },
          { data: [], error: null },
          { data: { id: BRAND_ID }, error: null },
          { data: makeBrandRow({ site_id: SITE_ID }), error: null },
        ],
        sites: { data: { id: SITE_ID }, error: null },
      });
      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Candidate', baseSiteId: SITE_ID },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'candidate-workspace',
        postgrestClient: client,
        log,
      });
      expect(client.capturedCalls.rpc[0].args).to.include({
        p_brand_id: BRAND_ID, p_site_id: SITE_ID, p_operation: 'create',
      });
      expect(client.capturedCalls.rpc[0].args.p_metadata)
        .to.include({ semrush_sub_workspace_id: 'candidate-workspace' });
    });

    it('allows a provisioned re-point and status promotion through to persistence', async () => {
      const current = {
        name: 'Candidate',
        status: 'pending',
        site_id: 'old-site',
        semrush_sub_workspace_id: 'candidate-workspace',
      };
      const client = policyClient({
        brands: [
          { data: current, error: null },
          { data: [], error: null },
          { data: makeBrandRow({ site_id: SITE_ID }), error: null },
        ],
        sites: { data: { id: SITE_ID }, error: null },
      });
      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { status: 'active', baseSiteId: SITE_ID },
        postgrestClient: client,
        log,
      });
      expect(client.capturedCalls.rpc[0].args).to.include({
        p_status: 'active', p_site_id: SITE_ID,
      });
    });

    it('allows provisioned status-route promotion through to persistence', async () => {
      const client = policyClient({
        brands: [
          {
            data: {
              name: 'Candidate',
              status: 'pending',
              site_id: SITE_ID,
              semrush_sub_workspace_id: 'candidate-workspace',
            },
            error: null,
          },
          { data: [], error: null },
          { data: { id: BRAND_ID }, error: null },
          { data: makeBrandRow({ site_id: SITE_ID }), error: null },
        ],
      });
      await setBrandStatus({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        status: 'active',
        postgrestClient: client,
        log,
      });
      expect(client.capturedCalls.rpc[0].args.p_status).to.equal('active');
    });

    it('uses primary/non-deleted/org filters and exact counts over the real HTTP client', async () => {
      const host = 'http://shared-site-policy.test';
      const requests = nock(host)
        .get('/brands')
        .query({
          select: 'id,semrush_sub_workspace_id',
          organization_id: `eq.${ORG_ID}`,
          site_id: `eq.${SITE_ID}`,
          status: 'neq.deleted',
        })
        .matchHeader('prefer', 'count=exact')
        .reply(200, [{ id: SIBLING_ID, semrush_sub_workspace_id: 'sibling-workspace' }], {
          'Content-Range': '0-0/1',
        })
        .get('/feature_flags')
        .query({
          select: '*',
          organization_id: `eq.${ORG_ID}`,
          product: 'eq.LLMO',
          flag_name: 'eq.shared_primary_sites',
        })
        .reply(200, [{ flag_value: true }])
        .get('/organizations')
        .query({ select: 'semrush_workspace_id', id: `eq.${ORG_ID}` })
        .reply(200, { semrush_workspace_id: 'org-workspace' })
        .get('/feature_flags')
        .query({
          select: '*', organization_id: `eq.${ORG_ID}`, product: 'eq.LLMO', flag_name: 'eq.serenity',
        })
        .reply(200, [{ flag_value: true }]);
      await check(createDataAccess({ postgrestUrl: host }).services.postgrestClient);
      expect(requests.isDone()).to.equal(true);
    });

    it('fails closed when PostgREST truncates the owner HTTP response', async () => {
      const host = 'http://shared-site-policy.test';
      const request = nock(host).get('/brands').query(true)
        .reply(200, [{ id: BRAND_ID }], { 'Content-Range': '0-0/2' });
      const client = createDataAccess({ postgrestUrl: host }).services.postgrestClient;
      await expect(check(client)).to.be.rejectedWith('incomplete result');
      expect(request.isDone()).to.equal(true);
    });
  });

  describe('Configuration regions independent of Semrush provisioning', () => {
    const configuration = () => ({
      name: 'TestBrand',
      region: ['US'],
      brandAliases: [{ name: 'Alias', regions: ['US'] }],
      competitors: [{ name: 'Rival', url: 'https://rival.example', regions: ['US'] }],
      relatedBrands: [{ name: 'Related', url: 'https://related.example', regions: ['US'] }],
      socialAccounts: [{ url: 'https://social.example/brand', regions: ['US'] }],
      earnedContent: [{ name: 'News', url: 'https://news.example/brand', regions: ['US'] }],
    });
    const historicalRow = (binding = 'workspace', status = 'pending', regions = ['US']) => makeBrandRow({
      semrush_sub_workspace_id: binding,
      status,
      regions,
      brand_aliases: [{ alias: 'Alias', regions }],
      competitors: [{
        id: 'rival-id',
        name: 'Rival',
        url: 'https://rival.example',
        regions,
        source: 'customer',
        status: 'active',
      }],
      brand_associated_brands: [{
        name: 'Related', url: 'https://related.example', regions,
      }],
      brand_social_accounts: [{ url: 'https://social.example/brand', regions }],
      brand_earned_sources: [{
        name: 'News', url: 'https://news.example/brand', regions,
      }],
    });
    const keys = ['brandAliases', 'competitors', 'relatedBrands', 'socialAccounts', 'earnedContent'];
    const expectStoredRegions = (result) => {
      expect(result.region).to.deep.equal(['US']);
      keys.forEach((key) => result[key].forEach((entry) => {
        expect(entry.regions, key).to.deep.equal(['US']);
      }));
    };

    for (const [table, getter, row] of [
      ['brand_aliases', getBrandAliases, { alias: 'Alias', regions: ['US'] }],
      ['competitors', getBrandCompetitors, {
        name: 'Rival', url: 'https://rival.example', regions: ['US'], status: 'active',
      }],
    ]) {
      it(`preserves ${table} regions after activation`, async () => {
        const client = createCapturingClient({
          brands: { data: { semrush_sub_workspace_id: null }, error: null },
          [table]: {
            data: [{ ...row, brand: { semrush_sub_workspace_id: 'activated-workspace' } }],
            error: null,
          },
        });
        const entries = await getter(BRAND_ID, client);
        expect(entries[0].regions).to.deep.equal(['US']);
        expect(client.from.getCalls().map((call) => call.args[0])).to.deep.equal([table]);
      });
    }

    for (const [label, binding, regions] of [
      ['SQL NULL', null, ['US']],
      ['literal null text', 'null', ['US']],
      ['empty text', '', ['US']],
    ]) {
      it(`preserves ${label} on the JSON wire without changing configuration regions`, async () => {
        const client = createCapturingClient({
          brands: { data: historicalRow(binding), error: null },
        });
        const wire = JSON.parse(JSON.stringify(await getBrandById(ORG_ID, BRAND_ID, client)));
        expect(wire.semrushSubWorkspaceId).to.equal(binding);
        expect(wire.region).to.deep.equal(regions);
        keys.forEach((key) => wire[key].forEach((entry) => {
          expect(entry.regions, key).to.deep.equal(regions);
        }));
        expect(client.capturedCalls.update).to.deep.equal([]);
      });
    }

    for (const status of ['active', 'pending', 'deleted']) {
      it(`preserves historical ${status} bound-brand reads without writing`, async () => {
        const client = createCapturingClient({
          brands: { data: historicalRow('workspace', status), error: null },
        });
        expectStoredRegions(await getBrandById(ORG_ID, BRAND_ID, client));
        expect(client.capturedCalls.update).to.deep.equal([]);
      });
    }

    for (const existingBinding of [null, 'persisted-workspace', '']) {
      it(`preserves supplied upsert configuration with ${existingBinding === null ? 'fresh' : 'persisted'} binding`, async () => {
        const existing = existingBinding === null ? null : historicalRow(existingBinding, 'pending', ['DE']);
        const binding = existingBinding ?? 'fresh-workspace';
        const client = createCapturingClient({
          brands: [
            { data: existing, error: null },
            { data: historicalRow(binding), error: null },
            { data: historicalRow(binding), error: null },
          ],
        });
        const result = await upsertBrand({
          organizationId: ORG_ID,
          brand: { ...configuration(), status: 'pending' },
          forceBrandId: BRAND_ID,
          semrushSubWorkspaceId: 'fresh-workspace',
          postgrestClient: client,
        });
        expectStoredRegions(result);
        const { args } = client.capturedCalls.rpc[0];
        const parent = args.p_metadata;
        if (existing) {
          expect(parent).to.not.have.property('id');
          expect(parent).to.not.have.property('semrush_sub_workspace_id');
          expect(args.p_operation).to.equal('update');
        } else {
          expect(args.p_brand_id).to.equal(BRAND_ID);
          expect(parent).to.include({ semrush_sub_workspace_id: binding });
        }
        expect(parent.regions).to.deep.equal(['US']);
        expect(client.capturedCalls.upsert.filter((call) => call.table !== 'brands')).to.have.length(4);
        client.capturedCalls.upsert.filter((call) => call.table !== 'brands').forEach((call) => {
          call.row.forEach((row) => expect(row.regions, call.table).to.deep.equal(['US']));
        });
      });
    }

    for (const binding of [null, 'workspace']) {
      for (const operation of ['upsert', 'patch']) {
        it(`honors explicit market-agnostic ${operation} scopes with binding ${binding}`, async () => {
          const input = configuration();
          input.region = [];
          keys.forEach((key) => {
            input[key] = input[key].map((entry) => ({ ...entry, regions: [] }));
          });
          const writer = historicalRow(binding);
          writer.regions = [];
          const touched = { ...writer, competitors: [{ ...writer.competitors[0], regions: [] }] };
          const client = createCapturingClient({
            brands: [
              { data: historicalRow(binding), error: null },
              { data: writer, error: null },
              { data: touched, error: null },
            ],
            competitors: { data: touched.competitors[0], error: null },
          });
          const result = operation === 'upsert'
            ? await upsertBrand({
              organizationId: ORG_ID,
              brand: { ...input, status: 'pending' },
              postgrestClient: client,
            })
            : await updateBrand({
              organizationId: ORG_ID,
              brandId: BRAND_ID,
              updates: input,
              postgrestClient: client,
            });
          expect(result.region).to.deep.equal([]);
          keys.forEach((key) => {
            expect(result[key][0].regions, key).to.deep.equal([]);
          });
          const regions = operation === 'upsert'
            ? client.capturedCalls.rpc[0].args.p_metadata.regions
            : client.capturedCalls.update[0].row.regions;
          expect(regions).to.deep.equal([]);
          client.capturedCalls.upsert.forEach((call) => {
            call.row.forEach((row) => expect(row.regions, call.table).to.deep.equal([]));
          });
          expect(client.capturedCalls.select.filter((call) => call.table === 'brands'))
            .to.have.length(operation === 'upsert' ? 2 : 3);
        });
      }
    }

    it('preserves scopes on bound list and site reads without consulting rollout flags', async () => {
      const client = createCapturingClient({
        brands: { data: [historicalRow('workspace', 'active')], error: null, count: 1 },
      });
      const listed = await listBrands(ORG_ID, client);
      expectStoredRegions(listed[0]);
      expectStoredRegions(await getBrandBySite(ORG_ID, PRODUCT_SITE_ID, client));
      expect(client.from.getCalls().map((call) => call.args[0]))
        .to.deep.equal(['brands', 'brands']);
    });

    it('does not reconstruct previously cleared scopes on read', async () => {
      const row = historicalRow();
      row.regions = [];
      row.brand_aliases[0].regions = [];
      const client = createCapturingClient({ brands: { data: row, error: null } });
      const result = await getBrandById(ORG_ID, BRAND_ID, client);
      expect(result.region).to.deep.equal([]);
      expect(result.brandAliases[0].regions).to.deep.equal([]);
      expect(client.capturedCalls.update).to.deep.equal([]);
    });

    it('rejects fresh provisioning onto an existing named brand before any write', async () => {
      const client = createCapturingClient({
        brands: [
          { data: historicalRow('persisted-workspace'), error: null },
          { data: { id: BRAND_ID }, error: null },
          { data: historicalRow('persisted-workspace'), error: null },
        ],
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { ...configuration(), status: 'pending' },
        forceBrandId: '44444444-4444-4444-8444-444444444444',
        semrushSubWorkspaceId: 'fresh-workspace',
        postgrestClient: client,
      })).to.be.rejectedWith('already exists').and.eventually.include({
        status: 409, code: 'brand_name_conflict',
      });
      expect(client.capturedCalls.update).to.deep.equal([]);
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.insert).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    it('rejects a provisioning name collision hidden by replica lag without upserting', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: null, error: { code: '23505', message: 'duplicate key uq_brand_name_per_org' } },
        ],
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { ...configuration(), status: 'pending' },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'fresh-workspace',
        postgrestClient: client,
      })).to.be.rejectedWith('already exists').and.eventually.include({
        status: 409, code: 'brand_name_conflict',
      });
      expect(client.capturedCalls.rpc).to.have.length(1);
      expect(client.capturedCalls.rpc[0].args.p_operation).to.equal('create');
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.update).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    it('rejects a provisioned create whose name is reserved by a deleted identity', async () => {
      const client = createCapturingClient({
        brands: [
          { data: historicalRow('deleted-workspace', 'deleted'), error: null },
          { data: null, error: { code: '23505', message: 'duplicate key uq_brand_name_per_org' } },
        ],
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { ...configuration(), status: 'pending' },
        forceBrandId: '44444444-4444-4444-8444-444444444444',
        semrushSubWorkspaceId: 'fresh-workspace',
        postgrestClient: client,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_name_conflict' });
      expect(client.capturedCalls.rpc).to.have.length(1);
      expect(client.capturedCalls.rpc[0].args.p_operation).to.equal('create');
      expect(client.capturedCalls.update).to.deep.equal([]);
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    it('maps a concurrent duplicate brands_pkey insert to a 409, not a provisioning name collision', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: null, error: { code: '23505', message: 'duplicate key brands_pkey' } },
        ],
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'TestBrand', status: 'pending' },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'workspace',
        postgrestClient: client,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_id_conflict' });
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    it('does not misreport brands_semrush_sub_workspace_id_key as a provisioning name collision', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: null, error: { code: '23505', message: 'duplicate key brands_semrush_sub_workspace_id_key' } },
        ],
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'TestBrand', status: 'pending' },
        semrushSubWorkspaceId: 'workspace',
        postgrestClient: client,
      })).to.be.rejectedWith('Failed to upsert brand: duplicate key brands_semrush_sub_workspace_id_key');
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    it('fails closed on an ordinary name collision hidden by the replica', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: null, error: { code: '23505', message: 'duplicate key uq_brand_name_per_org' } },
        ],
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { ...configuration(), status: 'pending' },
        postgrestClient: client,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
      expect(client.capturedCalls.rpc).to.have.length(1);
      expect(client.capturedCalls.rpc[0].args.p_operation).to.equal('create');
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    for (const [replicaBinding, writerBinding] of [[null, 'workspace'], ['workspace', null]]) {
      it(`rejects stale upsert binding ${replicaBinding} without retrying against ${writerBinding}`, async () => {
        const client = createCapturingClient({
          brands: [
            { data: historicalRow(replicaBinding), error: null },
            { data: null, error: null },
            { data: historicalRow(writerBinding), error: null },
          ],
        });
        const error = await upsertBrand({
          organizationId: ORG_ID,
          brand: { ...configuration(), status: 'pending' },
          postgrestClient: client,
        }).catch((err) => err);
        expect(error).to.include({ status: 409, code: 'brand_stale_write' });
        expect(client.capturedCalls.rpc).to.have.length(1);
        expect(client.capturedCalls.rpc[0].args.p_expected_updated_at)
          .to.equal(historicalRow(replicaBinding).updated_at);
        expect(client.capturedCalls.upsert).to.be.empty;
      });
    }

    it('returns synced URLs and writer-snapshot discoveries without a replica reread', async () => {
      const writer = historicalRow('workspace');
      writer.updated_at = '2026-10-12T14:00:00.000Z';
      writer.brand_urls = [{
        url: 'https://discovery.example', source: 'discovered', status: 'active',
      }, {
        url: 'https://removed.example', source: 'customer', status: 'active',
      }, {
        url: 'https://customer.example', source: 'discovered', status: 'active',
      }, {
        url: 'https://owned-market.example/docs', source: 'discovered', status: 'active',
      }, {
        url: 'https://market.example/pending', source: 'discovered', status: 'pending',
      }];
      writer.brand_sites = [{
        site_id: 'market-site',
        type: 'serenity',
        sites: { base_url: 'https://market.example' },
      }, {
        site_id: PRODUCT_SITE_ID,
        type: 'serenity',
        sites: { base_url: 'https://owned-market.example' },
      }];
      const replica = historicalRow(null);
      replica.updated_at = '2026-10-12T13:00:00.000Z';
      replica.brand_urls = [{
        url: 'https://stale.example', source: 'customer', status: 'active',
      }];
      const client = createCapturingClient({
        brands: [
          { data: historicalRow('workspace'), error: null },
          { data: writer, error: null },
          { data: replica, error: null },
        ],
      });
      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: writer.name,
          status: 'pending',
          region: ['US'],
          brandAliases: [{ name: 'Writer alias', regions: ['US'] }],
          urls: [{ value: 'https://customer.example' }],
        },
        postgrestClient: client,
      });
      expect(result.semrushSubWorkspaceId).to.equal('workspace');
      expect(result.updatedAt).to.equal(writer.updated_at);
      expect(result.region).to.deep.equal(['US']);
      expect(result.brandAliases).to.deep.equal([{ name: 'Writer alias', regions: ['US'] }]);
      expect(result.urls).to.deep.include({
        value: 'https://discovery.example',
        onboarded: false,
        source: 'discovered',
        status: 'active',
      });
      expect(result.urls).to.deep.include({
        value: 'https://customer.example',
        onboarded: false,
        source: 'customer',
        status: 'active',
      });
      expect(result.urls.map((entry) => entry.value)).not.to.include('https://stale.example');
      expect(result.urls.map((entry) => entry.value)).not.to.include('https://removed.example');
      expect(result.urls.map((entry) => entry.value)).not.to.include('https://market.example');
      expect(result.urls.map((entry) => entry.value)).not.to.include('https://market.example/pending');
      expect(result.urls).to.deep.include({
        value: 'https://owned-market.example/docs',
        onboarded: true,
        siteId: PRODUCT_SITE_ID,
        type: 'serenity',
        source: 'discovered',
        status: 'active',
      });
      expect(result.siteIds).to.deep.equal([PRODUCT_SITE_ID]);
      expect(client.capturedCalls.select.filter((call) => call.table === 'brands')).to.have.length(2);
    });

    it('returns newly synced onboarded URLs when the replica cannot see the inserted brand', async () => {
      const writer = historicalRow('workspace');
      const siteId = '44444444-4444-4444-8444-444444444444';
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: writer, error: null },
          { data: null, error: null },
        ],
        sites: { data: [{ id: siteId, base_url: 'https://customer.example' }], error: null },
      });
      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: writer.name, status: 'pending', urls: [{ value: 'https://customer.example/docs' }],
        },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'workspace',
        postgrestClient: client,
      });
      expect(result.urls).to.deep.equal([{
        value: 'https://customer.example/docs',
        onboarded: true,
        siteId,
        source: 'customer',
        status: 'active',
      }]);
      expect(result.siteIds).to.deep.equal([siteId]);
      expect(client.capturedCalls.select.filter((call) => call.table === 'brands')).to.have.length(2);
    });

    it('retains unbound regions on the reverse PATCH binding fallback', async () => {
      const client = createCapturingClient({
        brands: [
          { data: historicalRow('workspace'), error: null },
          { data: null, error: null },
          { data: historicalRow(null), error: null },
        ],
      });
      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { region: ['US'] },
        postgrestClient: client,
      });
      expect(result.region).to.deep.equal(['US']);
      expect(result.semrushSubWorkspaceId).to.equal(null);
      expect(client.capturedCalls.update.at(-1).row.regions).to.deep.equal(['US']);
    });

    for (const updates of [{ status: 'pending' }, { name: 'Renamed' }]) {
      it(`returns not found without writing when guard state is missing for ${JSON.stringify(updates)}`, async () => {
        const client = createCapturingClient({ brands: { data: null, error: null } });
        expect(await updateBrand({
          organizationId: ORG_ID, brandId: BRAND_ID, updates, postgrestClient: client,
        })).to.equal(null);
        expect(client.capturedCalls.update).to.deep.equal([]);
        expect(client.capturedCalls.upsert).to.deep.equal([]);
        expect(client.capturedCalls.delete).to.deep.equal([]);
      });
    }

    for (const updates of [{ description: 'New metadata' }, { name: 'Renamed' }]) {
      it(`rejects a missing row with a concurrency token for ${JSON.stringify(updates)}`, async () => {
        const client = createCapturingClient({ brands: { data: null, error: null } });
        await expect(updateBrand({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          updates: { ...updates, expectedUpdatedAt: '2026-10-12T14:00:00.000Z' },
          postgrestClient: client,
        })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
        expect(client.capturedCalls.upsert).to.deep.equal([]);
        expect(client.capturedCalls.delete).to.deep.equal([]);
      });
    }

    it('fences stale status/name snapshots in one transactional writer attempt', async () => {
      const replica = historicalRow(null);
      const client = createCapturingClient({
        brands: [
          { data: replica, error: null },
          { data: null, error: null },
          { data: null, error: null },
        ],
      });
      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { status: 'pending', name: 'Renamed' },
        postgrestClient: client,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
      expect(client.capturedCalls.rpc).to.have.length(1);
      expect(client.capturedCalls.rpc[0].args).to.include({
        p_expected_updated_at: replica.updated_at,
        p_status: 'pending',
      });
      expect(client.capturedCalls.rpc[0].args.p_metadata.name).to.equal('Renamed');
      expect(client.capturedCalls.update).to.be.empty;
      expect(client.capturedCalls.upsert).to.deep.equal([]);
    });

    for (const [label, replica] of [
      ['stale unbound replica', historicalRow(null)],
      ['missing replica row', null],
    ]) {
      it(`saves bound metadata against the writer despite a ${label}`, async () => {
        const writer = historicalRow('persisted-workspace');
        writer.description = 'Metadata only';
        writer.updated_at = '2026-10-12T12:00:00.000Z';
        const client = createCapturingClient({
          brands: [
            { data: replica, error: null },
            { data: null, error: null },
            { data: writer, error: null },
          ],
        });
        const result = await updateBrand({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          updates: { description: 'Metadata only' },
          postgrestClient: client,
        });
        expect(result).to.not.equal(null);
        expectStoredRegions(result);
        expect(result.description).to.equal('Metadata only');
        expect(result.updatedAt).to.equal(writer.updated_at);
        expect(client.capturedCalls.update.at(-1).row).not.to.have.property('regions');
        expect(client.capturedCalls.not).to.deep.include({
          table: 'brands', column: 'semrush_sub_workspace_id', operator: 'is', value: null,
        });
        expect(client.capturedCalls.upsert).to.deep.equal([]);
        expect(client.capturedCalls.delete).to.deep.equal([]);
      });
    }

    it('retains the exact timestamp CAS on both binding-class writer attempts', async () => {
      const current = historicalRow(null);
      const client = createCapturingClient({
        brands: [
          { data: current, error: null },
          { data: null, error: null },
          { data: null, error: null },
        ],
      });
      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { ...configuration(), expectedUpdatedAt: current.updated_at },
        postgrestClient: client,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
      expect(client.capturedCalls.eq.filter((call) => call.col === 'updated_at'))
        .to.deep.equal([
          { table: 'brands', col: 'updated_at', val: current.updated_at },
          { table: 'brands', col: 'updated_at', val: current.updated_at },
        ]);
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    it('preserves PATCH customer rows and retained discoveries from the writer snapshot', async () => {
      const writer = historicalRow();
      writer.competitors[0] = {
        ...writer.competitors[0], id: 'rival-id', source: 'customer', status: 'active',
      };
      writer.competitors.push({
        name: 'Approved',
        url: 'https://approved.example',
        source: 'discovered',
        status: 'active',
        regions: ['DE'],
      });
      const client = createCapturingClient({
        brands: [
          { data: historicalRow(null, 'pending', ['DE']), error: null },
          { data: { ...writer, updated_at: '2026-10-12T10:00:00Z' }, error: null },
          { data: { ...writer, updated_at: '2026-10-12T10:00:01Z' }, error: null },
          { data: historicalRow(null), error: null },
        ],
        competitors: {
          data: [{ ...writer.competitors[0], regions: [] }], error: null,
        },
      });
      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: configuration(),
        postgrestClient: client,
      });
      expect(result.region).to.deep.equal(['US']);
      expect(client.capturedCalls.update.find((call) => call.table === 'brands').row.regions)
        .to.deep.equal(['US']);
      keys.filter((key) => key !== 'competitors').forEach((key) => {
        expect(result[key][0].regions, key).to.deep.equal(['US']);
      });
      expect(result.competitors.map((entry) => entry.regions)).to.deep.equal([['US'], ['DE']]);
      expect(result.updatedAt).to.equal('2026-10-12T10:00:01Z');
      expect(result.competitors.map((entry) => entry.name)).to.deep.equal(['Rival', 'Approved']);
      client.capturedCalls.upsert.forEach((call) => {
        call.row.forEach((row) => expect(row.regions).to.deep.equal(['US']));
      });
      expect(client.capturedCalls.upsert.filter((call) => call.table === 'competitors'))
        .to.deep.equal([]);
      expect(client.capturedCalls.select.filter((call) => call.table === 'brands')).to.have.length(3);
    });

    it('merges child-only replica reads while retaining authoritative PATCH fields', async () => {
      const writer = historicalRow();
      writer.competitors[0].regions = ['DE'];
      const replica = historicalRow(null);
      replica.competitors = [];
      replica.regions = ['CA'];
      replica.updated_at = '2026-01-01T00:00:00Z';
      const client = createCapturingClient({
        brands: [
          { data: historicalRow(), error: null },
          { data: writer, error: null },
          { data: replica, error: null },
        ],
      });
      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandAliases: [{ name: 'New Alias', regions: ['GB'] }] },
        postgrestClient: client,
      });
      expect(result.brandAliases).to.deep.equal([{ name: 'New Alias', regions: ['GB'] }]);
      expect(result.region).to.deep.equal(['US']);
      expect(result.competitors).to.deep.equal([]);
      expect(result.socialAccounts[0].regions).to.deep.equal(['US']);
      expect(result.semrushSubWorkspaceId).to.equal('workspace');
      expect(result.updatedAt).to.equal(writer.updated_at);
      expect(client.capturedCalls.select.filter((call) => call.table === 'brands')).to.have.length(3);
    });

    for (const value of [undefined, null]) {
      it(`preserves all ${value === null ? 'null' : 'omitted'} child collections on bound upsert`, async () => {
        const client = createCapturingClient({
          brands: { data: historicalRow('workspace', 'pending'), error: null },
        });
        const brand = { name: 'TestBrand', status: 'pending' };
        if (value === null) {
          keys.forEach((key) => {
            brand[key] = null;
          });
        }
        const result = await upsertBrand({
          organizationId: ORG_ID, brand, postgrestClient: client,
        });
        expectStoredRegions(result);
        keys.forEach((key) => expect(result[key], key).to.have.length(1));
        expect(client.capturedCalls.upsert).to.deep.equal([]);
        expect(client.capturedCalls.delete).to.deep.equal([]);
        expect(client.capturedCalls.rpc[0].args.p_metadata.regions).to.deep.equal([]);
      });

      it(`preserves all ${value === null ? 'null' : 'omitted'} child collections on metadata PATCH`, async () => {
        const client = createCapturingClient({
          brands: { data: historicalRow(), error: null },
        });
        const updates = { description: 'Metadata only' };
        if (value === null) {
          keys.forEach((key) => {
            updates[key] = null;
          });
        }
        const result = await updateBrand({
          organizationId: ORG_ID, brandId: BRAND_ID, updates, postgrestClient: client,
        });
        expectStoredRegions(result);
        keys.forEach((key) => expect(result[key], key).to.have.length(1));
        expect(client.capturedCalls.upsert).to.deep.equal([]);
        expect(client.capturedCalls.delete).to.deep.equal([]);
        expect(client.capturedCalls.update[0].row).not.to.have.property('regions');
      });
    }

    it('fails closed when the metadata PATCH binding read fails', async () => {
      const log = { error: sinon.spy() };
      const client = createCapturingClient({
        brands: { data: null, error: { message: 'read unavailable' } },
      });
      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { description: 'Metadata only' },
        postgrestClient: client,
        log,
      })).to.be.rejectedWith(/^Failed to read current brand state$/);
      expect(log.error).to.have.been.calledOnceWithExactly('Failed to read current brand state', {
        organizationId: ORG_ID, brandId: BRAND_ID, error: { message: 'read unavailable' },
      });
      expect(client.capturedCalls.update).to.deep.equal([]);
    });

    for (const operation of ['upsert', 'patch']) {
      it(`rejects ${operation} when both writer binding attempts miss`, async () => {
        const client = createCapturingClient({
          brands: [
            { data: historicalRow(null, 'pending'), error: null },
            { data: null, error: null },
          ],
        });
        const request = operation === 'upsert'
          ? upsertBrand({
            organizationId: ORG_ID,
            brand: { ...configuration(), status: 'pending' },
            postgrestClient: client,
          })
          : updateBrand({
            organizationId: ORG_ID,
            brandId: BRAND_ID,
            updates: configuration(),
            postgrestClient: client,
          });
        await expect(request).to.be.rejectedWith(
          operation === 'upsert' ? 'reload the current brand' : 'reload and reapply',
        );
        if (operation === 'upsert') {
          expect(client.capturedCalls.rpc).to.have.length(1);
          expect(client.capturedCalls.rpc[0].args.p_expected_updated_at)
            .to.equal(historicalRow(null, 'pending').updated_at);
        } else {
          expect(client.capturedCalls.is).to.deep.include({
            table: 'brands', col: 'semrush_sub_workspace_id', val: null,
          });
        }
        expect(client.capturedCalls.upsert).to.deep.equal([]);
        expect(client.capturedCalls.delete).to.deep.equal([]);
        const metadata = operation === 'upsert'
          ? client.capturedCalls.rpc[0].args.p_metadata
          : client.capturedCalls.update[0].row;
        expect(metadata).to.not.have.property('semrush_sub_workspace_id');
      });
    }

    it('preserves specialized bound alias, competitor and URL-source reads', async () => {
      const client = createCapturingClient({
        brands: { data: historicalRow(''), error: null },
        brand_aliases: {
          data: historicalRow().brand_aliases.map((row) => ({
            ...row, brand: { semrush_sub_workspace_id: '' },
          })),
          error: null,
        },
        competitors: {
          data: historicalRow().competitors.map((row) => ({
            ...row, brand: { semrush_sub_workspace_id: '' },
          })),
          error: null,
        },
      });
      const aliases = await getBrandAliases(BRAND_ID, client);
      const competitors = await getBrandCompetitors(BRAND_ID, client);
      const sources = await getBrandUrlSources(BRAND_ID, client);
      const collections = [aliases, competitors, sources.socialAccounts, sources.earnedContent];
      collections.forEach((collection) => {
        expect(collection).to.have.length(1);
        expect(collection[0].regions).to.deep.equal(['US']);
      });
      expect(sources).to.have.all.keys('urls', 'socialAccounts', 'earnedContent');
      expect(client.capturedCalls.update).to.deep.equal([]);
    });

    for (const [table, setter, key] of [
      ['brand_social_accounts', setBrandSocialStatus, 'https://social.example/brand'],
      ['competitors', setBrandCompetitorStatus, 'Rival'],
      ['brand_associated_brands', setBrandAssociatedBrandStatus, 'Related'],
    ]) {
      it(`preserves reviewed ${table} geography when activation wins before its write`, async () => {
        let binding = null;
        let activated = false;
        const writes = [];
        const candidateQueries = [];
        const candidate = {
          id: 'candidate',
          name: key,
          url: table === 'competitors' ? 'https://rival.example' : key,
          regions: ['US'],
          source: 'discovered',
          status: 'pending',
        };
        const model = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
        const client = {
          rpc: sinon.stub().callsFake((name, args) => {
            expect(name).to.equal('wrpc_write_brand_primary_binding');
            expect(args.p_organization_id).to.equal(ORG_ID);
            binding = args.p_metadata.semrush_sub_workspace_id;
            return createChainableQuery({
              data: { semrush_sub_workspace_id: binding, updated_at: '2026-01-02' },
              error: null,
            });
          }),
          from(selectedTable) {
            let patch;
            const query = {
              update(row) {
                patch = row;
                writes.push({ table: selectedTable, row });
                return query;
              },
              eq: sinon.stub().returnsThis(),
              neq: sinon.stub().returnsThis(),
              or: sinon.stub().returnsThis(),
              in: sinon.stub().returnsThis(),
              select: sinon.stub().returnsThis(),
              single: sinon.stub().returnsThis(),
              maybeSingle: sinon.stub().returnsThis(),
              then(resolve, reject) {
                const execute = async () => {
                  if (selectedTable === 'brands') {
                    if (patch) {
                      binding = patch.semrush_sub_workspace_id;
                    }
                    return {
                      data: {
                        semrush_sub_workspace_id: binding,
                        updated_at: '2026-01-01',
                        site_id: PRODUCT_SITE_ID,
                        status: 'pending',
                      },
                      error: null,
                    };
                  }
                  if (!activated) {
                    activated = true;
                    await persistSemrushBrandBinding(model, 'workspace', client, {
                      organizationId: ORG_ID,
                    });
                  }
                  Object.assign(candidate, patch);
                  return {
                    data: { ...candidate, brand: { semrush_sub_workspace_id: binding } },
                    error: null,
                  };
                };
                return execute().then(resolve, reject);
              },
            };
            if (selectedTable === table) {
              candidateQueries.push(query);
            }
            return query;
          },
        };
        const result = await setter(BRAND_ID, key, 'active', client, 'reviewer');
        expect(model.setSemrushSubWorkspaceId).to.have.been.calledOnceWith('workspace');
        expect(candidate.regions).to.deep.equal(['US']);
        expect(result.regions).to.deep.equal(['US']);
        expect(writes.filter((write) => write.table === table)).to.deep.equal([
          { table, row: { status: 'active', updated_by: 'reviewer' } },
        ]);
        candidateQueries.forEach((query) => {
          expect(query.eq).to.have.been.calledWithExactly('brand_id', BRAND_ID);
          expect(query.eq).to.have.been.calledWithExactly(
            table === 'brand_social_accounts' ? 'url' : 'name',
            key,
          );
          expect(query.neq).to.have.been.calledOnceWithExactly('source', 'customer');
          expect(query.in).to.have.been.calledOnceWithExactly('status', ['pending', 'active', 'ignored']);
        });
      });

      it(`changes only review status for the bound ${table} row`, async () => {
        const candidate = {
          id: 'candidate',
          name: key,
          url: table === 'competitors' ? 'https://rival.example' : key,
          regions: ['US'],
          source: 'discovered',
          status: 'active',
        };
        const client = createCapturingClient({
          [table]: { data: candidate, error: null },
        });
        const result = await setter(BRAND_ID, key, 'active', client, 'reviewer');
        expect(result.regions).to.deep.equal(['US']);
        expect(client.capturedCalls.update).to.deep.equal([
          { table, row: { status: 'active', updated_by: 'reviewer' } },
        ]);
        expect(client.capturedCalls.eq).to.deep.include({ table, col: 'brand_id', val: BRAND_ID });
        expect(client.capturedCalls.neq).to.deep.include(
          { table, col: 'source', val: 'customer' },
        );
      });
    }

    it('reviews without needing the parent binding', async () => {
      const client = createCapturingClient({
        competitors: {
          data: {
            id: 'rival', name: 'Rival', url: 'https://rival.example', regions: ['US'],
          },
          error: null,
        },
      });
      const result = await setBrandCompetitorStatus(BRAND_ID, 'Rival', 'active', client, 'reviewer');
      expect(result.regions).to.deep.equal(['US']);
      expect(client.capturedCalls.update).to.have.length(1);
    });

    it('does not issue a region reconciliation write for a reviewed bound row', async () => {
      const client = createCapturingClient({
        competitors: {
          data: {
            id: 'rival', name: 'Rival', url: 'https://rival.example', regions: ['US'],
          },
          error: null,
        },
      });
      const result = await setBrandCompetitorStatus(BRAND_ID, 'Rival', 'active', client, 'reviewer');
      expect(result.regions).to.deep.equal(['US']);
      expect(client.capturedCalls.update).to.have.length(1);
    });

    it('persists activation binding without overwriting parent regions', async () => {
      const client = createCapturingClient({
        brands: {
          data: makeBrandRow({ semrush_sub_workspace_id: 'workspace', site_id: PRODUCT_SITE_ID }),
          error: null,
        },
      });
      const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
      await persistSemrushBrandBinding(brand, 'workspace', client, { organizationId: ORG_ID });
      expect(client.capturedCalls.update).to.be.empty;
      expect(client.capturedCalls.rpc[0]).to.deep.include({
        name: 'wrpc_write_brand_primary_binding',
      });
      expect(client.capturedCalls.rpc[0].args).to.include({
        p_organization_id: ORG_ID,
        p_brand_id: BRAND_ID,
        p_site_id: PRODUCT_SITE_ID,
        p_expected_updated_at: '2026-01-01',
        p_operation: 'update',
      });
      expect(client.capturedCalls.rpc[0].args.p_metadata).to.deep.equal({
        semrush_sub_workspace_id: 'workspace',
      });
      expect(brand.setSemrushSubWorkspaceId).to.have.been.calledOnceWith('workspace');
      expect(client.capturedCalls.eq).to.deep.include({
        table: 'brands', col: 'organization_id', val: ORG_ID,
      });
    });

    it('refuses to overwrite a pointer another writer bound, as a 409 (fence matched no row)', async () => {
      const client = createCapturingClient({
        brands: { data: makeBrandRow({ semrush_sub_workspace_id: 'other' }), error: null },
      });
      const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
      const err = await persistSemrushBrandBinding(brand, 'workspace', client, { organizationId: ORG_ID })
        .catch((e) => e);
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_binding_conflict');
      expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
    });

    it('fails closed without an organization and on a workspace id that could alter the filter', async () => {
      const client = createCapturingClient({ brands: { data: { semrush_sub_workspace_id: 'w' }, error: null } });
      const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
      await expect(persistSemrushBrandBinding(brand, 'workspace', client))
        .to.be.rejectedWith('Organization scope is required');
      await expect(persistSemrushBrandBinding(brand, 'w),id.not.is.null,(x', client, { organizationId: ORG_ID }))
        .to.be.rejectedWith('unexpected shape');
      expect(client.capturedCalls.update).to.be.empty;
    });

    it('does not change the in-memory binding when the activation write fails', async () => {
      const client = createCapturingClient({
        brands: { data: makeBrandRow({ site_id: PRODUCT_SITE_ID }), error: null },
        bindingWrite: { data: null, error: { code: 'PT503', message: 'write unavailable' } },
      });
      const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
      await expect(persistSemrushBrandBinding(brand, 'workspace', client, {
        organizationId: ORG_ID,
      }))
        .to.be.rejectedWith('Primary-site admission is temporarily unavailable.')
        .and.eventually.include({ status: 503, code: 'shared_site_admission_unavailable' });
      expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
    });

    [
      ['failed snapshot', { brands: { data: null, error: { message: 'private read detail' } } }],
      ['empty write result', { bindingWrite: { data: null, error: null } }],
      ['missing write version', {
        bindingWrite: { data: { semrush_sub_workspace_id: 'workspace' }, error: null },
      }],
      ['different write pointer', {
        bindingWrite: {
          data: { semrush_sub_workspace_id: 'sibling-workspace', updated_at: '2026-01-02' },
          error: null,
        },
      }],
    ].forEach(([description, responses]) => {
      it(`reports ${description} as unverified workspace persistence`, async () => {
        const client = createCapturingClient({
          brands: { data: makeBrandRow({ site_id: PRODUCT_SITE_ID }), error: null },
          ...responses,
        });
        const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
        const log = { warn: sinon.stub(), error: sinon.stub() };
        const error = await persistSemrushBrandBinding(brand, 'workspace', client, {
          organizationId: ORG_ID, log,
        }).catch((failure) => failure);
        expect(error).to.include({
          status: 503, code: 'shared_site_admission_unavailable', retryable: true,
        });
        expect(error.message).not.to.include('private read detail');
        expect(brand.setSemrushSubWorkspaceId).not.to.have.been.called;
        expect(log.error).to.have.been.calledOnce;
      });
    });

    it('reports an authoritative missing brand as 404 without attempting a pointer write', async () => {
      const client = createCapturingClient({ brands: { data: null, error: null } });
      const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
      const error = await persistSemrushBrandBinding(brand, 'workspace', client, {
        organizationId: ORG_ID, log: { warn: sinon.stub(), error: sinon.stub() },
      }).catch((failure) => failure);
      expect(error).to.include({ status: 404, code: 'brand_not_found', retryable: false });
      expect(client.capturedCalls.rpc).to.be.empty;
      expect(brand.setSemrushSubWorkspaceId).not.to.have.been.called;
    });

    it('identifies snapshot failures separately from RPC failures in internal diagnostics', async () => {
      const client = createCapturingClient({
        brands: { data: null, error: { code: '08006', message: 'private read detail' } },
      });
      const brand = { getId: () => BRAND_ID };
      const log = { warn: sinon.stub(), error: sinon.stub() };
      const error = await persistSemrushBrandBinding(brand, 'workspace', client, {
        organizationId: ORG_ID, log,
      }).catch((failure) => failure);
      expect(error).to.include({ status: 503, retryable: true });
      expect(error.message).not.to.include('private read detail');
      expect(log.error.firstCall.args[0]).to.equal('[llmo-8301] workspace-binding snapshot unavailable');
    });

    [
      ['23514', 'chk_active_brand_has_site_id', 400, undefined],
      ['23505', 'brands_base_site_unique', 409, 'siteUrlTaken'],
      ['23505', 'uq_brands_semrush_sub_workspace_id', 409, 'semrush_workspace_id_conflict'],
    ].forEach(([code, constraint, status, publicCode]) => {
      it(`keeps deterministic pointer constraint ${constraint} non-retryable`, async () => {
        const client = createCapturingClient({
          brands: { data: makeBrandRow({ site_id: PRODUCT_SITE_ID }), error: null },
          bindingWrite: { data: null, error: { code, message: `violates "${constraint}"` } },
        });
        const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
        const error = await persistSemrushBrandBinding(brand, 'workspace', client, {
          organizationId: ORG_ID, log: { warn: sinon.stub(), error: sinon.stub() },
        }).catch((failure) => failure);
        expect(error.status).to.equal(status);
        expect(error.code).to.equal(publicCode);
        expect(error.retryable).not.to.equal(true);
        expect(error.message).not.to.include(constraint);
        expect(brand.setSemrushSubWorkspaceId).not.to.have.been.called;
      });
    });

    it('treats absent organization scope as a caller failure without touching storage', async () => {
      const client = { from: sinon.stub(), rpc: sinon.stub() };
      const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
      const error = await persistSemrushBrandBinding(brand, 'workspace', client)
        .catch((failure) => failure);
      expect(error).to.be.instanceOf(ErrorWithStatusCode);
      expect(error).to.have.property('status', 500);
      expect(error).not.to.have.property('code', 'shared_site_admission_unavailable');
      expect(client.from).not.to.have.been.called;
      expect(client.rpc).not.to.have.been.called;
    });

    it('keeps the organization identifier out of public primary-site mismatch messages', async () => {
      const client = createCapturingClient({
        brands: { data: null, error: null },
        sites: { data: null, error: null },
      });
      const error = await assertPrimarySiteAvailable({
        organizationId: ORG_ID,
        brandName: 'Candidate',
        siteId: PRODUCT_SITE_ID,
        postgrestClient: client,
        log: { warn: sinon.stub(), error: sinon.stub() },
      }).catch((failure) => failure);
      expect(error).to.include({ status: 409, code: 'brand_site_org_mismatch' });
      expect(error.message).not.to.include(ORG_ID);
    });

    ['23505', '23514'].forEach((code) => {
      it(`keeps workspace-binding ${code} diagnostics out of the error message`, async () => {
        const cause = { code, message: 'private constraint detail' };
        const client = createCapturingClient({
          brands: { data: makeBrandRow({ site_id: PRODUCT_SITE_ID }), error: null },
          bindingWrite: { data: null, error: cause },
        });
        const brand = { getId: () => BRAND_ID, setSemrushSubWorkspaceId: sinon.spy() };
        const error = await persistSemrushBrandBinding(brand, 'workspace', client, {
          organizationId: ORG_ID,
        }).catch((failure) => failure);
        expect(error).to.be.instanceOf(Error);
        expect(error).to.include({
          status: 503, code: 'shared_site_admission_unavailable', retryable: true,
        });
        expect(error.message).not.to.include('private constraint detail');
        expect(error).not.to.have.property('cause');
        expect(brand.setSemrushSubWorkspaceId).to.not.have.been.called;
      });
    });
  });

  describe('normalizeBrandName (LLMO-7284)', () => {
    it('collapses whitespace and case-folds', () => {
      expect(normalizeBrandName('Acme  Inc')).to.equal('acme inc');
      expect(normalizeBrandName('  ACME\tInc\n')).to.equal('acme inc');
      expect(normalizeBrandName('acme inc')).to.equal('acme inc');
    });

    it('treats nullish as empty string', () => {
      expect(normalizeBrandName(null)).to.equal('');
      expect(normalizeBrandName(undefined)).to.equal('');
    });
  });

  describe('assertNoDuplicateActiveBrandName (LLMO-7284 AC13)', () => {
    // A postgrest client whose brands query resolves to `result`, capturing the
    // filters applied so we can assert the query is scoped to active brands.
    function clientReturning(result) {
      const eqCalls = [];
      const neqCalls = [];
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().callsFake((col, val) => {
          eqCalls.push([col, val]);
          return query;
        }),
        neq: sinon.stub().callsFake((col, val) => {
          neqCalls.push([col, val]);
          return query;
        }),
        limit: sinon.stub().returnsThis(),
        then: (resolve) => resolve(result),
      };
      return {
        from: sinon.stub().returns(query),
        capturedEq: eqCalls,
        capturedNeq: neqCalls,
      };
    }

    it('passes when no active brand shares the normalized name', async () => {
      const client = clientReturning({ data: [{ id: 'b1', name: 'Other Brand' }], error: null });
      await assertNoDuplicateActiveBrandName({
        postgrestClient: client, organizationId: ORG_ID, name: 'Acme Inc',
      });
      // scoped to the org's ACTIVE brands
      expect(client.capturedEq).to.deep.include(['organization_id', ORG_ID]);
      expect(client.capturedEq).to.deep.include(['status', 'active']);
    });

    it('throws 409 brand_duplicate_active_name on a whitespace/case variant', async () => {
      const client = clientReturning({ data: [{ id: 'b1', name: 'acme  inc' }], error: null });
      const err = await assertNoDuplicateActiveBrandName({
        postgrestClient: client, organizationId: ORG_ID, name: 'Acme Inc',
      }).catch((e) => e);
      expect(err).to.be.an('error');
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_duplicate_active_name');
      expect(err.message).to.contain('acme  inc');
    });

    it('excludes the brand being written from its own duplicate check', async () => {
      const client = clientReturning({ data: [], error: null });
      await assertNoDuplicateActiveBrandName({
        postgrestClient: client, organizationId: ORG_ID, name: 'Acme Inc', excludeBrandId: BRAND_ID,
      });
      expect(client.capturedNeq).to.deep.include(['id', BRAND_ID]);
    });

    it('skips the check for an empty/whitespace-only name (never queries)', async () => {
      const client = clientReturning({ data: [], error: null });
      await assertNoDuplicateActiveBrandName({
        postgrestClient: client, organizationId: ORG_ID, name: '   ',
      });
      expect(client.from).to.have.callCount(0);
    });

    it('fails closed on a lookup error', async () => {
      const client = clientReturning({ data: null, error: { message: 'boom' } });
      await expect(assertNoDuplicateActiveBrandName({
        postgrestClient: client, organizationId: ORG_ID, name: 'Acme Inc',
      })).to.be.rejectedWith('Failed to check for a duplicate active brand named "Acme Inc": boom');
    });

    it('fails closed when the scan returns a full page (possible truncation)', async () => {
      // A full 1000-row page (none of which collide) means the scan may be truncated,
      // so uniqueness cannot be proven — the guard must reject rather than fail open.
      const fullPage = Array.from({ length: 1000 }, (_, i) => ({ id: `b${i}`, name: `Brand ${i}` }));
      const client = clientReturning({ data: fullPage, error: null });
      await expect(assertNoDuplicateActiveBrandName({
        postgrestClient: client, organizationId: ORG_ID, name: 'Acme Inc',
      })).to.be.rejectedWith(/returned the full 1000-row cap.*uniqueness cannot be verified/);
    });

    it('logs a warning when it blocks a duplicate', async () => {
      const client = clientReturning({ data: [{ id: 'b1', name: 'acme  inc' }], error: null });
      const log = { warn: sinon.stub() };
      await assertNoDuplicateActiveBrandName({
        postgrestClient: client, organizationId: ORG_ID, name: 'Acme Inc', log,
      }).catch(() => {});
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[0]).to.contain('blocked a duplicate active brand');
    });
  });

  describe('upsertBrand', () => {
    it('does not readmit an unchanged binding when a metadata caller supplies another workspace', async () => {
      const current = makeBrandRow({
        site_id: PRODUCT_SITE_ID, semrush_sub_workspace_id: 'saved-workspace',
      });
      const client = createCapturingClient({
        brands: [{ data: current, error: null }, { data: current, error: null }],
      });
      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', status: 'active' },
        semrushSubWorkspaceId: 'ignored-workspace',
        postgrestClient: client,
      });
      expect(result.semrushSubWorkspaceId).to.equal('saved-workspace');
      expect(client.capturedCalls.rpc).to.have.lengthOf(1);
      expect(client.capturedCalls.rpc[0].args.p_metadata)
        .to.not.have.property('semrush_sub_workspace_id');
      expect(client.capturedCalls.select.filter((call) => call.table === 'brands'))
        .to.have.lengthOf(2);
      expect(client.capturedCalls.eq.filter((call) => call.col === 'site_id')).to.be.empty;
    });

    it('persists a first workspace with supplied regions under the saved identity', async () => {
      const client = createCapturingClient({
        brands: [
          {
            data: {
              id: BRAND_ID,
              site_id: PRODUCT_SITE_ID,
              status: 'active',
              semrush_sub_workspace_id: null,
            },
            error: null,
          },
          {
            data: makeBrandRow({
              semrush_sub_workspace_id: 'first-workspace', regions: ['US'],
            }),
            error: null,
          },
        ],
      });
      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', region: ['US'], brandAliases: [{ name: 'Alias', regions: ['US'] }] },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'first-workspace',
        expectedSemrushSubWorkspaceId: null,
        postgrestClient: client,
      });
      const writes = client.capturedCalls.rpc;
      expect(writes).to.have.lengthOf(1);
      expect(writes[0].args.p_metadata).to.include({ semrush_sub_workspace_id: 'first-workspace' });
      expect(writes[0].args.p_metadata).to.not.have.property('id');
      expect(writes[0].args.p_brand_id).to.equal(BRAND_ID);
      expect(writes[0].args.p_metadata.regions).to.deep.equal(['US']);
      expect(writes[0].args.p_status).to.equal('active');
      expect(result.semrushSubWorkspaceId).to.equal('first-workspace');
      expect(result.brandAliases[0].regions).to.deep.equal(['US']);
    });

    it('never retries a first workspace against a concurrently claimed binding', async () => {
      const client = createCapturingClient({
        brands: [
          {
            data: {
              id: BRAND_ID,
              site_id: PRODUCT_SITE_ID,
              status: 'active',
              semrush_sub_workspace_id: null,
            },
            error: null,
          },
          { data: null, error: null },
          { data: makeBrandRow({ semrush_sub_workspace_id: 'concurrent-workspace' }), error: null },
        ],
      });
      const onParentWritten = sinon.spy();
      const error = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandAliases: [{ name: 'Alias' }] },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'first-workspace',
        postgrestClient: client,
        onParentWritten,
      }).catch((err) => err);
      expect(error).to.include({ status: 409, code: 'brand_stale_write' });
      expect(onParentWritten).not.to.have.been.called;
      expect(client.capturedCalls.rpc).to.have.lengthOf(1);
      expect(client.capturedCalls.not).to.be.empty;
      expect(client.capturedCalls.insert).to.be.empty;
      expect(client.capturedCalls.delete).to.be.empty;
      expect(client.capturedCalls.upsert).to.be.empty;
    });

    [
      {
        label: 'a different workspace claimed during provisioning',
        row: { semrush_sub_workspace_id: 'concurrent-workspace' },
        expected: null,
        code: 'brand_stale_write',
      },
      {
        label: 'a different allocated workspace from an unchanged saved binding',
        row: { semrush_sub_workspace_id: 'saved-workspace' },
        expected: 'saved-workspace',
        code: 'brand_stale_write',
      },
      {
        label: 'the provisioned identity being soft-deleted',
        row: { status: 'deleted', semrush_sub_workspace_id: null },
        expected: null,
        code: 'brand_stale_write',
      },
      {
        label: 'a saved workspace being removed during provisioning',
        row: { semrush_sub_workspace_id: null },
        expected: 'saved-workspace',
        code: 'brand_stale_write',
      },
      {
        label: 'a different same-name identity before its binding mismatch',
        row: { id: 'different-brand', semrush_sub_workspace_id: 'concurrent-workspace' },
        expected: null,
        code: 'brand_name_conflict',
      },
    ].forEach(({
      label, row, expected, code,
    }) => {
      it(`rejects ${label} before any write`, async () => {
        const client = createCapturingClient({
          brands: { data: makeBrandRow(row), error: null },
        });
        const error = await upsertBrand({
          organizationId: ORG_ID,
          brand: { name: 'Test', status: 'active' },
          forceBrandId: BRAND_ID,
          semrushSubWorkspaceId: 'first-workspace',
          expectedSemrushSubWorkspaceId: expected,
          postgrestClient: client,
        }).catch((err) => err);
        expect(error).to.include({ status: 409, code });
        for (const method of ['update', 'insert', 'upsert', 'delete']) {
          expect(client.capturedCalls[method]).to.be.empty;
        }
      });
    });

    it('confirms a converged workspace without overwriting or retrying its binding', async () => {
      const current = makeBrandRow({
        site_id: PRODUCT_SITE_ID, semrush_sub_workspace_id: 'first-workspace',
      });
      const client = createCapturingClient({
        brands: [{ data: current, error: null }, { data: current, error: null }],
      });
      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', status: 'active' },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'first-workspace',
        expectedSemrushSubWorkspaceId: null,
        postgrestClient: client,
      });
      expect(result.semrushSubWorkspaceId).to.equal('first-workspace');
      expect(client.capturedCalls.rpc).to.have.lengthOf(1);
      expect(client.capturedCalls.rpc[0].args.p_metadata)
        .to.not.have.property('semrush_sub_workspace_id');
      expect(client.capturedCalls.rpc[0].args.p_expected_updated_at).to.equal(current.updated_at);
      expect(client.capturedCalls.not).to.be.empty;
    });

    it('does not retry a converged workspace after its exact writer fence misses', async () => {
      const current = makeBrandRow({
        site_id: PRODUCT_SITE_ID, semrush_sub_workspace_id: 'first-workspace',
      });
      const client = createCapturingClient({
        brands: [{ data: current, error: null }, { data: null, error: null }],
      });
      const error = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', status: 'active' },
        forceBrandId: BRAND_ID,
        semrushSubWorkspaceId: 'first-workspace',
        expectedSemrushSubWorkspaceId: null,
        postgrestClient: client,
      }).catch((err) => err);
      expect(error).to.include({ status: 409, code: 'brand_stale_write' });
      expect(client.capturedCalls.rpc).to.have.lengthOf(1);
      expect(client.capturedCalls.rpc[0].args.p_expected_updated_at).to.equal(current.updated_at);
      expect(client.capturedCalls.not).to.be.empty;
      expect(client.capturedCalls.upsert).to.be.empty;
    });

    for (const binding of [null, 'workspace']) {
      it(`keeps a Slack draft pending during enrichment (binding=${binding})`, async () => {
        const preservationLog = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
        const client = createCapturingClient({
          brands: [
            {
              data: {
                id: BRAND_ID,
                site_id: PRODUCT_SITE_ID,
                status: 'pending',
                created_by: 'llmo-slack-onboarding',
                semrush_sub_workspace_id: binding,
              },
              error: null,
            },
            {
              data: makeBrandRow({
                status: 'pending',
                regions: ['US'],
                semrush_sub_workspace_id: binding,
              }),
              error: null,
            },
          ],
        });
        const result = await upsertBrand({
          organizationId: ORG_ID,
          brand: {
            name: 'Test',
            status: 'active',
            region: ['US'],
            brandAliases: [{ name: 'Slack alias', regions: ['US'] }],
          },
          postgrestClient: client,
          log: preservationLog,
        });
        const { args } = client.capturedCalls.rpc[0];
        expect(args.p_status).to.equal('pending');
        expect(args.p_metadata).not.to.have.property('created_by');
        expect(args.p_metadata.regions).to.deep.equal(['US']);
        expect(result.status).to.equal('pending');
        expect(result.region).to.deep.equal(['US']);
        expect(result.brandAliases).to.deep.equal([
          { name: 'Slack alias', regions: ['US'] },
        ]);
        expect(preservationLog.info).to.have.been.calledWith(
          '[llmo-8295] Preserving pending Slack onboarding draft during enrichment',
        );
        const identityRead = client.capturedCalls.select.find((call) => call.table === 'brands');
        expect(identityRead.columns.split(',').map((column) => column.trim()))
          .to.include('created_by');
      });
    }

    for (const existing of [null, { id: BRAND_ID, status: 'pending' }]) {
      it(`stamps Slack creation provenance only for a new brand (existing=${!!existing})`, async () => {
        const client = createCapturingClient({
          brands: [
            { data: existing, error: null },
            { data: { id: BRAND_ID }, error: null },
            { data: makeBrandRow({ created_by: 'llmo-slack-onboarding' }), error: null },
          ],
        });
        await upsertBrand({
          organizationId: ORG_ID,
          brand: { name: 'Test', status: 'pending' },
          createdBy: 'llmo-slack-onboarding',
          postgrestClient: client,
        });
        const row = client.capturedCalls.rpc[0].args.p_metadata;
        if (existing) {
          expect(row).not.to.have.property('created_by');
        } else {
          expect(row.created_by).to.equal('llmo-slack-onboarding');
        }
      });
    }

    it('rejects enrichment of an activated Slack draft when the replica still shows pending', async () => {
      const client = createCapturingClient({
        brands: [
          {
            data: {
              id: BRAND_ID,
              site_id: PRODUCT_SITE_ID,
              status: 'pending',
              created_by: 'llmo-slack-onboarding',
              semrush_sub_workspace_id: 'workspace',
            },
            error: null,
          },
          { data: null, error: null },
          { data: null, error: null },
        ],
      });
      const error = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', status: 'active', brandAliases: [{ name: 'New alias' }] },
        postgrestClient: client,
      }).catch((e) => e);

      expect(error).to.be.instanceOf(Error);
      expect(error.status).to.equal(409);
      expect(error.code).to.equal('brand_stale_write');
      expect(client.capturedCalls.rpc).to.have.length(1);
      expect(client.capturedCalls.rpc[0].args.p_status).to.equal('pending');
      expect(client.capturedCalls.insert).to.deep.equal([]);
      expect(client.capturedCalls.delete).to.deep.equal([]);
    });

    it('throws when postgrestClient is missing', async () => {
      await expect(upsertBrand({
        organizationId: ORG_ID, brand: { name: 'Test' }, postgrestClient: null,
      })).to.be.rejectedWith('PostgREST client is required');
    });

    it('throws when brand name is missing', async () => {
      await expect(upsertBrand({
        organizationId: ORG_ID, brand: {}, postgrestClient: { from: () => {} },
      })).to.be.rejectedWith('Brand name is required');
    });

    it('throws when brand guidance input has the wrong type', async () => {
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandContext: ['wrong'] },
        postgrestClient: createTableMockClient({
          brands: { data: null, error: null },
        }),
      })).to.be.rejectedWith('brandContext must be a string or null');
    });

    it('throws when brands upsert fails', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: null, error: null }, // existing lookup OK (no brand)
          { data: null, error: { message: 'upsert failed' } }, // upsert fails
        ],
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' },
        postgrestClient,
      })).to.be.rejectedWith('Primary-site admission is temporarily unavailable.')
        .and.eventually.include({ status: 503, code: 'shared_site_admission_unavailable' });
    });

    it('throws 409 when baseSiteId violates unique constraint on upsert', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: null, error: null }, // existing lookup OK (no brand)
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: null, error: { code: '23505', message: 'brands_base_site_unique' } }, // upsert 409
        ],
        sites: { data: { id: 'some-site-id' }, error: null }, // site belongs to org
      });

      const err = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'some-site-id' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.message).to.equal('This site is already the primary URL for another brand');
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('siteUrlTaken');
    });

    it('rejects an active create colliding with an existing active brand normalized name (LLMO-7284 AC13)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: null, error: null }, // existing exact-name lookup: none
          { data: [{ id: 'other-brand', name: 'acme  inc' }], error: null }, // active-duplicate scan -> match
        ],
        sites: { data: { id: 'site-1' }, error: null },
      });

      const err = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Acme Inc', status: 'active', baseSiteId: 'site-1' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_duplicate_active_name');
    });

    it('does NOT re-check an already-active brand re-saved by its own exact name, even in an org with a normalized twin (LLMO-7284 AC13)', async () => {
      // No active-duplicate scan slot is provided on purpose: the guard MUST be
      // skipped for an already-active re-save (name is the upsert key and cannot
      // change here, so no NET-NEW active identity is introduced). This prevents a
      // verbatim re-onboard from 409ing in an org that already holds a pre-existing
      // normalized twin (the dirty data the reconcile report surfaces).
      const client = createCapturingClient({
        brands: [
          { data: { id: BRAND_ID, site_id: 'site-1', status: 'active' }, error: null }, // existing (active)
          { data: { id: BRAND_ID, name: 'Acme Inc' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Acme Inc', status: 'active', site_id: 'site-1' }), error: null }, // getBrandById
        ],
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Acme Inc', status: 'active' },
        postgrestClient: client,
      });

      expect(result).to.not.be.null;
    });

    it('does not downgrade active brand to pending when re-upserting without baseSiteId', async () => {
      const fullBrandRow = makeBrandRow({ name: 'Test', status: 'active', site_id: 'existing-site-id' });

      const postgrestClient = createTableMockClient({
        brands: [
          // existing brand lookup — row already has site_id
          { data: { site_id: 'existing-site-id' }, error: null },
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          // upsert result
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          // getBrandById result
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' }, // no baseSiteId
        postgrestClient,
      });

      expect(result.status).to.equal('active');
    });

    it('sets site_id in upsert row when baseSiteId is provided', async () => {
      const fullBrandRow = makeBrandRow({ name: 'Test', site_id: 'site-uuid' });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: fullBrandRow, error: null },
        ],
        sites: { data: { id: 'site-uuid' }, error: null }, // site belongs to org
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'site-uuid' },
        postgrestClient,
      });

      expect(result).to.include({ id: BRAND_ID, name: 'Test' });
    });

    it('writes site_id on the upsert row when the brand has no persisted site_id', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null }, // no existing brand
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test', site_id: 'new-site' }), error: null },
        ],
        sites: { data: { id: 'new-site' }, error: null }, // site belongs to org
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'new-site' },
        postgrestClient: client,
      });

      const { args } = client.capturedCalls.rpc[0];
      expect(args.p_site_id).to.equal('new-site');
    });

    it('forces the brand id and binds the sub-workspace on the insert row (serenity-first create)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null }, // no existing brand
          { data: { id: 'forced-id', name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' },
        postgrestClient: client,
        forceBrandId: 'forced-id',
        semrushSubWorkspaceId: 'ws-9999',
      });

      const { args } = client.capturedCalls.rpc[0];
      expect(args.p_brand_id).to.equal('forced-id');
      expect(args.p_metadata.semrush_sub_workspace_id).to.equal('ws-9999');
    });

    it('rejects an upsert snapshot admitted before its by-name row existed', async () => {
      const client = createCapturingClient({
        brands: { data: makeBrandRow({ name: 'Test', status: 'pending' }), error: null },
      });
      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', status: 'pending' },
        admission: { expected_updated_at: null, qualification_revision: null },
        postgrestClient: client,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
      expect(client.capturedCalls.rpc).to.be.empty;
    });

    it('rejects a binding update admitted before its target row existed', async () => {
      const client = createCapturingClient({
        brands: { data: makeBrandRow({ name: 'Test', status: 'pending' }), error: null },
      });
      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { status: 'pending' },
        admission: { expected_updated_at: null, qualification_revision: null },
        postgrestClient: client,
      })).to.be.rejected.and.eventually.include({ status: 409, code: 'brand_stale_write' });
      expect(client.capturedCalls.rpc).to.be.empty;
    });

    it('filters actual binding and future keys at the ordinary metadata boundary', () => {
      expect(brandsStorage.ordinaryBindingMetadata({
        name: 'Test',
        description: null,
        site_id: PRODUCT_SITE_ID,
        status: 'active',
        updated_at: 'private-version',
        semrush_provisioning_status: 'ready',
        future_column: 'private-value',
      })).to.deep.equal({ name: 'Test', description: null });
    });

    it('preserves all thirteen ordinary metadata fields and explicit NULL clears', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: makeBrandRow({ status: 'pending' }), error: null },
        ],
      });
      await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          status: 'pending',
          origin: 'human',
          description: 'description',
          vertical: 'vertical',
          region: ['US'],
          brandContext: null,
          brandContextStatus: 'active',
          mentionSentimentGuidance: 'guidance',
          businessGoals: 'goals',
          unknown: 'forbidden',
          updated_at: 'forbidden',
          semrush_provisioning_status: 'ready',
        },
        createdBy: 'creator',
        semrushSubWorkspaceId: 'workspace',
        postgrestClient: client,
      });
      expect(client.capturedCalls.rpc[0].args.p_metadata).to.deep.equal({
        name: 'Test',
        origin: 'human',
        description: 'description',
        vertical: 'vertical',
        regions: ['US'],
        earned_sources: [],
        social: [],
        created_by: 'creator',
        semrush_sub_workspace_id: 'workspace',
        brand_context: null,
        brand_context_status: 'active',
        mention_sentiment_guidance: 'guidance',
        business_goals: 'goals',
      });
      const updateClient = createCapturingClient({
        brands: [
          { data: makeBrandRow({ status: 'pending', site_id: null }), error: null },
          { data: makeBrandRow({ status: 'pending', site_id: null }), error: null },
        ],
      });
      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          status: 'pending',
          description: null,
          brandContext: null,
          unknown: 'forbidden',
          createdBy: 'forbidden',
          semrush_provisioning_status: 'ready',
        },
        postgrestClient: updateClient,
      });
      expect(updateClient.capturedCalls.rpc[0].args.p_metadata).to.deep.equal({
        description: null,
        brand_context: null,
        brand_context_status: 'active',
        social: [],
        earned_sources: [],
      });
    });

    it('allocates a candidate UUID and omits workspace metadata for default create', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' },
        postgrestClient: client,
      });

      const { args } = client.capturedCalls.rpc[0];
      expect(args.p_brand_id).to.match(/^[0-9a-f-]{36}$/);
      expect(args.p_metadata).to.not.have.property('id');
      expect(args.p_metadata).to.not.have.property('semrush_sub_workspace_id');
    });

    it('downgrades to pending with a null site_id when only a semrush_sub_workspace_id is supplied (SITES-49449, no baseSiteId)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', status: 'active' }, // no baseSiteId
        postgrestClient: client,
        semrushSubWorkspaceId: 'ws-1',
      });

      const { args } = client.capturedCalls.rpc[0];
      // SITES-49449: semrush_sub_workspace_id is no longer a substitute anchor —
      // site_id is required for 'active', so this downgrades to 'pending' instead.
      expect(args.p_status).to.equal('pending');
      expect(args.p_metadata.semrush_sub_workspace_id).to.equal('ws-1');
      expect(args.p_site_id).to.equal(null);
    });

    it('writes site_id from baseSiteId on a semrush-anchored create (anchored by BOTH — LLMO-6405)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null }, // no existing brand
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
        sites: { data: { id: 'primary-site-id' }, error: null }, // site belongs to org
      });

      await upsertBrand({
        organizationId: ORG_ID,
        // LLMO-6405: a Semrush brand now also carries its primary site — the UI's
        // primary-URL step sends baseSiteId, so site_id is populated on every path.
        brand: { name: 'Test', status: 'active', baseSiteId: 'primary-site-id' },
        postgrestClient: client,
        semrushSubWorkspaceId: 'ws-1',
      });

      const { args } = client.capturedCalls.rpc[0];
      // The old anchoredBySemrush skip is removed — site_id IS written from
      // baseSiteId even when a sub-workspace anchors the brand.
      expect(args.p_site_id).to.equal('primary-site-id');
      expect(args.p_metadata.semrush_sub_workspace_id).to.equal('ws-1');
      expect(args.p_status).to.equal('active');
    });

    it('downgrades to pending when neither site_id nor semrush_sub_workspace_id anchors the brand', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', status: 'active' },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args.p_status).to.equal('pending');
    });

    it('normalizes brand guidance fields in upsert row', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          {
            data: makeBrandRow({
              name: 'Test',
              brand_context: 'Context text',
              mention_sentiment_guidance: null,
              business_goals: 'Win the modular sofa business',
            }),
            error: null,
          },
        ],
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          brandContext: '  Context text  ',
          mentionSentimentGuidance: '   ',
          businessGoals: '  Win the modular sofa business  ',
        },
        postgrestClient: client,
      });

      const { p_metadata: metadata } = client.capturedCalls.rpc[0].args;
      expect(metadata.brand_context).to.equal('Context text');
      expect(metadata.brand_context_status).to.equal('active');
      expect(metadata.mention_sentiment_guidance).to.equal(null);
      expect(metadata.business_goals).to.equal('Win the modular sofa business');
      expect(result.brandContext).to.equal('Context text');
      expect(result.mentionSentimentGuidance).to.equal(null);
      expect(result.businessGoals).to.equal('Win the modular sofa business');
    });

    it('omits brand guidance columns in upsert row when fields are omitted', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { site_id: 'existing-site' }, error: null },
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' },
        postgrestClient: client,
      });

      const { p_metadata: metadata } = client.capturedCalls.rpc[0].args;
      expect(metadata).to.not.have.property('brand_context');
      expect(metadata).to.not.have.property('mention_sentiment_guidance');
      expect(metadata).to.not.have.property('brand_context_status');
    });

    it('writes brand_context_status active on upsert, ignores an echoed pending and rejects unknown values', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { site_id: 'existing-site' }, error: null },
          { data: [], error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandContextStatus: 'active' },
        postgrestClient: client,
      });
      expect(client.capturedCalls.rpc[0].args.p_metadata.brand_context_status).to.equal('active');

      const echoClient = createCapturingClient({
        brands: [
          { data: { site_id: 'existing-site' }, error: null },
          { data: [], error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });
      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandContextStatus: 'pending' },
        postgrestClient: echoClient,
      });
      expect(echoClient.capturedCalls.rpc[0].args.p_metadata)
        .to.not.have.property('brand_context_status');

      const caught = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandContextStatus: 'draft' },
        postgrestClient: createCapturingClient({
          brands: [{ data: { site_id: 'existing-site' }, error: null }, { data: [], error: null }],
        }),
      }).catch((e) => e);
      expect(caught.status).to.equal(400);
      expect(caught.message).to.equal("brandContextStatus must be 'pending' or 'active'");
    });

    it('sets brand_context_status active on upsert only when brandContext changes (LLMO-9424)', async () => {
      const upsertRow = async (brand) => {
        const client = createCapturingClient({
          brands: [
            { data: { site_id: 'existing-site', brand_context: 'Draft' }, error: null },
            { data: [], error: null },
            { data: { id: BRAND_ID, name: 'Test' }, error: null },
            { data: makeBrandRow({ name: 'Test' }), error: null },
          ],
        });
        await upsertBrand({ organizationId: ORG_ID, brand, postgrestClient: client });
        // The fake answers any select, so pin that the identity read asks for the text.
        expect(client.capturedCalls.select[0].columns).to.match(/, brand_context$/);
        return client.capturedCalls.rpc[0].args.p_metadata;
      };
      expect((await upsertRow({ name: 'Test', brandContext: 'Mine', brandContextStatus: 'pending' })).brand_context_status)
        .to.equal('active');
      expect(await upsertRow({ name: 'Test', brandContext: 'Draft', brandContextStatus: 'pending' }))
        .to.not.have.property('brand_context_status');
    });

    it('sets brand_context_status active on upsert when brandContext is cleared', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { site_id: 'existing-site' }, error: null },
          { data: [], error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });
      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandContext: '  ', brandContextStatus: 'pending' },
        postgrestClient: client,
      });
      const { p_metadata: metadata } = client.capturedCalls.rpc[0].args;
      expect(metadata.brand_context).to.equal(null);
      expect(metadata.brand_context_status).to.equal('active');
    });

    it('rejects non-string brand guidance with a 400-tagged error', async () => {
      const client = createCapturingClient({
        brands: [{ data: null, error: null }],
      });

      let caught;
      try {
        await upsertBrand({
          organizationId: ORG_ID,
          brand: { name: 'Test', brandContext: { wrong: true } },
          postgrestClient: client,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).to.be.an('error');
      expect(caught.message).to.equal('brandContext must be a string or null');
      expect(caught.status).to.equal(400);
    });

    it('strips control/invisible/bidi chars from brand guidance while keeping printable text', async () => {
      // Good{U+202E bidi override}{U+200B zero-width}{NUL}{U+2028 line sep}text 🚀
      const dirty = `Good${String.fromCharCode(0x202E)}${String.fromCharCode(0x200B)}`
        + `${String.fromCharCode(0)}${String.fromCharCode(0x2028)}text 🚀`;
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          {
            data: makeBrandRow({ name: 'Test', brand_context: 'Goodtext 🚀' }),
            error: null,
          },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandContext: dirty },
        postgrestClient: client,
      });

      // Bidi/zero-width/control/line-separator removed; letters, space and emoji preserved.
      expect(client.capturedCalls.rpc[0].args.p_metadata.brand_context).to.equal('Goodtext 🚀');
    });

    it('rejects brand guidance longer than 4000 chars with a 400-tagged error', async () => {
      const client = createCapturingClient({
        brands: [{ data: null, error: null }],
      });

      let caught;
      try {
        await upsertBrand({
          organizationId: ORG_ID,
          brand: { name: 'Test', mentionSentimentGuidance: 'a'.repeat(4001) },
          postgrestClient: client,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).to.be.an('error');
      expect(caught.message).to.equal('mentionSentimentGuidance must be at most 4000 characters');
      expect(caught.status).to.equal(400);
    });

    it('does NOT overwrite an existing brand site_id and warns (LLMO-5556)', async () => {
      const log = { warn: sinon.stub(), info: sinon.stub(), error: sinon.stub() };
      const client = createCapturingClient({
        brands: [
          { data: { site_id: 'original-site' }, error: null }, // existing lookup
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test', site_id: 'original-site' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'different-site' },
        postgrestClient: client,
        log,
      });

      // The attempted re-point warns and preserves the existing anchor.
      expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal('original-site');
      expect(log.warn).to.have.been.calledWithMatch('immutable');
    });

    it('carries forward site_id when re-upserting an already-anchored brand with the SAME baseSiteId', async () => {
      // The exact case that was silently broken: a caller (e.g. a migration
      // script) reads a brand back and re-submits its own already-correct
      // baseSiteId verbatim. None of the three original branches matched this
      // (existing !== null, existing.site_id already set, and the "changed"
      // branch's inequality check is false), so site_id was omitted from the
      // upsert row entirely — silently clearing an already-anchored brand and
      // tripping chk_active_brand_has_site_id with a 400 on a request that
      // never intended to touch the anchor.
      const client = createCapturingClient({
        brands: [
          { data: { site_id: 'same-site' }, error: null }, // existing lookup
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test', site_id: 'same-site' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'same-site' },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal('same-site');
    });

    it('carries forward site_id when re-upserting an already-anchored brand with NO baseSiteId in the body', async () => {
      // Same underlying gap, different trigger: a partial upsert that omits
      // baseSiteId altogether on an already-anchored brand also hit none of
      // the three original branches (all three require hasText(baseSiteId)
      // except the existing===null branch), dropping site_id the same way.
      const client = createCapturingClient({
        brands: [
          { data: { site_id: 'existing-site' }, error: null },
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test', site_id: 'existing-site' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal('existing-site');
    });

    it('rejects a fresh create whose baseSiteId belongs to a different org (serenity-docs#346)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null }, // no existing brand
        ],
        sites: { data: null, error: null }, // site not found under this org
      });

      const err = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'other-orgs-site' },
        postgrestClient: client,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_site_org_mismatch');
      expect(err.message).to.contain('other-orgs-site');
      expect(client.capturedCalls.upsert).to.have.lengthOf(0);

      // Verify the guard queried with the RIGHT siteId/organizationId pair,
      // not just that a `sites` lookup happened at all — a swapped or
      // mismatched pair here would still 409 in this test's fake, but would
      // be a real cross-tenant hole against a real database.
      const sitesEq = client.capturedCalls.eq.filter((c) => c.table === 'sites');
      expect(sitesEq).to.deep.include({ table: 'sites', col: 'id', val: 'other-orgs-site' });
      expect(sitesEq).to.deep.include({ table: 'sites', col: 'organization_id', val: ORG_ID });
    });

    it('fails closed with sanitized typed unavailability when the site lookup errors', async () => {
      const log = { error: sinon.stub(), warn: sinon.stub() };
      const client = createCapturingClient({
        brands: [
          { data: null, error: null }, // no existing brand
        ],
        sites: { data: null, error: { message: 'connection reset' } }, // PostgREST failure
      });

      const err = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'some-site' },
        postgrestClient: client,
        log,
      }).catch((e) => e);

      expect(err.message).to.equal('Primary-site admission is temporarily unavailable.');
      expect(err).not.to.have.property('cause');
      expect(log.error).to.have.been.calledOnceWith(
        '[llmo-8301] primary-site organization lookup failed',
        sinon.match({
          organizationId: ORG_ID,
          brandId: 'Test',
          siteId: 'some-site',
          code: 'shared_site_admission_unavailable',
        }),
      );
      expect(JSON.stringify(log.error.firstCall.args)).not.to.include('connection reset');
      expect(err).to.include({ status: 503, code: 'shared_site_admission_unavailable', retryable: true });
      expect(client.capturedCalls.upsert).to.have.lengthOf(0);
      expect(client.capturedCalls.update).to.have.lengthOf(0);
    });

    it('does not warn when re-upserting with the same site_id', async () => {
      const log = { warn: sinon.stub(), info: sinon.stub(), error: sinon.stub() };
      const client = createCapturingClient({
        brands: [
          { data: { site_id: 'same-site' }, error: null },
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test', site_id: 'same-site' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'same-site' },
        postgrestClient: client,
        log,
      });

      expect(log.warn).to.not.have.been.called;
    });

    it('restores a deleted identity with a new anchor and its exact saved version (LLMO-5919)', async () => {
      // Restore anchoring explicitly without reusing the deleted row's old anchor.
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow({ status: 'deleted', site_id: 'old-site' }), error: null },
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test', site_id: 'new-site' }), error: null },
        ],
        sites: { data: { id: 'new-site' }, error: null }, // site belongs to org
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'new-site' },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args).to.include({
        p_operation: 'upsert',
        p_expected_updated_at: '2026-01-01',
        p_site_id: 'new-site',
        p_status: 'active',
      });
    });

    [false, true].forEach((rejected) => {
      it(`admits the actual deleted identity and version before restoration (rejected=${rejected})`, async () => {
        const deleted = makeBrandRow({ name: 'Restored', status: 'deleted', site_id: 'old-site' });
        const client = createCapturingClient({
          brands: { data: deleted, error: null },
          sites: { data: { id: PRODUCT_SITE_ID }, error: null },
          ...(rejected ? {
            admission: {
              data: null,
              error: { code: 'PT409', message: 'shared_site_not_eligible' },
            },
          } : {}),
        });
        const result = await assertPrimarySiteAvailable({
          organizationId: ORG_ID,
          brandName: deleted.name,
          siteId: PRODUCT_SITE_ID,
          candidateBrandId: 'different-create-identity',
          withAdmission: true,
          postgrestClient: client,
          log: { warn: sinon.stub(), error: sinon.stub() },
        }).catch((error) => error);
        expect(client.capturedCalls.rpc[0].args).to.include({
          p_brand_id: BRAND_ID,
          p_expected_updated_at: deleted.updated_at,
          p_site_id: PRODUCT_SITE_ID,
        });
        if (rejected) {
          expect(result).to.include({ status: 409, code: 'shared_site_not_eligible' });
        } else {
          expect(result).to.include({ candidateId: null, siteId: PRODUCT_SITE_ID });
          expect(result.admission.expected_updated_at).to.equal(deleted.updated_at);
        }
        expect(client.capturedCalls.update).to.be.empty;
        expect(client.capturedCalls.insert).to.be.empty;
      });
    });

    it('sets site_id=null and status=pending when resurrecting a soft-deleted brand without a new baseSiteId (LLMO-5919)', async () => {
      // A deleted brand's anchor may already belong to another brand.
      // Resurrection without a baseSiteId clears that stale anchor.
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow({ status: 'deleted', site_id: 'old-site' }), error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test', status: 'pending' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' }, // no baseSiteId — should be pending
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args).to.include({
        p_operation: 'upsert', p_status: 'pending', p_site_id: null,
      });
    });

    it('fails closed by throwing when the existing-brand lookup errors (LLMO-5556)', async () => {
      // PostgREST returns { data: null, error } instead of throwing — without the
      // guard this would let a transient failure overwrite an existing site_id.
      const postgrestClient = createTableMockClient({
        brands: [
          { data: null, error: { message: 'connection reset' } }, // existing lookup fails
        ],
      });
      const log = { error: sinon.stub(), warn: sinon.stub() };
      const error = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', baseSiteId: 'some-site' },
        postgrestClient,
        log,
      }).catch((err) => err);
      expect(error.message).to.equal('Failed to look up existing brand');
      expect(error.cause.message).to.equal('connection reset');
      expect(log.error).to.have.been.calledOnceWith(
        '[llmo-8295] existing brand identity lookup failed',
        sinon.match({ organizationId: ORG_ID, brandName: 'Test', error: 'connection reset' }),
      );
    });

    it('successfully upserts a minimal brand with no aliases, competitors, or urls', async () => {
      const fullBrandRow = makeBrandRow({ name: 'Test' });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' },
        postgrestClient,
      });

      expect(result).to.include({ id: BRAND_ID, name: 'Test' });
    });

    it('successfully upserts brand with aliases and competitors', async () => {
      const fullBrandRow = makeBrandRow({
        name: 'Test',
        brand_aliases: [{ alias: 'TB', regions: ['US'] }, { alias: 'T', regions: [] }],
        competitors: [{ name: 'Rival', url: 'https://rival.example', regions: [] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        brand_aliases: { data: null, error: null },
        competitors: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          brandAliases: [{ name: 'TB', regions: ['US'] }, { name: 'T' }],
          competitors: [{ name: 'Rival', url: 'https://rival.example' }],
        },
        postgrestClient,
        updatedBy: 'user@test.com',
      });

      expect(result.brandAliases).to.deep.equal([
        { name: 'TB', regions: ['US'] },
        { name: 'T', regions: [] },
      ]);
      expect(result.competitors).to.deep.equal([{
        name: 'Rival', url: 'https://rival.example', aliases: [], regions: [], source: 'customer', status: 'active',
      }]);
    });

    it('drops echoed review candidates before syncing collections (LLMO-7617)', async () => {
      const postgrestClient = createCapturingClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow(), error: null },
        ],
      });
      await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          competitors: [
            { name: 'Mine', url: 'https://mine.example' },
            {
              name: 'Found', url: 'https://found.example', source: 'discovered', status: 'pending',
            },
          ],
          relatedBrands: [{ name: 'Sub', source: 'ai_generated', status: 'active' }],
        },
        postgrestClient,
      });
      const upserted = (table) => postgrestClient.capturedCalls.upsert
        .filter((call) => call.table === table)
        .flatMap((call) => call.row);
      expect(postgrestClient.capturedCalls.insert.filter((call) => call.table === 'competitors')
        .flatMap((call) => call.row.map((row) => row.name))).to.deep.equal(['Mine']);
      expect(upserted('brand_associated_brands')).to.deep.equal([]);
    });

    it('handles object-only competitors with url and regions', async () => {
      const fullBrandRow = makeBrandRow({
        competitors: [{ name: 'ObjRival', url: 'https://rival.com', regions: ['US'] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        competitors: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          competitors: [{ name: 'ObjRival', url: 'https://rival.com', regions: ['US'] }],
        },
        postgrestClient,
      });

      expect(result.competitors).to.deep.equal([{
        name: 'ObjRival',
        url: 'https://rival.com',
        aliases: [],
        regions: ['US'],
        source: 'customer',
        status: 'active',
      }]);
    });

    it('preserves a competitor aliases array when provided', async () => {
      // Competitor carries an aliases array: syncCompetitors keeps it verbatim
      // rather than falling back to [].
      const fullBrandRow = makeBrandRow({
        competitors: [{
          name: 'AliasRival', url: 'https://alias.example', aliases: ['AR', 'A.R.'], regions: [],
        }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        competitors: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          competitors: [{ name: 'AliasRival', url: 'https://alias.example', aliases: ['AR', 'A.R.'] }],
        },
        postgrestClient,
      });

      expect(result.competitors).to.deep.equal([{
        name: 'AliasRival',
        url: 'https://alias.example',
        aliases: ['AR', 'A.R.'],
        regions: [],
        source: 'customer',
        status: 'active',
      }]);
    });

    it('throws when alias delete fails', async () => {
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        brand_aliases: { data: null, error: { message: 'alias delete error' } },
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandAliases: [{ name: 'TB' }] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to clear brand_aliases: alias delete error');
    });

    it('throws when competitor delete fails', async () => {
      const postgrestClient = createTableMockClient({
        brands: {
          data: {
            id: BRAND_ID,
            name: 'Test',
            competitors: [{
              id: 'rival', name: 'Rival', source: 'customer', status: 'active',
            }],
          },
          error: null,
        },
        competitors: { data: null, error: { message: 'comp delete error' } },
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', competitors: [] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to clear competitors: comp delete error');
    });

    it('successfully upserts brand with urls triggering syncBrandSites', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-uuid-1', paths: [], sites: { base_url: 'https://test.com' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-uuid-1', base_url: 'https://test.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://test.com' }] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal(['site-uuid-1']);
    });

    it('groups paths by base URL in syncBrandSites', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-uuid-1',
          paths: ['/products', '/help'],
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-uuid-1', base_url: 'https://adobe.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          urls: [
            { value: 'https://adobe.com/products' },
            { value: 'https://adobe.com/help' },
          ],
        },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([
        {
          value: 'https://adobe.com/products',
          onboarded: true,
          siteId: 'site-uuid-1',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://adobe.com/help',
          onboarded: true,
          siteId: 'site-uuid-1',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('preserves base URL alongside path URLs using sentinel slash', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-uuid-1',
          paths: ['/', '/products'],
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-uuid-1', base_url: 'https://adobe.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          urls: [
            { value: 'https://adobe.com' },
            { value: 'https://adobe.com/products' },
          ],
        },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([
        {
          value: 'https://adobe.com',
          onboarded: true,
          siteId: 'site-uuid-1',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://adobe.com/products',
          onboarded: true,
          siteId: 'site-uuid-1',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('persists type base through syncBrandSites', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-uuid-1',
          paths: ['/'],
          type: 'base',
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-uuid-1', base_url: 'https://adobe.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          urls: [
            { value: 'https://adobe.com', type: 'base' },
          ],
        },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([
        {
          value: 'https://adobe.com',
          onboarded: true,
          siteId: 'site-uuid-1',
          type: 'base',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('preserves a Serenity market-site link (type=serenity) through syncBrandSites instead of downgrading it', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
        sites: { data: [{ id: 'site-uuid-1', base_url: 'https://adobe.com' }], error: null },
        // The protected-rows SELECT returns this market site; reused for the
        // delete/upsert calls too (single-object response).
        brand_sites: { data: [{ site_id: 'site-uuid-1' }], error: null },
      });

      await upsertBrand({
        organizationId: ORG_ID,
        // The submitted brand URL resolves to the SAME site as the preserved
        // market row, so the re-upsert would otherwise downgrade type to 'base'.
        brand: { name: 'Test', urls: [{ value: 'https://adobe.com' }] },
        postgrestClient: client,
      });

      // The delete must spare serenity rows via the type filter — assert the actual
      // filter string, otherwise this test would still pass if the carve-out were
      // dropped and the delete wiped every row (including the serenity link).
      const bsDelete = client.capturedCalls.or.find((c) => c.table === 'brand_sites');
      expect(bsDelete, 'a brand_sites delete filter was issued').to.exist;
      expect(bsDelete.filter).to.include('type.neq.serenity');
      expect(bsDelete.filter).to.include('type.is.null');

      const bsUpsert = client.capturedCalls.upsert.find((c) => c.table === 'brand_sites');
      expect(bsUpsert, 'a brand_sites upsert was issued').to.exist;
      const row = (bsUpsert.row || []).find((r) => r.site_id === 'site-uuid-1');
      // type stays 'serenity' (preserved), NOT downgraded to the URL's 'base'.
      expect(row.type).to.equal('serenity');
    });

    it('uses first type when multiple URLs share same base with different types', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-uuid-1',
          paths: ['/', '/fr'],
          type: 'base',
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-uuid-1', base_url: 'https://adobe.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          urls: [
            { value: 'https://adobe.com', type: 'base' },
            { value: 'https://adobe.com/fr', type: 'localized' },
          ],
        },
        postgrestClient,
      });

      // Onboarded customer URLs inherit the first site-level type through mapBrandUrlsToV2.
      expect(result.urls).to.deep.equal([
        {
          value: 'https://adobe.com',
          onboarded: true,
          siteId: 'site-uuid-1',
          type: 'base',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://adobe.com/fr',
          onboarded: true,
          siteId: 'site-uuid-1',
          type: 'base',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('throws when brand_sites upsert fails during syncBrandSites', async () => {
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        sites: { data: [{ id: 'site-uuid-1', base_url: 'https://test.com' }], error: null },
        brand_sites: [
          { data: null, error: null },
          { data: null, error: { message: 'site sync error' } },
        ],
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://test.com' }] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to sync brand_sites: site sync error');
    });

    it('throws when brand_sites delete fails during syncBrandSites', async () => {
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        brand_sites: [
          // call 0 = protected-rows SELECT (succeeds), call 1 = DELETE (fails). The
          // SELECT is now prepended, so the error must be on the DELETE specifically.
          { data: [], error: null },
          { data: null, error: { message: 'delete error' } },
        ],
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://test.com' }] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to sync brand_sites: delete error');
    });

    it('throws (fails closed) when the protected-rows SELECT fails during syncBrandSites', async () => {
      // A swallowed SELECT error would leave protectedSiteIds empty and let the
      // re-upsert downgrade a serenity row's type, silently unprotecting a
      // market-mirror link. Fail closed instead (consistent with delete/upsert).
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        brand_sites: { data: null, error: { message: 'select error' } }, // SELECT fails first
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://test.com' }] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to sync brand_sites: cannot read protected rows: select error');
    });

    it('throws (fails closed) when the sites lookup fails during syncBrandSites', async () => {
      // A swallowed sites-read error would null out `sites`, making the
      // `if (!sites || ...) return;` silently no-op the entire brand_sites sync
      // (URLs never linked). Fail closed instead (consistent with the
      // protected-rows SELECT / delete / upsert error handling).
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        // protected-rows SELECT succeeds, delete succeeds (both on brand_sites),
        // then the sites lookup fails.
        brand_sites: [
          { data: [], error: null },
          { data: null, error: null },
        ],
        sites: { data: null, error: { message: 'sites read error' } },
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://test.com' }] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to sync brand_sites: cannot read sites: sites read error');
    });

    it('falls back to base URL when URL string is invalid in syncBrandSites', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-1', paths: [], sites: { base_url: 'not-a-valid-url' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'not-a-valid-url' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'not-a-valid-url' }] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal(['site-1']);
    });

    it('normalizes www prefix in brand URLs before site lookup', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-1', paths: ['/products'], sites: { base_url: 'https://test.com' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://test.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://www.test.com/products' }] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal(['site-1']);
    });

    it('normalizes port numbers in brand URLs before site lookup', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-1', paths: ['/products'], sites: { base_url: 'https://test.com' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://test.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://test.com:8080/products' }] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal(['site-1']);
    });

    it('normalizes mixed case and trailing slash in brand URLs before site lookup', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-1', paths: ['/'], sites: { base_url: 'https://test.com' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://test.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://WWW.Test.Com/' }] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal(['site-1']);
    });

    it('merges paths when multiple brand URLs normalize to the same site', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-1',
          paths: ['/products', '/help'],
          sites: { base_url: 'https://adobe.com' },
        }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://adobe.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          urls: [
            { value: 'https://www.adobe.com/products' },
            { value: 'https://WWW.ADOBE.COM/help' },
          ],
        },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([
        {
          value: 'https://adobe.com/products',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://adobe.com/help',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('persists unresolved URLs to brand_urls and returns them with onboarded=false', async () => {
      // Caller submits a URL with no matching site. The row should be persisted
      // to brand_urls; the response should reflect onboarded=false with no siteId.
      const fullBrandRow = makeBrandRow({
        brand_sites: [],
        brand_urls: [{ url: 'https://yahoo.com' }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [], error: null },
        brand_sites: { data: null, error: null },
        brand_urls: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://yahoo.com' }] },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([{
        value: 'https://yahoo.com', onboarded: false, source: 'customer', status: 'active',
      }]);
      expect(result.siteIds).to.deep.equal([]);
    });

    it('returns mixed onboarded/external URLs when some resolve and some do not', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-1', paths: [], sites: { base_url: 'https://adobe.com' } }],
        brand_urls: [
          { url: 'https://adobe.com' },
          { url: 'https://yahoo.com' },
        ],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://adobe.com' }], error: null },
        brand_sites: { data: null, error: null },
        brand_urls: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          urls: [{ value: 'https://adobe.com' }, { value: 'https://yahoo.com' }],
        },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([
        {
          value: 'https://adobe.com',
          onboarded: true,
          siteId: 'site-1',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://yahoo.com', onboarded: false, source: 'customer', status: 'active',
        },
      ]);
    });

    it('propagates brand_sites.type onto the matching brand_urls entry', async () => {
      // A brand_sites row carries a pipeline-written type; the brand_urls
      // entry whose base matches inherits it on the response (legacy
      // read-side compatibility — brand_urls itself has no type column).
      const fullBrandRow = makeBrandRow({
        brand_sites: [{
          site_id: 'site-1', paths: ['/'], type: 'base', sites: { base_url: 'https://adobe.com' },
        }],
        brand_urls: [{ url: 'https://adobe.com' }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://adobe.com' }], error: null },
        brand_sites: { data: null, error: null },
        brand_urls: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://adobe.com', type: 'base' }] },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([
        {
          value: 'https://adobe.com',
          onboarded: true,
          siteId: 'site-1',
          type: 'base',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('throws when brand_urls sync fails', async () => {
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        sites: { data: [], error: null },
        brand_sites: { data: null, error: null },
        brand_urls: { data: null, error: { message: 'urls delete error' } },
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://yahoo.com' }] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to clear brand_urls: urls delete error');
    });

    it('skips syncBrandSites when urls resolve to no matching sites', async () => {
      const fullBrandRow = makeBrandRow();

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://test.com' }] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal([]);
    });

    it('upserts brand with socialAccounts and earnedContent to normalized tables', async () => {
      const fullBrandRow = makeBrandRow({
        regions: ['US', 'EU'],
        brand_social_accounts: [{ url: 'https://twitter.com/test', regions: ['US'] }],
        brand_earned_sources: [{ name: 'Blog', url: 'https://blog.com', regions: [] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          region: ['US', 'EU'],
          socialAccounts: [{ url: 'https://twitter.com/test', regions: ['US'] }],
          earnedContent: [{ name: 'Blog', url: 'https://blog.com' }],
        },
        postgrestClient,
      });

      expect(result.region).to.deep.equal(['US', 'EU']);
      expect(result.socialAccounts).to.deep.equal([{
        url: 'https://twitter.com/test', regions: ['US'], source: 'customer', status: 'active',
      }]);
      expect(result.earnedContent).to.deep.equal([{ name: 'Blog', url: 'https://blog.com', regions: [] }]);
    });

    it('filters out earnedContent entries missing url or name', async () => {
      const fullBrandRow = makeBrandRow({
        brand_earned_sources: [{ name: 'Valid', url: 'https://valid.com', regions: [] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          earnedContent: [
            { name: 'Valid', url: 'https://valid.com' },
            { name: 'NoUrl' }, // missing url — filtered
            { url: 'https://noname.com' }, // missing name — filtered
          ],
        },
        postgrestClient,
      });

      expect(result.earnedContent).to.deep.equal([{ name: 'Valid', url: 'https://valid.com', regions: [] }]);
    });

    it('handles non-string region values in upsertBrand', async () => {
      const fullBrandRow = makeBrandRow({ regions: ['42'] });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', region: [42] },
        postgrestClient,
      });

      expect(result.region).to.deep.equal(['42']);
    });

    it('normalizes GL to US on create, case-insensitively and whitespace-trimmed (#3168)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null }, // no existing brand
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ regions: ['US', 'DE'] }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', region: ['GL', ' gl ', 'DE'] },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args.p_metadata.regions).to.deep.equal(['US', 'DE']);
    });

    it('leaves non-GL region values untouched on create', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ regions: ['FR'] }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', region: ['FR'] },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args.p_metadata.regions).to.deep.equal(['FR']);
    });

    it('normalizes GL to US in aliases, competitors, social accounts, and earned '
      + 'content on create (#3168)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          brandAliases: [{ name: 'Alias', regions: ['GL'] }],
          competitors: [{ name: 'Rival', url: 'https://rival.com', regions: ['GL'] }],
          socialAccounts: [{ url: 'https://x.com/test', regions: ['GL'] }],
          earnedContent: [{ name: 'Blog', url: 'https://blog.com', regions: ['GL'] }],
        },
        postgrestClient: client,
      });

      const aliasesUpsert = client.capturedCalls.upsert.find((c) => c.table === 'brand_aliases');
      expect(aliasesUpsert.row[0].regions).to.deep.equal(['US']);

      const competitorsUpsert = client.capturedCalls.insert.find((c) => c.table === 'competitors');
      expect(competitorsUpsert.row[0].regions).to.deep.equal(['US']);

      const socialUpsert = client.capturedCalls.upsert
        .find((c) => c.table === 'brand_social_accounts');
      expect(socialUpsert.row[0].regions).to.deep.equal(['US']);

      const earnedUpsert = client.capturedCalls.upsert
        .find((c) => c.table === 'brand_earned_sources');
      expect(earnedUpsert.row[0].regions).to.deep.equal(['US']);
    });

    it('dedupes GL alongside an explicit US in aliases, competitors, social '
      + 'accounts, and earned content on create', async () => {
      const client = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          brandAliases: [{ name: 'Alias', regions: ['GL', 'US'] }],
          competitors: [{ name: 'Rival', url: 'https://rival.com', regions: ['GL', 'US'] }],
          socialAccounts: [{ url: 'https://x.com/test', regions: ['GL', 'US'] }],
          earnedContent: [{ name: 'Blog', url: 'https://blog.com', regions: ['GL', 'US'] }],
        },
        postgrestClient: client,
      });

      const aliasesUpsert = client.capturedCalls.upsert.find((c) => c.table === 'brand_aliases');
      expect(aliasesUpsert.row[0].regions).to.deep.equal(['US']);

      const competitorsUpsert = client.capturedCalls.insert.find((c) => c.table === 'competitors');
      expect(competitorsUpsert.row[0].regions).to.deep.equal(['US']);

      const socialUpsert = client.capturedCalls.upsert
        .find((c) => c.table === 'brand_social_accounts');
      expect(socialUpsert.row[0].regions).to.deep.equal(['US']);

      const earnedUpsert = client.capturedCalls.upsert
        .find((c) => c.table === 'brand_earned_sources');
      expect(earnedUpsert.row[0].regions).to.deep.equal(['US']);
    });

    it('accepts string aliases (not objects) in brandAliases', async () => {
      const fullBrandRow = makeBrandRow({
        brand_aliases: [{ alias: 'StringAlias', regions: [] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        brand_aliases: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandAliases: ['StringAlias'] },
        postgrestClient,
      });

      expect(result.brandAliases).to.deep.equal([{ name: 'StringAlias', regions: [] }]);
    });

    it('rejects string competitors without a stored valid URL before brand writes', async () => {
      const fullBrandRow = makeBrandRow({
        competitors: [{ name: 'StringRival', url: null, regions: [] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        competitors: { data: null, error: null },
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', competitors: ['StringRival'] },
        postgrestClient,
      })).to.be.rejectedWith('Competitor "StringRival"');
    });

    it('uses empty paths array when site base_url is not in pathsByBase map', async () => {
      // Sites mock returns a different base_url than what was submitted,
      // triggering the `pathsByBase.get(s.base_url) || []` fallback branch.
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-1', paths: [], sites: { base_url: 'https://other.com' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        // sites returns a base_url not present in pathsByBase (which has 'https://a.com')
        sites: { data: [{ id: 'site-1', base_url: 'https://other.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [{ value: 'https://a.com/products' }] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal(['site-1']);
    });

    it('handles empty urls array in syncBrandSites (early return branch)', async () => {
      const fullBrandRow = makeBrandRow();

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: [] },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([]);
    });

    it('accepts plain string urls in syncBrandSites', async () => {
      const fullBrandRow = makeBrandRow({
        brand_sites: [{ site_id: 'site-1', paths: [], sites: { base_url: 'https://test.com' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://test.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: ['https://test.com'] },
        postgrestClient,
      });

      expect(result.siteIds).to.deep.equal(['site-1']);
    });

    it('throws when child table insert fails after delete succeeds', async () => {
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        brand_aliases: [
          { data: null, error: null }, // delete succeeds
          { data: null, error: { message: 'insert failed' } }, // upsert fails
        ],
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandAliases: [{ name: 'TB' }] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to sync brand_aliases: insert failed');
    });

    it('settles the other child syncs before rethrowing a child sync failure', async () => {
      let releaseSocial;
      const social = new Promise((resolve) => {
        releaseSocial = resolve;
      });
      const postgrestClient = createTableMockClient({
        brands: { data: { id: BRAND_ID, name: 'Test' }, error: null },
        brand_aliases: [
          { data: null, error: null },
          { data: null, error: { message: 'insert failed' } },
        ],
        brand_social_accounts: social,
      });
      const onParentWritten = sinon.spy();
      let settled = false;
      const result = upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test',
          brandAliases: [{ name: 'TB' }],
          socialAccounts: [{ url: 'https://social.example/test' }],
        },
        postgrestClient,
        onParentWritten,
      }).catch((error) => {
        settled = true;
        return error;
      });
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).to.equal(false);
      releaseSocial({ data: null, error: null });
      expect((await result).message).to.equal('Failed to sync brand_aliases: insert failed');
      expect(onParentWritten).to.have.been.calledOnce;
    });

    it('throws when the brand_sites upsert fails', async () => {
      // brand_sites is touched three times in order: protected-row select, delete,
      // then the upsert. Only the final upsert errors, exercising the throw at the
      // tail of syncBrandSites.
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
        sites: { data: [{ id: 'site-1', base_url: 'https://test.com' }], error: null },
        brand_sites: [
          { data: [], error: null }, // protected-rows select
          { data: null, error: null }, // delete
          { data: null, error: { message: 'upsert failed' } }, // upsert fails
        ],
      });

      await expect(upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', urls: ['https://test.com'] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to sync brand_sites: upsert failed');
    });
  });

  describe('setBrandPromptPreferences', () => {
    const PREFS = { avoid_themes: [{ name: 'Resale', description: 'd', examples: [] }] };

    it('calls the RPC and returns matched/changed', async () => {
      const rpc = sinon.stub().resolves({ data: [{ matched: true, changed: true }], error: null });

      const result = await setBrandPromptPreferences({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        promptPreferences: PREFS,
        postgrestClient: { rpc },
      });

      expect(result).to.deep.equal({ matched: true, changed: true });
      expect(rpc).to.have.been.calledOnceWith('wrpc_set_brand_prompt_preferences', {
        p_organization_id: ORG_ID,
        p_brand_id: BRAND_ID,
        p_prompt_preferences: PREFS,
      });
    });

    it('accepts a non-array RPC row', async () => {
      const rpc = sinon.stub().resolves({ data: { matched: true, changed: false }, error: null });
      const result = await setBrandPromptPreferences({
        organizationId: ORG_ID, brandId: BRAND_ID, promptPreferences: {}, postgrestClient: { rpc },
      });
      expect(result).to.deep.equal({ matched: true, changed: false });
    });

    it('reports not matched when the RPC returns no row', async () => {
      const rpc = sinon.stub().resolves({ data: [], error: null });
      const result = await setBrandPromptPreferences({
        organizationId: ORG_ID, brandId: BRAND_ID, promptPreferences: {}, postgrestClient: { rpc },
      });
      expect(result).to.deep.equal({ matched: false, changed: false });
    });

    it('throws on an RPC error', async () => {
      const rpc = sinon.stub().resolves({ data: null, error: { message: 'boom' } });
      await expect(setBrandPromptPreferences({
        organizationId: ORG_ID, brandId: BRAND_ID, promptPreferences: {}, postgrestClient: { rpc },
      })).to.be.rejectedWith('Failed to set brand prompt preferences: boom');
    });

    it('throws without a PostgREST client', async () => {
      await expect(setBrandPromptPreferences({
        organizationId: ORG_ID, brandId: BRAND_ID, promptPreferences: {}, postgrestClient: {},
      })).to.be.rejectedWith('PostgREST client is required');
    });
  });

  describe('prefillBrandContext (LLMO-8282)', () => {
    function prefillClient(
      updateResult,
      readResult = { data: { id: BRAND_ID }, error: null },
      redraftResult = { data: [], error: null },
    ) {
      const updateQuery = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        is: sinon.stub().returnsThis(),
        select: sinon.stub().resolves(updateResult),
      };
      const readQuery = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves(readResult),
      };
      const redraftQuery = {
        update: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        neq: sinon.stub().returnsThis(),
        select: sinon.stub().resolves(redraftResult),
      };
      const from = sinon.stub();
      from.onFirstCall().returns(updateQuery);
      from.onSecondCall().returns(readQuery);
      from.onThirdCall().returns(redraftQuery);
      return {
        updateQuery, readQuery, redraftQuery, postgrestClient: { from },
      };
    }

    const PENDING_ROW = {
      id: BRAND_ID,
      brand_context: 'Old draft',
      brand_context_status: 'pending',
    };

    const prefill = (postgrestClient, brandContext = 'x') => prefillBrandContext({
      organizationId: ORG_ID, brandId: BRAND_ID, brandContext, postgrestClient,
    });

    it('writes the draft and the marker only on a never-prefilled blank brand', async () => {
      const clock = sinon.useFakeTimers(new Date('2026-10-13T12:00:00.000Z'));
      try {
        const { updateQuery, postgrestClient } = prefillClient(
          { data: [{ id: BRAND_ID }], error: null },
        );

        const result = await prefill(postgrestClient, '  Who we are\u200B  ');

        expect(result).to.deep.equal({ prefilled: true, found: true, reason: 'first_draft' });
        expect(postgrestClient.from).to.have.been.calledOnceWith('brands');
        expect(updateQuery.update).to.have.been.calledOnceWith({
          brand_context: 'Who we are',
          brand_context_status: 'pending',
          brand_context_prefilled_at: '2026-10-13T12:00:00.000Z',
          updated_by: 'brand-context-prefill',
        });
        expect(updateQuery.eq).to.have.been.calledWith('organization_id', ORG_ID);
        expect(updateQuery.eq).to.have.been.calledWith('id', BRAND_ID);
        expect(updateQuery.neq).to.have.been.calledOnceWith('status', 'deleted');
        expect(updateQuery.is).to.have.been.calledTwice;
        expect(updateQuery.is).to.have.been.calledWith('brand_context', null);
        expect(updateQuery.is).to.have.been.calledWith('brand_context_prefilled_at', null);
        expect(updateQuery.select).to.have.been.calledOnceWith('id');
      } finally {
        clock.restore();
      }
    });

    it('reports not prefilled when the customer owns the value', async () => {
      const { readQuery, postgrestClient } = prefillClient(
        { data: [], error: null },
        { data: { ...PENDING_ROW, brand_context_status: 'active' }, error: null },
      );
      expect(await prefill(postgrestClient)).to.deep.equal({ prefilled: false, found: true, reason: 'customer_text' });
      expect(postgrestClient.from).to.have.been.calledTwice;
      expect(readQuery.select).to.have.been.calledOnceWith('id, brand_context, brand_context_status');
      expect(readQuery.eq).to.have.been.calledWith('organization_id', ORG_ID);
      expect(readQuery.eq).to.have.been.calledWith('id', BRAND_ID);
      expect(readQuery.neq).to.have.been.calledOnceWith('status', 'deleted');
    });

    it('does not re-draft a cleared row, a legacy null status or the same text', async () => {
      for (const [row, reason] of [
        [{ ...PENDING_ROW, brand_context: null, brand_context_prefilled_at: '2026-01-01T00:00:00Z' }, 'cleared'],
        [{ ...PENDING_ROW, brand_context_status: null }, 'customer_text'],
        [{ ...PENDING_ROW, brand_context: 'x' }, 'same_text'],
      ]) {
        const { postgrestClient } = prefillClient(
          { data: [], error: null },
          { data: row, error: null },
        );
        // eslint-disable-next-line no-await-in-loop
        expect(await prefill(postgrestClient))
          .to.deep.equal({ prefilled: false, found: true, reason });
        expect(postgrestClient.from).to.have.been.calledTwice;
      }
    });

    it('re-drafts a pending draft, conditioned on pending', async () => {
      const clock = sinon.useFakeTimers(new Date('2026-11-08T12:00:00.000Z'));
      try {
        const { redraftQuery, postgrestClient } = prefillClient(
          { data: [], error: null },
          { data: PENDING_ROW, error: null },
          { data: [{ id: BRAND_ID }], error: null },
        );

        expect(await prefill(postgrestClient, 'New draft'))
          .to.deep.equal({ prefilled: true, found: true, reason: 'redrafted' });
        expect(redraftQuery.update).to.have.been.calledOnceWith({
          brand_context: 'New draft',
          brand_context_status: 'pending',
          brand_context_prefilled_at: '2026-11-08T12:00:00.000Z',
          updated_by: 'brand-context-prefill',
        });
        expect(redraftQuery.eq).to.have.been.calledWith('organization_id', ORG_ID);
        expect(redraftQuery.eq).to.have.been.calledWith('id', BRAND_ID);
        expect(redraftQuery.eq).to.have.been.calledWith('brand_context_status', 'pending');
        expect(redraftQuery.eq).to.have.been.calledThrice;
        expect(redraftQuery.neq).to.have.been.calledOnceWith('status', 'deleted');
      } finally {
        clock.restore();
      }
    });

    it('reports not prefilled when a customer save lands between the read and the re-draft', async () => {
      const { redraftQuery, postgrestClient } = prefillClient(
        { data: [], error: null },
        { data: PENDING_ROW, error: null },
        { data: [], error: null },
      );
      expect(await prefill(postgrestClient, 'New draft')).to.deep.equal({ prefilled: false, found: true, reason: 'saved_concurrently' });
      expect(redraftQuery.update).to.have.been.calledOnce;
      expect(redraftQuery.eq).to.have.been.calledWith('brand_context_status', 'pending');
      expect(redraftQuery.select).to.have.been.calledOnceWith('id');
    });

    it('throws a generic error when the re-draft fails', async () => {
      const redraftError = { message: 'redraft boom' };
      const { postgrestClient } = prefillClient(
        { data: [], error: null },
        { data: PENDING_ROW, error: null },
        { data: null, error: redraftError },
      );
      const err = await prefill(postgrestClient, 'New draft').catch((e) => e);
      expect(err.message).to.equal('Failed to prefill brand context');
      expect(err.cause).to.equal(redraftError);
    });

    it('reports not found when nothing matched and the brand is deleted or gone', async () => {
      const { postgrestClient } = prefillClient(
        { data: null, error: null },
        { data: null, error: null },
      );
      expect(await prefill(postgrestClient)).to.deep.equal({ prefilled: false, found: false, reason: 'not_found' });
    });

    it('throws a generic error and keeps the PostgREST detail on cause', async () => {
      const pgError = { message: 'column brands.brand_context_prefilled_at does not exist' };
      const { postgrestClient } = prefillClient({ data: null, error: pgError });
      const err = await prefill(postgrestClient).catch((e) => e);
      expect(err.message).to.equal('Failed to prefill brand context');
      expect(err.status).to.equal(undefined);
      expect(err.cause).to.equal(pgError);
      expect(postgrestClient.from).to.have.been.calledOnce;
    });

    it('throws a generic error when the follow-up read fails', async () => {
      const readError = { message: 'read boom' };
      const { postgrestClient } = prefillClient(
        { data: [], error: null },
        { data: null, error: readError },
      );
      const err = await prefill(postgrestClient).catch((e) => e);
      expect(err.message).to.equal('Failed to prefill brand context');
      expect(err.cause).to.equal(readError);
    });

    it('rejects a blank value with a 400 and never writes', async () => {
      const { postgrestClient } = prefillClient({ data: [], error: null });
      const err = await prefill(postgrestClient, ' \u200B ').catch((e) => e);
      expect(err.message).to.equal('brandContext must be a non-empty string');
      expect(err.status).to.equal(400);
      expect(postgrestClient.from).to.not.have.been.called;
    });

    it('rejects an oversize or non-string value with a 400', async () => {
      const { postgrestClient } = prefillClient({ data: [], error: null });
      const tooLong = await prefill(postgrestClient, 'x'.repeat(4001)).catch((e) => e);
      expect(tooLong.status).to.equal(400);
      const notString = await prefill(postgrestClient, 42).catch((e) => e);
      expect(notString.status).to.equal(400);
      expect(postgrestClient.from).to.not.have.been.called;
    });

    it('throws without a PostgREST client', async () => {
      await expect(prefill({})).to.be.rejectedWith('PostgREST client is required');
    });
  });

  describe('setBrandClaimsEnabled', () => {
    const SITE_ID = '55555555-5555-4555-8555-555555555555';

    it('throws when postgrestClient is missing', async () => {
      await expect(setBrandClaimsEnabled({
        brandId: BRAND_ID, enabled: true, postgrestClient: null,
      })).to.be.rejectedWith('PostgREST client is required');
    });

    it('throws when enabled is not a boolean', async () => {
      await expect(setBrandClaimsEnabled({
        brandId: BRAND_ID, enabled: 'true', postgrestClient: { from: () => {} },
      })).to.be.rejectedWith('enabled must be a boolean');
    });

    it('returns null when brandId is empty', async () => {
      expect(await setBrandClaimsEnabled({
        brandId: '', enabled: true, postgrestClient: { from: () => {} },
      })).to.be.null;
    });

    it('requires organization and primary-site scope before issuing the flag update', async () => {
      const from = sinon.stub();
      await expect(setBrandClaimsEnabled({
        brandId: BRAND_ID, enabled: true, postgrestClient: { from },
      })).to.be.rejectedWith('Validated organizationId and siteId are required');
      expect(from).not.to.have.been.called;
    });

    it('writes only the active organization/primary-site target and returns the updated brand', async () => {
      const client = createCapturingClient({
        brands: [{ data: { id: BRAND_ID, name: 'Acme', site_id: SITE_ID }, error: null }],
      });

      const result = await setBrandClaimsEnabled({
        brandId: BRAND_ID,
        enabled: true,
        postgrestClient: client,
        updatedBy: 'slack:U1',
        organizationId: ORG_ID,
        siteId: SITE_ID,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row.brand_claims_enabled).to.equal(true);
      expect(brandsUpdate.row.updated_by).to.equal('slack:U1');
      const filters = client.capturedCalls.eq.filter((c) => c.table === 'brands');
      expect(filters).to.deep.include({ table: 'brands', col: 'id', val: BRAND_ID });
      expect(filters).to.deep.include({ table: 'brands', col: 'status', val: 'active' });
      expect(filters).to.deep.include({ table: 'brands', col: 'organization_id', val: ORG_ID });
      expect(filters).to.deep.include({ table: 'brands', col: 'site_id', val: SITE_ID });
      expect(result).to.deep.equal({ id: BRAND_ID, name: 'Acme', site_id: SITE_ID });
    });

    it('returns null when no brand matches the id', async () => {
      const client = createTableMockClient({ brands: { data: null, error: null } });

      const result = await setBrandClaimsEnabled({
        brandId: BRAND_ID,
        enabled: false,
        postgrestClient: client,
        organizationId: ORG_ID,
        siteId: SITE_ID,
      });
      expect(result).to.be.null;
    });

    it('throws on database error', async () => {
      const client = createTableMockClient({ brands: { data: null, error: { message: 'boom' } } });

      await expect(setBrandClaimsEnabled({
        brandId: BRAND_ID,
        enabled: true,
        postgrestClient: client,
        organizationId: ORG_ID,
        siteId: SITE_ID,
      })).to.be.rejectedWith('Failed to update brand claims flag: boom');
    });
  });

  describe('setBrandBrand24ProjectId', () => {
    it('throws when postgrestClient is missing', async () => {
      await expect(setBrandBrand24ProjectId({
        brandId: BRAND_ID, brand24ProjectId: '1', postgrestClient: null,
      })).to.be.rejectedWith('PostgREST client is required');
    });

    it('throws when the project id is not numeric', async () => {
      await expect(setBrandBrand24ProjectId({
        brandId: BRAND_ID, brand24ProjectId: '1/../x', postgrestClient: { from: () => {} },
      })).to.be.rejectedWith('brand24ProjectId must be numeric or null');
    });

    it('returns null when brandId is empty', async () => {
      expect(await setBrandBrand24ProjectId({
        brandId: '', brand24ProjectId: '1', postgrestClient: { from: () => {} },
      })).to.be.null;
    });

    it('writes brand24_project_id, excludes deleted brands, and returns the brand', async () => {
      const updated = { id: BRAND_ID, name: 'Acme', brand24_project_id: '12345' };
      const client = createCapturingClient({ brands: [{ data: updated, error: null }] });

      const result = await setBrandBrand24ProjectId({
        brandId: BRAND_ID, brand24ProjectId: '12345', postgrestClient: client, updatedBy: 'slack:U1',
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row).to.deep.equal({ brand24_project_id: '12345', updated_by: 'slack:U1' });
      const idFilter = client.capturedCalls.eq.find((call) => call.table === 'brands' && call.col === 'id');
      expect(idFilter?.val).to.equal(BRAND_ID);
      const neqFilter = client.capturedCalls.neq.find((c) => c.table === 'brands' && c.col === 'status');
      expect(neqFilter?.val).to.equal('deleted');
      expect(result).to.deep.equal(updated);
      expect(client.capturedCalls.is).to.be.empty;
    });

    it('can require that the brand has no linked project', async () => {
      const updated = { id: BRAND_ID, name: 'Acme', brand24_project_id: '12345' };
      const client = createCapturingClient({ brands: [{ data: updated, error: null }] });

      const result = await setBrandBrand24ProjectId({
        brandId: BRAND_ID, brand24ProjectId: '12345', postgrestClient: client, onlyIfUnlinked: true,
      });

      expect(client.capturedCalls.is).to.deep.equal([
        { table: 'brands', col: 'brand24_project_id', val: null },
      ]);
      expect(result).to.deep.equal(updated);
    });

    it('clears the project id with null', async () => {
      const client = createCapturingClient({
        brands: [{ data: { id: BRAND_ID, name: 'Acme', brand24_project_id: null }, error: null }],
      });

      await setBrandBrand24ProjectId({
        brandId: BRAND_ID, brand24ProjectId: null, postgrestClient: client,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row).to.deep.equal({ brand24_project_id: null, updated_by: 'system' });
    });

    it('returns null when no brand matches the id', async () => {
      const client = createTableMockClient({ brands: { data: null, error: null } });

      expect(await setBrandBrand24ProjectId({
        brandId: BRAND_ID, brand24ProjectId: '1', postgrestClient: client,
      })).to.be.null;
    });

    it('throws on database error', async () => {
      const client = createTableMockClient({ brands: { data: null, error: { message: 'boom' } } });

      await expect(setBrandBrand24ProjectId({
        brandId: BRAND_ID, brand24ProjectId: '1', postgrestClient: client,
      })).to.be.rejectedWith('Failed to update brand Brand24 project id: boom');
    });
  });

  describe('getBrandForBrand24', () => {
    it('throws when postgrestClient is missing', async () => {
      await expect(getBrandForBrand24({ brandId: BRAND_ID, postgrestClient: null }))
        .to.be.rejectedWith('PostgREST client is required');
    });

    it('returns null when brandId is empty', async () => {
      expect(await getBrandForBrand24({ brandId: '', postgrestClient: { from: () => {} } }))
        .to.be.null;
    });

    it('reads a non-deleted brand', async () => {
      const brand = {
        id: BRAND_ID,
        name: 'Acme',
        organization_id: ORG_ID,
        site_id: 'site-1',
        brand24_project_id: null,
      };
      const client = createCapturingClient({ brands: [{ data: brand, error: null }] });

      expect(await getBrandForBrand24({ brandId: BRAND_ID, postgrestClient: client }))
        .to.deep.equal(brand);
      const neqFilter = client.capturedCalls.neq.find((c) => c.table === 'brands' && c.col === 'status');
      expect(neqFilter?.val).to.equal('deleted');
    });

    it('returns null when no brand matches the id', async () => {
      const client = createTableMockClient({ brands: { data: null, error: null } });

      expect(await getBrandForBrand24({ brandId: BRAND_ID, postgrestClient: client })).to.be.null;
    });

    it('throws on database error', async () => {
      const client = createTableMockClient({ brands: { data: null, error: { message: 'boom' } } });

      await expect(getBrandForBrand24({ brandId: BRAND_ID, postgrestClient: client }))
        .to.be.rejectedWith('Failed to read brand for Brand24: boom');
    });
  });

  describe('setBrandBrand24Enabled', () => {
    const call = (overrides) => setBrandBrand24Enabled({
      organizationId: ORG_ID, brandId: BRAND_ID, enabled: true, updatedBy: 'slack:U1', ...overrides,
    });

    it('throws when postgrestClient is missing', async () => {
      await expect(call({ postgrestClient: null })).to.be.rejectedWith('PostgREST client is required');
    });

    it('returns null without calling the RPC when an id is empty', async () => {
      const rpc = sinon.stub();
      expect(await call({ brandId: '', postgrestClient: { rpc } })).to.be.null;
      expect(await call({ organizationId: '', postgrestClient: { rpc } })).to.be.null;
      expect(rpc).to.not.have.been.called;
    });

    [true, false].forEach((enabled) => {
      it(`calls wrpc_set_brand24_enabled with enabled=${enabled} and reports the change`, async () => {
        const rpc = sinon.stub().resolves({ data: enabled, error: null });

        expect(await call({ enabled, postgrestClient: { rpc } }))
          .to.deep.equal({ changed: enabled });
        expect(rpc).to.have.been.calledOnceWith('wrpc_set_brand24_enabled', {
          p_organization_id: ORG_ID,
          p_brand_id: BRAND_ID,
          p_enabled: enabled,
          p_updated_by: 'slack:U1',
        });
      });
    });

    it('returns null when the brand is not in the organization', async () => {
      const rpc = sinon.stub().resolves({
        data: null, error: { code: 'PT404', message: 'brand_not_found' },
      });

      expect(await call({ postgrestClient: { rpc } })).to.be.null;
    });

    it('throws when the database refuses the grant or fails', async () => {
      const rpc = sinon.stub().resolves({
        data: null, error: { code: '23514', message: 'brand24_requires_serenity' },
      });

      await expect(call({ postgrestClient: { rpc } }))
        .to.be.rejectedWith('Failed to update brand Brand24 entitlement: brand24_requires_serenity');
    });
  });

  describe('updateBrand', () => {
    it('throws when postgrestClient is missing', async () => {
      await expect(updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: {}, postgrestClient: null,
      })).to.be.rejectedWith('PostgREST client is required');
    });

    it('returns null when brand not found', async () => {
      const postgrestClient = createTableMockClient({
        brands: { data: null, error: null },
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { name: 'NewName' },
        postgrestClient,
      });

      expect(result).to.be.null;
    });

    it('throws when brand guidance update input has the wrong type', async () => {
      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { mentionSentimentGuidance: ['wrong'] },
        postgrestClient: { from: () => {} },
      })).to.be.rejectedWith('mentionSentimentGuidance must be a string or null');
    });

    it('ignores promptPreferences (written only via setBrandPromptPreferences)', async () => {
      const client = createCapturingClient({
        brands: { data: { id: BRAND_ID }, error: null },
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { name: 'NewName', promptPreferences: { topic: {} } },
        postgrestClient: client,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row).to.not.have.property('prompt_preferences');
    });

    it('throws when update query fails', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          // LLMO-7284: a rename now reads the current row first (pending → no dup scan)
          { data: { name: 'OldName', status: 'pending', site_id: null }, error: null },
          { data: null, error: { message: 'update failed' } }, // update fails
        ],
      });

      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { name: 'NewName' },
        postgrestClient,
      })).to.be.rejectedWith('Failed to update brand: update failed');
    });

    it('throws 409 when baseSiteId violates unique constraint', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          // 1st call: select current site_id (null → allow setting)
          { data: { site_id: null }, error: null },
          // 2nd call: update fails with unique constraint
          { data: null, error: { code: '23505', message: 'brands_base_site_unique' } },
        ],
        sites: { data: { id: 'some-site-id' }, error: null }, // site belongs to org
      });

      const err = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'some-site-id' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.message).to.equal('This site is already the primary URL for another brand');
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('siteUrlTaken');
    });

    it('rejects setting baseSiteId to a site owned by a different org (serenity-docs#346)', async () => {
      const postgrestClient = createCapturingClient({
        brands: [
          // 1st call: select current site_id (null → allow setting)
          { data: { site_id: null }, error: null },
        ],
        sites: { data: null, error: null }, // site not found under this org
      });

      const err = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'other-orgs-site' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_site_org_mismatch');
      expect(postgrestClient.capturedCalls.update).to.have.lengthOf(0);

      // Same query-argument check as upsertBrand's guard test — proves the
      // guard used THIS brand's org and THIS candidate site, not just that
      // some sites lookup happened.
      const sitesEq = postgrestClient.capturedCalls.eq.filter((c) => c.table === 'sites');
      expect(sitesEq).to.deep.include({ table: 'sites', col: 'id', val: 'other-orgs-site' });
      expect(sitesEq).to.deep.include({ table: 'sites', col: 'organization_id', val: ORG_ID });
    });

    it('rejects re-pointing a pending brand to a cross-org site (serenity-docs#346)', async () => {
      // Distinct code path from the "first set" test above: this brand already
      // HAS a site_id, so the guard only fires via the isPending re-point
      // sub-condition, not the !existing?.site_id one.
      const client = createCapturingClient({
        brands: [
          { data: { name: 'Pending Re-pointer', site_id: 'old-site', status: 'pending' }, error: null },
        ],
        sites: { data: null, error: null }, // site not found under this org
      });

      const err = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'other-orgs-site' },
        postgrestClient: client,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_site_org_mismatch');
      // Uses the fetched brand's name, not the raw brandId, in the message.
      expect(err.message).to.contain('Pending Re-pointer');
      expect(client.capturedCalls.update).to.have.lengthOf(0);
    });

    it('sets baseSiteId when brand has no site_id yet', async () => {
      const fullBrandRow = makeBrandRow({ site_id: 'new-site-id' });

      const postgrestClient = createTableMockClient({
        brands: [
          // 1st call: select current site_id (null → allow setting)
          { data: { site_id: null }, error: null },
          // 2nd call: update succeeds
          { data: { id: BRAND_ID }, error: null },
          // 3rd call: getBrandById re-fetch
          { data: fullBrandRow, error: null },
        ],
        sites: { data: { id: 'new-site-id' }, error: null }, // site belongs to org
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'new-site-id' },
        postgrestClient,
      });

      expect(result).to.not.be.null;
    });

    it('re-points baseSiteId on an already-anchored brand — the deliberate #349 path (was immutable)', async () => {
      // serenity-docs#349: an explicit updateBrand re-point now MOVES an existing
      // primary site (the controller validates eligibility + drives Semrush first).
      // The SILENT-overwrite guard stays in upsertBrand, not here.
      const client = createCapturingClient({
        brands: [
          // 1st call: select current row — brand already anchored to a different site
          { data: { site_id: 'existing-site-id', status: 'active' }, error: null },
          // 2nd call: update succeeds (site_id now in the patch)
          { data: { id: BRAND_ID }, error: null },
          // 3rd call: getBrandById re-fetch
          { data: makeBrandRow({ site_id: 'different-site-id' }), error: null },
        ],
        sites: { data: { id: 'different-site-id' }, error: null }, // target belongs to org
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'different-site-id' },
        postgrestClient: client,
      });

      expect(result).to.not.be.null;
      expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal('different-site-id');
    });

    it('re-points baseSiteId to a site that is already one of the brand\'s OWN '
      + 'secondary siteIds (serenity-docs#349 live-testing regression: this must NOT '
      + 'be treated as a no-op)', async () => {
      // Live e2e testing on a real org found that re-pointing a brand's primary site
      // onto a site that was already listed among the brand's own secondary siteIds
      // (via brand_sites) came back as a silent no-op: 200, but baseSiteId/updatedAt
      // unchanged. This function has no code path that even reads brand_sites when
      // deciding whether to write site_id (updateBrand's own pre-write `existing`
      // read is a plain `site_id` column read, not a brand_sites join), so a target
      // already known to the brand must be re-pointed exactly like any other target.
      const client = createCapturingClient({
        brands: [
          // 1st call: select current row — brand anchored to OLD_SITE.
          { data: { site_id: 'old-primary-site-id', status: 'active' }, error: null },
          // 2nd call: the UPDATE's own RETURNING (BRAND_SELECT embed) — what a real
          // PostgREST `Prefer: return=representation` response looks like on this
          // UPDATE. site_id now NEW_SITE, and brand_sites still lists OLD_SITE +
          // NEW_SITE + a third secondary (mirrors the live bug report: the target
          // was already a secondary URL before the re-point). This call is
          // guaranteed to land on the writer (see updateBrand's comment), so — per
          // the fix — updateBrand builds its result directly from THIS row when
          // (as here) no child-table collection was touched by the same PATCH.
          {
            data: makeBrandRow({
              site_id: 'new-secondary-site-id',
              base_site: { id: 'new-secondary-site-id', base_url: 'https://example.com' },
              status: 'active',
              updated_at: '2026-01-02T00:00:00Z',
              brand_sites: [
                { site_id: 'old-primary-site-id', paths: [], sites: { base_url: 'https://haha.com' } },
                { site_id: 'new-secondary-site-id', paths: [], sites: { base_url: 'https://example.com' } },
                { site_id: 'third-site-id', paths: [], sites: { base_url: 'https://you.com' } },
              ],
            }),
            error: null,
          },
          // 3rd call: getBrandById re-fetch. Deliberately modeled as STALE — still
          // shows the OLD site_id/updatedAt — to simulate the CONFIRMED production
          // mechanism (serenity-docs#349 follow-up): this env's postgrestClient
          // points at `data-svc-balanced.internal`, where a bare GET can be served
          // by a lagging Aurora reader replica even though the write already
          // committed on the writer. Because this PATCH touches no child-table
          // collection, the fix never issues this call at all. If a future change
          // reintroduced the old unconditional getBrandById() re-fetch, this stale
          // fixture would make the assertions below fail — proving this test
          // actually exercises the race, not just a mock that was never stale.
          {
            data: makeBrandRow({
              site_id: 'old-primary-site-id',
              base_site: { id: 'old-primary-site-id', base_url: 'https://haha.com' },
              status: 'active',
              updated_at: '2026-01-01T00:00:00Z',
              brand_sites: [
                { site_id: 'old-primary-site-id', paths: [], sites: { base_url: 'https://haha.com' } },
                { site_id: 'new-secondary-site-id', paths: [], sites: { base_url: 'https://example.com' } },
                { site_id: 'third-site-id', paths: [], sites: { base_url: 'https://you.com' } },
              ],
            }),
            error: null,
          },
        ],
        sites: { data: { id: 'new-secondary-site-id' }, error: null }, // target belongs to org
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'new-secondary-site-id' },
        postgrestClient: client,
      });

      expect(result).to.not.be.null;
      // The write itself must carry the NEW site_id — never silently dropped or
      // reverted because the target was already a known secondary.
      expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal('new-secondary-site-id');
      expect(result.baseSiteId).to.equal('new-secondary-site-id');
      expect(result.updatedAt).to.equal('2026-01-02T00:00:00Z');
      expect(result.siteIds).to.include.members([
        'old-primary-site-id', 'new-secondary-site-id', 'third-site-id',
      ]);
    });

    it('clears site_id when a pending brand passes baseSiteId: null (LLMO-5870)', async () => {
      const client = createCapturingClient({
        brands: [
          // 1st call: select current row — pending brand currently holds a site
          { data: { site_id: 'existing-site-id', status: 'pending' }, error: null },
          // 2nd call: update succeeds
          { data: { id: BRAND_ID }, error: null },
          // 3rd call: getBrandById re-fetch
          { data: makeBrandRow({ site_id: null, status: 'pending' }), error: null },
        ],
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: null },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal(null);
    });

    it('ignores baseSiteId: null on a non-pending (active) brand — never strips a live anchor (LLMO-5870)', async () => {
      const client = createCapturingClient({
        brands: [
          // 1st call: select current row — active brand holds a site
          { data: { site_id: 'existing-site-id', status: 'active' }, error: null },
          // 2nd call: update succeeds
          { data: { id: BRAND_ID }, error: null },
          // 3rd call: getBrandById re-fetch
          { data: makeBrandRow({ site_id: 'existing-site-id', status: 'active' }), error: null },
        ],
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: null },
        postgrestClient: client,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row).to.not.have.property('site_id');
    });

    it('re-points site_id when a pending brand passes a different baseSiteId (LLMO-5870)', async () => {
      const client = createCapturingClient({
        brands: [
          // 1st call: select current row — pending brand already holds a site
          { data: { site_id: 'existing-site-id', status: 'pending' }, error: null },
          // 2nd call: update succeeds
          { data: { id: BRAND_ID }, error: null },
          // 3rd call: getBrandById re-fetch
          { data: makeBrandRow({ site_id: 'different-site-id', status: 'pending' }), error: null },
        ],
        sites: { data: { id: 'different-site-id' }, error: null }, // site belongs to org
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'different-site-id' },
        postgrestClient: client,
      });

      expect(client.capturedCalls.rpc[0].args.p_site_id).to.equal('different-site-id');
    });

    it('throws 409 when a pending brand re-points onto a site held by another brand (LLMO-5870)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          // 1st call: select current row — pending brand already holds a site
          { data: { site_id: 'existing-site-id', status: 'pending' }, error: null },
          // 2nd call: update fails with unique constraint
          { data: null, error: { code: '23505', message: 'brands_base_site_unique' } },
        ],
        sites: { data: { id: 'taken-site-id' }, error: null }, // site belongs to org
      });

      const err = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'taken-site-id' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.message).to.equal('This site is already the primary URL for another brand');
      expect(err.status).to.equal(409);
      expect(err.code).to.equal('siteUrlTaken');
    });

    it('fails closed by throwing when the current brand state read errors (LLMO-5556)', async () => {
      // PostgREST returns { data: null, error } instead of throwing. Without the
      // guard, `current` is null so the block would treat the brand as having no
      // site_id and re-point the immutable site_id on a transient read failure.
      const client = createCapturingClient({
        brands: [
          // 1st call: select current site_id fails
          { data: null, error: { message: 'connection reset' } },
        ],
      });

      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { baseSiteId: 'some-site-id' },
        postgrestClient: client,
      })).to.be.rejectedWith(/^Failed to read current brand state$/);

      // The update must not run — site_id must never be patched on a read failure.
      expect(client.capturedCalls.update).to.have.lengthOf(0);
    });

    it('successfully updates scalar fields (name, status, origin, description, vertical)', async () => {
      const fullBrandRow = makeBrandRow({
        name: 'NewName',
        status: 'pending',
        origin: 'ai',
        description: 'new desc',
        vertical: 'Finance',
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: fullBrandRow, error: null },
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          name: 'NewName',
          status: 'pending',
          origin: 'ai',
          description: 'new desc',
          vertical: 'Finance',
        },
        postgrestClient,
      });

      expect(result).to.include({ name: 'NewName', status: 'pending' });
    });

    it('normalizes brand guidance fields in update patch', async () => {
      // No baseSiteId/status/expectedUpdatedAt here, so there is no pre-read: the
      // 1st brands call IS the UPDATE's own RETURNING. Since this PATCH touches no
      // child-table collection, updateBrand returns straight off this row (no
      // follow-up read at all) — so it must already carry the applied values, the
      // same way a real `Prefer: return=representation` response would.
      const client = createCapturingClient({
        brands: [
          {
            data: makeBrandRow({
              brand_context: null,
              mention_sentiment_guidance: 'Keep this guidance',
              business_goals: 'Grow modular sofa share',
            }),
            error: null,
          },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          brandContext: null,
          mentionSentimentGuidance: '  Keep this guidance  ',
          businessGoals: '  Grow modular sofa share  ',
        },
        postgrestClient: client,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row.brand_context).to.equal(null);
      expect(brandsUpdate.row.mention_sentiment_guidance).to.equal('Keep this guidance');
      expect(brandsUpdate.row.business_goals).to.equal('Grow modular sofa share');
      expect(result.brandContext).to.equal(null);
      expect(result.mentionSentimentGuidance).to.equal('Keep this guidance');
      expect(result.businessGoals).to.equal('Grow modular sofa share');
    });

    it('sets brand_context_status to active, ignores an echoed pending and rejects unknown values', async () => {
      const update = async (updates) => {
        const client = createCapturingClient({
          brands: [{ data: makeBrandRow({ brand_context: 'Same', brand_context_status: 'pending' }), error: null }],
        });
        await updateBrand({
          organizationId: ORG_ID, brandId: BRAND_ID, updates, postgrestClient: client,
        });
        return client.capturedCalls.update.find((c) => c.table === 'brands').row;
      };

      expect((await update({ brandContext: 'Edited', brandContextStatus: 'active' })).brand_context_status)
        .to.equal('active');
      expect(await update({ brandContext: 'Same', brandContextStatus: 'pending' }))
        .to.not.have.property('brand_context_status');
      expect(await update({ brandContext: 'Same' })).to.not.have.property('brand_context_status');
      // LLMO-9424: changed text is the customer's, whatever status is sent.
      expect((await update({ brandContext: 'Edited' })).brand_context_status).to.equal('active');
      expect((await update({ brandContext: 'Edited', brandContextStatus: 'pending' })).brand_context_status)
        .to.equal('active');

      const caught = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandContextStatus: 'draft' },
        postgrestClient: createCapturingClient({ brands: [] }),
      }).catch((e) => e);
      expect(caught.status).to.equal(400);
      expect(caught.message).to.equal("brandContextStatus must be 'pending' or 'active'");
    });

    it('sets brand_context_status active when brandContext is cleared, even if pending is echoed', async () => {
      for (const updates of [{ brandContext: null }, { brandContext: '   ', brandContextStatus: 'pending' }]) {
        const client = createCapturingClient({
          brands: [{ data: makeBrandRow({ brand_context: null }), error: null }],
        });
        // eslint-disable-next-line no-await-in-loop
        await updateBrand({
          organizationId: ORG_ID, brandId: BRAND_ID, updates, postgrestClient: client,
        });
        const { row } = client.capturedCalls.update.find((c) => c.table === 'brands');
        expect(row.brand_context).to.equal(null);
        expect(row.brand_context_status).to.equal('active');
      }
    });

    it('omits brand guidance columns in update patch when fields are omitted', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { id: BRAND_ID }, error: null },
          {
            data: makeBrandRow({
              description: 'new desc',
              brand_context: 'Existing context',
              mention_sentiment_guidance: 'Existing guidance',
            }),
            error: null,
          },
        ],
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { description: 'new desc' },
        postgrestClient: client,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row).to.not.have.property('brand_context');
      expect(brandsUpdate.row).to.not.have.property('mention_sentiment_guidance');
    });

    it('successfully updates region and urls', async () => {
      const fullBrandRow = makeBrandRow({
        regions: ['US'],
        brand_sites: [{ site_id: 'new-site-uuid', paths: [], sites: { base_url: 'https://new.com' } }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: fullBrandRow, error: null },
          { data: fullBrandRow, error: null },
        ],
        sites: { data: [{ id: 'new-site-uuid', base_url: 'https://new.com' }], error: null },
        brand_sites: { data: null, error: null },
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          region: ['US'],
          urls: [{ value: 'https://new.com' }],
        },
        postgrestClient,
      });

      expect(result.region).to.deep.equal(['US']);
      expect(result.urls).to.deep.equal([
        {
          value: 'https://new.com',
          onboarded: true,
          siteId: 'new-site-uuid',
          source: 'customer',
          status: 'active',
        },
      ]);
    });

    it('successfully updates socialAccounts and earnedContent', async () => {
      const fullBrandRow = makeBrandRow({
        brand_social_accounts: [{ url: 'https://twitter.com/new', regions: [] }],
        brand_earned_sources: [{ name: 'Blog', url: 'https://blog.new.com', regions: [] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID }, error: null },
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          socialAccounts: [{ url: 'https://twitter.com/new' }],
          earnedContent: [{ name: 'Blog', url: 'https://blog.new.com' }],
        },
        postgrestClient,
      });

      expect(result.socialAccounts).to.deep.equal([{
        url: 'https://twitter.com/new', regions: [], source: 'customer', status: 'active',
      }]);
      expect(result.earnedContent).to.deep.equal([{ name: 'Blog', url: 'https://blog.new.com', regions: [] }]);
    });

    it('successfully updates brandAliases with regions', async () => {
      const fullBrandRow = makeBrandRow({
        brand_aliases: [{ alias: 'TB', regions: ['US'] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID }, error: null },
          { data: fullBrandRow, error: null },
        ],
        brand_aliases: { data: null, error: null },
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandAliases: [{ name: 'TB', regions: ['US'] }] },
        postgrestClient,
        updatedBy: 'user@test.com',
      });

      expect(result.brandAliases).to.deep.equal([{ name: 'TB', regions: ['US'] }]);
    });

    it('replaces all aliases when updated (deleted aliases are removed)', async () => {
      // Only 'NewAlias' is in the update — 'OldAlias' should be gone
      const fullBrandRow = makeBrandRow({
        brand_aliases: [{ alias: 'OldAlias', regions: [] }],
      });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID }, error: null },
          { data: fullBrandRow, error: null },
        ],
        brand_aliases: { data: null, error: null },
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandAliases: [{ name: 'NewAlias' }] },
        postgrestClient,
      });

      // The canonical replacement wins even while the reader still has OldAlias.
      expect(result.brandAliases).to.deep.equal([{ name: 'NewAlias', regions: [] }]);
    });

    it('appends a single alias without deleting the stored ones', async () => {
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow(), error: null },
          { data: makeBrandRow(), error: null },
        ],
        brand_aliases: [
          { data: null, error: null },
          {
            data: [{ alias: 'Concurrent', regions: ['US'] }, { alias: 'AIR', regions: [] }],
            error: null,
          },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { description: 'Renamed' },
        appendBrandAlias: { name: 'AIR', regions: [] },
        postgrestClient: client,
        updatedBy: 'user@test.com',
      });

      const { capturedCalls } = client;
      expect(capturedCalls.delete.filter((c) => c.table === 'brand_aliases')).to.be.empty;
      expect(capturedCalls.upsert.filter((c) => c.table === 'brand_aliases')).to.deep.equal([{
        table: 'brand_aliases',
        row: [{
          alias: 'AIR',
          regions: [],
          organization_id: ORG_ID,
          brand_id: BRAND_ID,
          updated_by: 'user@test.com',
        }],
        opts: { onConflict: 'brand_id,alias', ignoreDuplicates: true },
      }]);
      expect(result.brandAliases).to.deep.equal([
        { name: 'Concurrent', regions: ['US'] },
        { name: 'AIR', regions: [] },
      ]);
    });

    it('appends the alias when the edit sends null aliases', async () => {
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow(), error: null },
          { data: makeBrandRow(), error: null },
        ],
        brand_aliases: [
          { data: null, error: null },
          { data: [{ alias: 'AIR', regions: [] }], error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandAliases: null },
        appendBrandAlias: { name: 'AIR', regions: [] },
        postgrestClient: client,
      });

      expect(client.capturedCalls.delete.filter((c) => c.table === 'brand_aliases')).to.be.empty;
      expect(client.capturedCalls.upsert.filter((c) => c.table === 'brand_aliases')).to.have.length(1);
      expect(result.brandAliases).to.deep.equal([{ name: 'AIR', regions: [] }]);
    });

    it('ignores the appended alias when the edit replaces the aliases itself', async () => {
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow(), error: null },
          { data: makeBrandRow(), error: null },
        ],
        brand_aliases: { data: null, error: null },
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandAliases: [{ name: 'Fox' }] },
        appendBrandAlias: { name: 'AIR', regions: [] },
        postgrestClient: client,
      });

      expect(client.capturedCalls.delete.filter((c) => c.table === 'brand_aliases')).to.have.length(1);
      expect(result.brandAliases).to.deep.equal([{ name: 'Fox', regions: [] }]);
    });

    it('throws when appending an alias fails', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID }, error: null },
          { data: makeBrandRow(), error: null },
        ],
        brand_aliases: { data: null, error: { message: 'boom' } },
      });

      await expect(updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { description: 'Renamed' },
        appendBrandAlias: { name: 'AIR', regions: [] },
        postgrestClient,
      })).to.be.rejectedWith('Failed to add brand alias: boom');
    });

    it('skips syncBrandSites when all urls filter to empty', async () => {
      const fullBrandRow = makeBrandRow();

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID }, error: null },
          { data: fullBrandRow, error: null },
        ],
        brand_sites: { data: null, error: null },
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { urls: [{ value: '' }, { value: null }] },
        postgrestClient,
      });

      expect(result.urls).to.deep.equal([]);
    });

    it('handles null region in updates', async () => {
      const fullBrandRow = makeBrandRow({ regions: [] });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: { id: BRAND_ID }, error: null },
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { region: null },
        postgrestClient,
      });
      expect(result.region).to.deep.equal([]);
    });

    it('handles non-string region values in updates', async () => {
      // region-only patch: no child-table collection touched, so updateBrand
      // returns straight off the UPDATE's own RETURNING row (1st/only brands call)
      // — no follow-up read.
      const fullBrandRow = makeBrandRow({ regions: ['42'] });

      const postgrestClient = createTableMockClient({
        brands: [
          { data: fullBrandRow, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { region: [42] },
        postgrestClient,
      });
      expect(result.region).to.deep.equal(['42']);
    });

    it('normalizes GL to US on update, case-insensitively and whitespace-trimmed (#3168)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow({ regions: ['US', 'DE'] }), error: null },
        ],
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { region: ['GL', ' gl ', 'DE'] },
        postgrestClient: client,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row.regions).to.deep.equal(['US', 'DE']);
    });

    it('leaves non-GL region values untouched on update', async () => {
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow({ regions: ['FR'] }), error: null },
        ],
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { region: ['FR'] },
        postgrestClient: client,
      });

      const brandsUpdate = client.capturedCalls.update.find((c) => c.table === 'brands');
      expect(brandsUpdate.row.regions).to.deep.equal(['FR']);
    });

    describe('competitor alias reconciliation', () => {
      const rival = (overrides = {}) => ({
        id: 'rival-id',
        name: 'Rival',
        url: 'https://rival.example',
        aliases: ['Stored Alias'],
        regions: [],
        source: 'customer',
        status: 'active',
        ...overrides,
      });
      const save = (rows, competitors, responses = [], finalRows = null) => {
        const writtenRows = new Map(rows.map((row) => [row.name, row]));
        responses.flatMap(({ data }) => (Array.isArray(data) ? data : [])).forEach((data) => {
          if (data.name) {
            writtenRows.set(data.name, data);
          } else {
            const removed = rows.find((row) => row.id === data.id);
            if (removed) {
              writtenRows.delete(removed.name);
            }
          }
        });
        const client = createCapturingClient({
          brands: [
            { data: makeBrandRow({ competitors: rows }), error: null },
            { data: makeBrandRow({ competitors: rows }), error: null },
            {
              data: makeBrandRow({
                competitors: finalRows || [...writtenRows.values()],
                updated_at: '2026-01-03T00:00:00Z',
              }),
              error: null,
            },
          ],
          competitors: responses.map((response) => ({
            ...response,
            data: Array.isArray(response.data) && response.data[0]?.name
              ? response.data[0] : response.data,
          })),
        });
        return {
          client,
          result: updateBrand({
            organizationId: ORG_ID,
            brandId: BRAND_ID,
            updates: { competitors },
            postgrestClient: client,
            updatedBy: 'editor',
          }),
        };
      };

      [null, '', 'https://user:password@rival.example'].forEach((url) => {
        it(`rejects explicit invalid URL ${JSON.stringify(url)} before any configuration write`, async () => {
          const { client, result } = save([rival()], [{ name: 'Rival', url }]);
          await expect(result).to.be.rejectedWith('Competitor "Rival"');
          expect(client.capturedCalls.update).to.deep.equal([]);
          expect(client.capturedCalls.insert).to.deep.equal([]);
          expect(client.capturedCalls.delete).to.deep.equal([]);
          expect(client.capturedCalls.upsert).to.deep.equal([]);
        });
      });

      it('omits URL from a guarded alias edit while retaining identity and concurrency predicates', async () => {
        const stored = rival({ updated_at: '2026-10-16T08:00:00Z' });
        const { client, result } = save([stored], [{ name: 'Rival', aliases: ['New'] }], [{
          data: [rival({ aliases: ['New'] })], error: null,
        }]);
        await result;
        const patch = client.capturedCalls.update.find((call) => call.table === 'competitors').row;
        expect(patch).not.to.have.property('url');
        expect(client.capturedCalls.upsert).to.deep.equal([]);
        [
          ['id', 'rival-id'], ['organization_id', ORG_ID], ['brand_id', BRAND_ID],
          ['name', 'Rival'], ['source', 'customer'], ['status', 'active'],
          ['url', 'https://rival.example'], ['updated_at', stored.updated_at],
        ].forEach(([col, val]) => {
          expect(client.capturedCalls.eq).to.deep.include({ table: 'competitors', col, val });
        });
      });

      [[{ name: 'Rival' }], ['Rival']].forEach((competitors) => {
        it(`preserves omitted URL and aliases for ${JSON.stringify(competitors)}`, async () => {
          const { client, result } = save([rival()], competitors);
          const saved = (await result).competitors[0];
          expect(saved).to.include({ url: 'https://rival.example' });
          expect(saved.aliases).to.deep.equal(['Stored Alias']);
          expect(client.capturedCalls.update.filter((c) => c.table === 'competitors')).to.deep.equal([]);
          expect(client.capturedCalls.delete).to.deep.equal([]);
          expect(client.capturedCalls.insert).to.deep.equal([]);
        });
      });

      it('returns stored bound competitor regions without rewriting omitted discoveries', async () => {
        const row = makeBrandRow({
          semrush_sub_workspace_id: 'bound-workspace',
          competitors: [rival({ source: 'discovered', regions: ['US'] })],
        });
        const client = createCapturingClient({
          brands: [
            { data: row, error: null },
            { data: row, error: null },
            { data: { ...row, updated_at: '2026-01-04T00:00:00Z' }, error: null },
          ],
        });
        const result = await updateBrand({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          updates: { competitors: [] },
          postgrestClient: client,
        });
        expect(result.competitors[0]).to.include({ source: 'discovered', status: 'active' });
        expect(result.competitors[0].aliases).to.deep.equal(['Stored Alias']);
        expect(result.competitors[0].regions).to.deep.equal(['US']);
        expect(result.updatedAt).to.equal('2026-01-04T00:00:00Z');
        expect(client.from.getCalls().some((call) => call.args[0] === 'competitors')).to.equal(false);
      });

      ['customer', 'ai_generated', 'discovered'].forEach((source) => {
        it(`replaces and clears aliases while retaining ${source} provenance`, async () => {
          for (const aliases of [[' New Alias ', 'new alias', 'Other'], []]) {
            const normalized = aliases.length ? ['New Alias', 'Other'] : [];
            const stored = rival({ source });
            const returned = rival({ source, aliases: normalized });
            const { client, result } = save([stored], [{
              name: 'Rival', aliases, source: 'customer', status: 'ignored',
            }], [{ data: [returned], error: null }]);
            // eslint-disable-next-line no-await-in-loop
            const response = await result;
            expect(response.competitors[0]).to.include({ source, status: 'active' });
            expect(response.competitors[0].aliases).to.deep.equal(normalized);
            expect(response.competitors[0]).not.to.have.property('id');
            expect(client.capturedCalls.update.filter((c) => c.table === 'competitors')).to.deep.equal([{
              table: 'competitors',
              row: {
                aliases: normalized,
                regions: [],
                updated_by: 'editor',
              },
            }]);
            expect(client.capturedCalls.upsert).to.deep.equal([]);
            expect(client.capturedCalls.delete).to.deep.equal([]);
            expect(client.capturedCalls.insert).to.deep.equal([]);
          }
        });
      });

      const casSource = (client) => client.capturedCalls.eq
        .filter((c) => c.table === 'competitors' && c.col === 'source').map((c) => c.val);

      [
        ['URL', { url: 'https://new-rival.example' }],
        ['regions', { regions: ['US'] }],
      ].forEach(([label, entryFields]) => {
        it(`flips ai_generated to customer when the ${label} changes, keeping the CAS on the stored source`, async () => {
          const stored = rival({ source: 'ai_generated' });
          const { client, result } = save([stored], [{ name: 'Rival', ...entryFields }], [{
            data: [rival({ source: 'customer', ...entryFields })], error: null,
          }]);
          await result;
          const patch = client.capturedCalls.update.find((c) => c.table === 'competitors').row;
          expect(patch).to.include({ source: 'customer' });
          ['id', 'organization_id', 'brand_id', 'name'].forEach((key) => {
            expect(patch).not.to.have.property(key);
          });
          expect(casSource(client)).to.deep.equal(['ai_generated']);
        });
      });

      it('flips discovered to customer when the URL changes', async () => {
        const url = 'https://new-rival.example';
        const { client, result } = save([rival({ source: 'discovered' })], [{ name: 'Rival', url }], [{
          data: [rival({ source: 'customer', url })], error: null,
        }]);
        await result;
        expect(client.capturedCalls.update.find((c) => c.table === 'competitors').row)
          .to.include({ source: 'customer' });
      });

      [
        ['regions differ only in case and order', { regions: ['us', 'DE'] }, ['DE', 'US']],
        ['the entry omits regions', { aliases: ['New'] }, ['US']],
      ].forEach(([label, entryFields, storedRegions]) => {
        it(`keeps ai_generated provenance when ${label}`, async () => {
          const stored = rival({ source: 'ai_generated', regions: storedRegions });
          const { client, result } = save([stored], [{ name: 'Rival', ...entryFields }], [{
            data: [rival({ source: 'ai_generated', ...entryFields })], error: null,
          }]);
          await result;
          const patch = client.capturedCalls.update.find((c) => c.table === 'competitors').row;
          expect(patch).not.to.have.property('source');
        });
      });

      it('keeps customer source and omits source from the patch when a customer row changes URL', async () => {
        const { client, result } = save([rival()], [{ name: 'Rival', url: 'https://new-rival.example' }], [{
          data: [rival({ url: 'https://new-rival.example' })], error: null,
        }]);
        await result;
        const patch = client.capturedCalls.update.find((c) => c.table === 'competitors').row;
        expect(patch).not.to.have.property('source');
      });

      it('protects every inactive lifecycle from source-less echoes and omission', async () => {
        const rows = ['pending', 'ignored', 'deleted', 'expired'].flatMap((status) => [
          rival({ id: `${status}-customer`, name: `${status}-customer`, status }),
          rival({
            id: `${status}-ai`, name: `${status}-ai`, source: 'ai_generated', status,
          }),
        ]);
        const { client, result } = save(rows, rows.slice(0, 4).map((row) => ({
          name: row.name, aliases: ['Spoof'], status: 'active',
        })));
        expect((await result).competitors).to.deep.equal([]);
        expect(client.from.getCalls().some((call) => call.args[0] === 'competitors')).to.equal(false);
      });

      it('removes only omitted active customer rows and retains omitted active discoveries', async () => {
        const rows = [
          rival(),
          rival({ id: 'ai', name: 'AI Rival', source: 'ai_generated' }),
          rival({ id: 'pending', name: 'Pending Rival', status: 'pending' }),
        ];
        const { client, result } = save(rows, [], [{ data: [{ id: 'rival-id' }], error: null }]);
        expect((await result).competitors.map((c) => c.name)).to.deep.equal(['AI Rival']);
        expect(client.capturedCalls.delete).to.deep.equal([{ table: 'competitors' }]);
        expect(client.capturedCalls.in).to.deep.equal([
          { table: 'competitors', col: 'id', val: ['rival-id'] },
        ]);
        expect(client.capturedCalls.eq).to.deep.include({
          table: 'competitors', col: 'status', val: 'active',
        });
        expect(client.capturedCalls.eq).to.deep.include({
          table: 'competitors', col: 'source', val: 'customer',
        });
      });

      it('inserts case-variant names separately with customer provenance despite spoofing', async () => {
        const newRow = rival({ id: 'new-id', name: 'rival', aliases: [] });
        const { client, result } = save([rival({ source: 'discovered' })], [{
          name: 'rival', url: 'https://lower.example', source: 'ai_generated', status: 'pending',
        }], [{ data: [newRow], error: null }]);
        expect((await result).competitors.map((c) => c.name)).to.deep.equal(['Rival', 'rival']);
        expect(client.capturedCalls.insert[0].row).to.have.lengthOf(1);
        expect(client.capturedCalls.insert[0].row[0]).to.include({
          name: 'rival', source: 'customer', status: 'active',
        });
        expect(client.capturedCalls.upsert).to.deep.equal([]);
      });

      it('returns writer-authoritative aliases rather than requested aliases', async () => {
        const { result } = save([rival()], [{ name: 'Rival', aliases: ['Requested'] }], [{
          data: [rival({ aliases: ['Authoritative'] })], error: null,
        }]);
        expect((await result).competitors[0].aliases).to.deep.equal(['Authoritative']);
      });

      it('inserts URL-bearing entries and uses the first exact duplicate', async () => {
        const returned = rival({ name: 'String Rival', aliases: [] });
        const { client, result } = save([], [
          { name: 'String Rival', url: 'https://string.example' },
          { name: 'String Rival', url: 'https://second.example', aliases: ['Second occurrence'] },
        ], [{ data: [returned], error: null }]);
        expect((await result).competitors[0].aliases).to.deep.equal([]);
        expect(client.capturedCalls.insert.filter((call) => call.table === 'competitors'))
          .to.have.lengthOf(1);
        expect(client.capturedCalls.insert[0].row).to.have.lengthOf(1);
        expect(client.capturedCalls.insert[0].row[0]).to.include({ name: 'String Rival' });
        expect(client.capturedCalls.insert[0].row[0].aliases).to.deep.equal([]);
      });

      ['delete', 'insert', 'refresh'].forEach((failure) => {
        it(`surfaces a ${failure} error without reporting a recovered conflict`, async () => {
          const row = makeBrandRow({ competitors: failure === 'delete' ? [rival()] : [] });
          const success = { data: row, error: null };
          const client = createCapturingClient({
            brands: [success, success, { data: null, error: { message: 'writer failure' } }],
            competitors: { data: null, error: { message: 'writer failure' } },
          });
          const error = await updateBrand({
            organizationId: ORG_ID,
            brandId: BRAND_ID,
            updates: { competitors: failure === 'insert' ? [{ name: 'New', url: 'https://new.example' }] : [] },
            postgrestClient: client,
          }).then(() => null, (caught) => caught);
          expect(error.message).to.include({
            delete: 'Failed to clear competitors',
            insert: 'Failed to sync competitors',
            refresh: 'Failed to refresh competitor configuration',
          }[failure]);
          expect(error).not.to.have.property('competitorRecovery');
        });
      });

      [true, false].forEach((echoUnchanged) => {
        it(`excludes a concurrently rejected ${echoUnchanged ? 'unchanged' : 'omitted'} discovery`, async () => {
          const discovery = rival({ id: 'discovery', name: 'Discovery', source: 'discovered' });
          const changed = rival({ aliases: ['New'] });
          const entries = [{ name: 'Rival', aliases: ['New'] }];
          if (echoUnchanged) {
            entries.push(discovery);
          }
          const { client, result } = save(
            [rival(), discovery],
            entries,
            [{ data: [changed], error: null }],
            [changed, { ...discovery, status: 'ignored' }],
          );
          const response = await result;
          expect(response.competitors.map((row) => row.name)).to.deep.equal(['Rival']);
          expect(response.competitors[0].aliases).to.deep.equal(['New']);
          expect(response.updatedAt).to.equal('2026-01-03T00:00:00Z');
          expect(client.capturedCalls.upsert).to.deep.equal([]);
          expect(client.capturedCalls.update.filter((call) => call.table === 'competitors'))
            .to.have.lengthOf(1);
          expect(client.from.withArgs('brands').callCount).to.equal(3);
          expect(client.capturedCalls.eq).to.deep.include({
            table: 'brands', col: 'updated_at', val: makeBrandRow().updated_at,
          });
        });
      });

      it('fails explicitly when the guarded final parent snapshot conflicts', async () => {
        const client = createCapturingClient({
          brands: [
            { data: makeBrandRow({ competitors: [rival()] }), error: null },
            { data: makeBrandRow({ competitors: [rival()] }), error: null },
            { data: null, error: null },
          ],
        });
        try {
          await updateBrand({
            organizationId: ORG_ID,
            brandId: BRAND_ID,
            updates: { competitors: [{ name: 'Rival' }] },
            postgrestClient: client,
          });
          expect.fail('Expected a conflict');
        } catch (error) {
          expect(error).to.include({ status: 409, code: 'brand_stale_write' });
        }
        expect(client.capturedCalls.update.filter((call) => call.table === 'brands'))
          .to.have.lengthOf(2);
      });

      it('retains the writer removal baseline internally after a committed delete conflicts', async () => {
        const original = [rival({ url: 'https://rival.example' })];
        const client = createCapturingClient({
          brands: [
            { data: makeBrandRow({ competitors: original }), error: null },
            { data: makeBrandRow({ competitors: original }), error: null },
            { data: null, error: null },
          ],
          competitors: { data: [{ id: 'rival-id' }], error: null },
        });
        let conflict;
        try {
          await updateBrand({
            organizationId: ORG_ID,
            brandId: BRAND_ID,
            updates: { competitors: [] },
            postgrestClient: client,
          });
        } catch (error) {
          conflict = error;
        }
        expect(conflict).to.include({ status: 409, code: 'brand_stale_write' });
        expect(client.capturedCalls.delete).to.deep.equal([{ table: 'competitors' }]);
        const baseline = conflict.competitorRecovery.previousCompetitors;
        expect(baseline).to.deep.equal(original.map(({ id: _, ...entry }) => entry));
        expect(Object.keys(conflict)).not.to.include('competitorRecovery');

        // The successful DELETE has committed before the independent final parent CAS.
        const { result } = save([], []);
        const retry = await result;
        expect(retry.competitors).to.deep.equal([]);
        const benchmarks = [{
          id: 'owned-rival',
          main_brand: false,
          brand_name: 'Rival',
          domain: 'rival.example',
          brand_aliases: ['rival', 'Stored Alias'],
        }];
        const transport = {
          listBenchmarks: sinon.stub().callsFake(async () => ({ aio_benchmarks: benchmarks })),
          deleteBenchmarks: sinon.stub().callsFake(async () => benchmarks.splice(0, 1)),
        };
        await syncCompetitorBenchmarksForProject(
          transport,
          'owned-workspace',
          'owned-project',
          retry.competitors,
          removedCompetitors([], retry.competitors),
          'us',
          undefined,
          new Set(),
          [],
        );
        expect(transport.listBenchmarks).to.not.have.been.called;
        expect(transport.deleteBenchmarks).to.not.have.been.called;
        await syncCompetitorBenchmarksForProject(
          transport,
          'owned-workspace',
          'owned-project',
          retry.competitors,
          removedCompetitors(baseline, retry.competitors),
          'us',
          undefined,
          new Set(),
          baseline,
        );
        expect(transport.deleteBenchmarks)
          .to.have.been.calledOnceWith('owned-workspace', 'owned-project', ['owned-rival']);
        expect(benchmarks).to.deep.equal([]);
      });

      [
        ['delete', [], { data: [], error: null }],
        ['insert', [{ name: 'New', url: 'https://new.example' }], { data: null, error: { code: '23505' } }],
      ].forEach(([operation, entries, response]) => {
        it(`fails explicitly on a concurrent ${operation} conflict without an upsert fallback`, async () => {
          const { client, result } = save([rival()], entries, [response]);
          let error;
          try {
            await result;
          } catch (caught) {
            error = caught;
          }
          expect(error).to.include({ status: 409, code: 'brand_stale_write' });
          expect(error.competitorRecovery).to.equal(undefined);
          expect(client.capturedCalls.upsert).to.deep.equal([]);
        });
      });

      it('fails without mutation when a guarded competitor update loses a race', async () => {
        const { client, result } = save([rival()], [{ name: 'Rival', aliases: ['New'] }], [{
          data: null,
          error: null,
        }]);
        const error = await result.then(() => null, (caught) => caught);
        expect(error).to.include({ status: 409, code: 'brand_stale_write' });
        expect(error.competitorRecovery).to.equal(undefined);
        expect(client.capturedCalls.update.find((call) => call.table === 'competitors').row)
          .not.to.have.any.keys('source', 'status', 'url');
        expect(client.capturedCalls.upsert).to.deep.equal([]);
      });

      it('retains the original baseline and settles other child writes after a partial row conflict', async () => {
        const original = [rival(), rival({ id: 'later-id', name: 'Later' })];
        let releaseAliases;
        const aliases = new Promise((resolve) => {
          releaseAliases = resolve;
        });
        const client = createCapturingClient({
          brands: { data: makeBrandRow({ competitors: original }), error: null },
          competitors: [
            { data: rival({ aliases: ['New'] }), error: null },
            { data: null, error: null },
          ],
          brand_aliases: aliases,
        });
        const onParentWritten = sinon.spy();
        let settled = false;
        const result = updateBrand({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          updates: {
            competitors: [{ name: 'Rival', aliases: ['New'] }, { name: 'Later', aliases: ['New'] }],
            brandAliases: [],
          },
          postgrestClient: client,
          onParentWritten,
        }).catch((error) => {
          settled = true;
          return error;
        });
        await new Promise((resolve) => {
          setImmediate(resolve);
        });
        expect(settled).to.equal(false);
        releaseAliases({ data: [], error: null });
        const error = await result;
        expect(error).to.include({ status: 409, code: 'brand_stale_write' });
        expect(onParentWritten).to.have.been.calledOnce;
        expect(error.competitorRecovery.previousCompetitors)
          .to.deep.equal(original.map(({ id: _, ...entry }) => entry));
        expect(client.capturedCalls.update.filter((entry) => entry.table === 'brands'))
          .to.have.length(1);
      });

      it('reads current writer aliases without mutating tokens or publishing ignored competitors', async () => {
        const client = createCapturingClient({
          brands: {
            data: makeBrandRow({
              updated_at: 'writer-token',
              semrush_sub_workspace_id: 'owned-workspace',
              competitors: [
                rival({ source: 'discovered', aliases: ['Current'] }),
                rival({ id: 'ignored-id', name: 'Ignored', status: 'ignored' }),
              ],
            }),
            error: null,
          },
        });
        const result = await getBrandCompetitorRecoveryState({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          semrushSubWorkspaceId: 'owned-workspace',
          postgrestClient: client,
        });
        expect(result.updatedAt).to.equal('writer-token');
        expect(result.competitors).to.deep.equal([{
          name: 'Rival',
          url: 'https://rival.example',
          regions: [],
          aliases: ['Current'],
          source: 'discovered',
          status: 'active',
        }]);
        expect(client.capturedCalls.update).to.deep.equal([]);
        expect(client.capturedCalls.select).to.have.length(1);
        [
          ['id', BRAND_ID], ['organization_id', ORG_ID],
          ['status', 'active'], ['semrush_sub_workspace_id', 'owned-workspace'],
        ].forEach(([column, value]) => {
          expect(client.capturedCalls.eq).to.deep.include({ table: 'brands', col: column, val: value });
        });
      });

      it('fails closed when the current writer token, binding or lifecycle no longer matches', async () => {
        const client = createCapturingClient({ brands: { data: null, error: null } });
        const result = await getBrandCompetitorRecoveryState({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          semrushSubWorkspaceId: 'owned-workspace',
          expectedUpdatedAt: 'old-token',
          postgrestClient: client,
        });
        expect(result).to.equal(null);
        expect(client.capturedCalls.select).to.have.length(1);
        expect(client.capturedCalls.eq).to.deep.include({
          table: 'brands', col: 'updated_at', val: 'old-token',
        });
        expect(client.capturedCalls.update).to.deep.equal([]);
      });

      it('surfaces primary read errors without attempting a mutation', async () => {
        const client = createCapturingClient({
          brands: { data: null, error: { message: 'primary unavailable' } },
        });
        await expect(getBrandCompetitorRecoveryState({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          semrushSubWorkspaceId: 'owned-workspace',
          postgrestClient: client,
        })).to.be.rejectedWith('Failed to read competitor recovery state: primary unavailable');
        expect(client.capturedCalls.update).to.deep.equal([]);
      });

      it('does not query an unbound brand for recovery', async () => {
        const client = createCapturingClient({});
        expect(await getBrandCompetitorRecoveryState({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          semrushSubWorkspaceId: null,
          postgrestClient: client,
        })).to.equal(null);
        expect(client.from).not.to.have.been.called;
      });

      it('recovers pointerless v2 state from current owned live project workspaces', async () => {
        const workspaceId = '22222222-2222-4222-8222-222222222222';
        const projectId = '33333333-3333-4333-8333-333333333333';
        const client = createCapturingClient({
          brands: {
            data: makeBrandRow({ semrush_sub_workspace_id: null, updated_at: 'writer-token' }),
          },
          brand_to_semrush_projects: {
            data: [{
              brand_id: BRAND_ID, semrush_workspace_id: workspaceId, semrush_project_id: projectId,
            }],
            count: 1,
          },
        });
        const result = await getBrandCompetitorRecoveryState({
          organizationId: ORG_ID,
          brandId: BRAND_ID,
          semrushSubWorkspaceId: null,
          serenityV2: true,
          postgrestClient: client,
          expectedUpdatedAt: 'writer-token',
        });
        expect(result.projectGroups.get(workspaceId)[0].semrush_project_id).to.equal(projectId);
        expect(client.capturedCalls.eq.some(({ col }) => col === 'semrush_sub_workspace_id'))
          .to.equal(false);
        expect(client.capturedCalls.eq).to.deep.include({
          table: 'brands', col: 'updated_at', val: 'writer-token',
        });
        expect(client.capturedCalls.update).to.deep.equal([]);
      });

      it('preserves confirmed-empty v2 recovery state without requiring a workspace pointer', async () => {
        const client = createCapturingClient({
          brands: { data: makeBrandRow({ semrush_sub_workspace_id: null }) },
          brand_to_semrush_projects: { data: [], count: 0 },
        });
        const result = await getBrandCompetitorRecoveryState({
          organizationId: ORG_ID, brandId: BRAND_ID, serenityV2: true, postgrestClient: client,
        });
        expect(result.projectGroups).to.be.instanceOf(Map);
        expect(result.projectGroups.size).to.equal(0);
      });

      it('preserves inactive v2 lifecycle state without reading project inventory', async () => {
        const client = createCapturingClient({
          brands: { data: makeBrandRow({ status: 'ignored', semrush_sub_workspace_id: null }) },
        });
        const result = await getBrandCompetitorRecoveryState({
          organizationId: ORG_ID, brandId: BRAND_ID, serenityV2: true, postgrestClient: client,
        });
        expect(result.status).to.equal('ignored');
        expect(client.capturedCalls.eq).not.to.deep.include({
          table: 'brands', col: 'status', val: 'active',
        });
        expect(client.capturedCalls.select.map((call) => call.table)).to.deep.equal(['brands']);
      });

      it('refuses malformed and unreadable v2 recovery inventories', async () => {
        for (const inventory of [
          { data: null, count: null },
          { data: [], count: 1 }, { data: [{ brand_id: 'foreign' }], count: 1 },
        ]) {
          const client = createCapturingClient({
            brands: { data: makeBrandRow({ semrush_sub_workspace_id: null }) },
            brand_to_semrush_projects: inventory,
          });
          const pending = getBrandCompetitorRecoveryState({
            organizationId: ORG_ID, brandId: BRAND_ID, serenityV2: true, postgrestClient: client,
          });
          // eslint-disable-next-line no-await-in-loop
          await expect(pending).to.be.rejected;
        }
      });

      [
        ['org release', [{ brand_id: null, flag_value: true }], true],
        ['brand override', [
          { brand_id: null, flag_value: true },
          { brand_id: BRAND_ID, flag_value: false },
        ], false],
        ['missing release', [], false],
      ].forEach(([scenario, flags, active]) => {
        it(`resolves ${scenario} from the same guarded writer snapshot`, async () => {
          const client = createCapturingClient({
            brands: {
              data: makeBrandRow({
                semrush_sub_workspace_id: 'owned-workspace',
                recoveryOrganization: { feature_flags: flags },
              }),
              error: null,
            },
          });
          const result = await getBrandCompetitorRecoveryState({
            organizationId: ORG_ID,
            brandId: BRAND_ID,
            semrushSubWorkspaceId: 'owned-workspace',
            expectedUpdatedAt: 'current-token',
            postgrestClient: client,
          });
          expect(result.serenityActive).to.equal(active);
          expect(client.capturedCalls.select.map((call) => call.table)).to.deep.equal(['brands']);
        });
      });

      it('propagates non-conflict mutation failures', async () => {
        const { result } = save([rival()], [{ name: 'Rival', aliases: [] }], [{
          data: null, error: { message: 'database unavailable' },
        }]);
        await expect(result).to.be.rejectedWith('Failed to sync competitors: database unavailable');
      });
    });

    const successfulChildWrites = (sites = []) => ({
      brand_aliases: [
        { data: null, error: null },
        { data: null, error: null },
      ],
      competitors: [
        { data: null, error: null },
        { data: null, error: null },
      ],
      brand_social_accounts: [
        { data: null, error: null },
        { data: null, error: null },
      ],
      brand_earned_sources: [
        { data: null, error: null },
        { data: null, error: null },
      ],
      brand_sites: [
        { data: [], error: null },
        { data: null, error: null },
        { data: null, error: null },
      ],
      brand_urls: [
        { data: null, error: null },
        { data: null, error: null },
      ],
      sites: { data: sites, error: null },
    });

    it('returns refreshed writer competitors and canonical child collections without a replica read', async () => {
      const staleReaderRow = makeBrandRow();
      const client = createCapturingClient({
        ...successfulChildWrites([{ id: 'site-new', base_url: 'https://new.example' }]),
        competitors: { data: [{ id: 'new-rival' }], error: null },
        brands: [
          // Pre-read (LLMO-7284: a rename needs the current name+status). Status
          // 'pending' keeps this out of the AC13 active-rename duplicate-check path,
          // which is exercised separately.
          { data: makeBrandRow({ status: 'pending' }), error: null },
          {
            data: makeBrandRow({
              name: 'Updated Brand',
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'editor@example.com',
            }),
            error: null,
          },
          {
            data: makeBrandRow({
              name: 'Updated Brand',
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'editor@example.com',
              competitors: [{
                id: 'new-rival',
                name: 'New Rival',
                url: 'https://rival.example',
                aliases: ['Rival'],
                regions: ['DE'],
                source: 'customer',
                status: 'active',
              }],
            }),
            error: null,
          },
          { data: staleReaderRow, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          name: 'Updated Brand',
          brandAliases: [{ name: 'New Alias', regions: ['US'] }],
          competitors: [{
            name: 'New Rival',
            url: 'https://rival.example',
            aliases: ['Rival'],
            regions: ['DE'],
          }],
          socialAccounts: [{ url: 'https://social.example/new', regions: ['US'] }],
          earnedContent: [{
            name: 'New Source',
            url: 'https://earned.example/new',
            regions: ['DE'],
          }],
          urls: [
            { value: 'https://new.example', type: 'owned' },
            { value: 'https://unresolved.example/path' },
          ],
        },
        postgrestClient: client,
        updatedBy: 'editor@example.com',
      });

      expect(result.name).to.equal('Updated Brand');
      expect(result.updatedAt).to.equal('2026-01-02T00:00:00Z');
      expect(result.updatedBy).to.equal('editor@example.com');
      expect(result.brandAliases).to.deep.equal([
        { name: 'New Alias', regions: ['US'] },
      ]);
      expect(result.competitors).to.deep.equal([{
        name: 'New Rival',
        url: 'https://rival.example',
        aliases: ['Rival'],
        regions: ['DE'],
        source: 'customer',
        status: 'active',
      }]);
      expect(result.socialAccounts).to.deep.equal([
        {
          url: 'https://social.example/new', regions: ['US'], source: 'customer', status: 'active',
        },
      ]);
      expect(result.earnedContent).to.deep.equal([{
        name: 'New Source',
        url: 'https://earned.example/new',
        regions: ['DE'],
      }]);
      expect(result.urls).to.deep.equal([
        {
          value: 'https://new.example',
          onboarded: true,
          siteId: 'site-new',
          type: 'owned',
          source: 'customer',
          status: 'active',
        },
        {
          value: 'https://unresolved.example/path',
          onboarded: false,
          source: 'customer',
          status: 'active',
        },
      ]);
      expect(result.siteIds).to.deep.equal(['site-new']);
      // Rename pre-read, initial UPDATE and guarded writer refresh; no replica GET.
      expect(client.from.withArgs('brands').callCount).to.equal(3);

      const upserts = Object.fromEntries(
        client.capturedCalls.upsert.map(({ table, row }) => [table, row]),
      );
      expect(upserts.brand_aliases.map(({ alias, regions }) => ({ name: alias, regions })))
        .to.deep.equal(result.brandAliases);
      expect(client.capturedCalls.insert.filter((call) => call.table === 'competitors')
        .flatMap((call) => call.row).map(({
          name, url, aliases, regions,
        }) => ({
          name, url, aliases, regions,
        }))).to.deep.equal(result.competitors.map(({
        name, url, aliases, regions,
      }) => ({
        name, url, aliases, regions,
      })));
      expect(upserts.brand_social_accounts.map(({ url, regions }) => ({ url, regions })))
        .to.deep.equal(result.socialAccounts.map(({ url, regions }) => ({ url, regions })));
      expect(upserts.brand_earned_sources.map(({ name, url, regions }) => ({
        name, url, regions,
      }))).to.deep.equal(result.earnedContent);
      expect(upserts.brand_urls.map(({ url }) => url))
        .to.deep.equal(result.urls.map(({ value }) => value));
      expect(upserts.brand_sites.map(({ site_id: siteId }) => siteId))
        .to.deep.equal(result.siteIds);
    });

    it('keeps writer base-site fields when a child-touched update reads a stale parent row', async () => {
      const oldSiteId = 'site-old';
      const newSiteId = 'site-new';
      const oldBaseUrl = 'https://old.example';
      const newBaseUrl = 'https://new.example';
      const client = createCapturingClient({
        brands: [
          { data: { site_id: oldSiteId, status: 'active' }, error: null },
          {
            data: makeBrandRow({
              site_id: newSiteId,
              base_site: { id: newSiteId, base_url: newBaseUrl },
              updated_at: '2026-01-02T00:00:00Z',
            }),
            error: null,
          },
          {
            data: makeBrandRow({
              site_id: oldSiteId,
              base_site: { id: oldSiteId, base_url: oldBaseUrl },
              updated_at: '2026-01-01T00:00:00Z',
            }),
            error: null,
          },
        ],
        sites: [
          { data: { id: newSiteId }, error: null },
          { data: [{ id: newSiteId, base_url: newBaseUrl }], error: null },
        ],
        brand_sites: [
          { data: [], error: null },
          { data: null, error: null },
          { data: null, error: null },
        ],
        brand_urls: [
          { data: null, error: null },
          { data: null, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          baseSiteId: newSiteId,
          urls: [{ value: newBaseUrl }],
        },
        postgrestClient: client,
      });

      expect(result.baseSiteId).to.equal(newSiteId);
      expect(result.baseUrl).to.equal(newBaseUrl);
      expect(result.updatedAt).to.equal('2026-01-02T00:00:00Z');
      expect(result.urls).to.deep.equal([{
        value: newBaseUrl,
        onboarded: true,
        siteId: newSiteId,
        source: 'customer',
        status: 'active',
      }]);
    });

    it('uses the normal read model for child collections left untouched by the update', async () => {
      const writerCompetitors = [{
        name: 'Writer Rival',
        url: 'https://writer-rival.example',
        aliases: [],
        regions: ['US'],
      }];
      const readerCompetitors = [{
        name: 'Reader Rival',
        url: 'https://reader-rival.example',
        aliases: [],
        regions: ['DE'],
      }];
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow({ competitors: writerCompetitors }), error: null },
          { data: makeBrandRow({ competitors: readerCompetitors }), error: null },
        ],
        brand_aliases: [
          { data: null, error: null },
          { data: null, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandAliases: [{ name: 'New Alias', regions: [] }] },
        postgrestClient: client,
      });

      expect(result.brandAliases).to.deep.equal([{ name: 'New Alias', regions: [] }]);
      // The read mapper stamps the governed provenance defaults (LLMO-7617) onto every
      // competitor it returns, so the expectation is the fixture plus those defaults.
      expect(result.competitors).to.deep.equal(
        readerCompetitors.map((c) => ({ ...c, source: 'customer', status: 'active' })),
      );
    });

    it('returns writer replacements even when a replica would still have previous rows', async () => {
      const staleReaderRow = makeBrandRow({
        brand_aliases: [{ alias: 'Previous Alias', regions: ['US'] }],
        competitors: [{
          id: 'previous-rival',
          source: 'customer',
          status: 'active',
          name: 'Previous Rival',
          url: 'https://previous-rival.example',
          aliases: [],
          regions: ['US'],
        }],
        brand_social_accounts: [{ url: 'https://x.com/previous', regions: ['US'] }],
        brand_earned_sources: [{
          name: 'Previous Source',
          url: 'https://earned.example/previous',
          regions: ['US'],
        }],
        brand_sites: [{
          site_id: 'site-previous',
          paths: ['/'],
          type: 'owned',
          sites: { base_url: 'https://previous.example' },
        }],
        brand_urls: [{ url: 'https://previous.example' }],
      });
      const replacement = {
        id: 'replacement-rival',
        name: 'Replacement Rival',
        url: 'https://replacement-rival.example',
        aliases: ['Replacement'],
        regions: ['DE'],
        source: 'customer',
        status: 'active',
      };
      const client = createCapturingClient({
        ...successfulChildWrites(),
        competitors: [
          { data: [{ id: replacement.id }], error: null },
          { data: [{ id: 'previous-rival' }], error: null },
        ],
        brands: [
          { data: staleReaderRow, error: null },
          { data: staleReaderRow, error: null },
          {
            data: {
              ...staleReaderRow,
              competitors: [replacement],
            },
            error: null,
          },
          { data: staleReaderRow, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          brandAliases: [{ name: 'Replacement Alias', regions: ['DE'] }],
          competitors: [{
            name: 'Replacement Rival',
            url: 'https://replacement-rival.example',
            aliases: ['Replacement'],
            regions: ['DE'],
          }],
          socialAccounts: [{ url: 'https://x.com/replacement', regions: ['DE'] }],
          earnedContent: [{
            name: 'Replacement Source',
            url: 'https://earned.example/replacement',
            regions: ['DE'],
          }],
          urls: [{ value: 'https://replacement.example' }],
        },
        postgrestClient: client,
        updatedBy: 'editor@example.com',
      });

      expect(result.brandAliases).to.deep.equal([
        { name: 'Replacement Alias', regions: ['DE'] },
      ]);
      expect(result.competitors).to.deep.equal([{
        name: 'Replacement Rival',
        url: 'https://replacement-rival.example',
        aliases: ['Replacement'],
        regions: ['DE'],
        source: 'customer',
        status: 'active',
      }]);
      expect(result.socialAccounts).to.deep.equal([
        {
          url: 'https://x.com/replacement', regions: ['DE'], source: 'customer', status: 'active',
        },
      ]);
      expect(result.earnedContent).to.deep.equal([{
        name: 'Replacement Source',
        url: 'https://earned.example/replacement',
        regions: ['DE'],
      }]);
      expect(result.urls).to.deep.equal([
        {
          value: 'https://replacement.example', onboarded: false, source: 'customer', status: 'active',
        },
      ]);
      expect(result.siteIds).to.deep.equal([]);
    });

    it('reconciles competitors and protects other echoed review candidates (LLMO-7617)', async () => {
      const writerRow = makeBrandRow({
        competitors: [
          {
            id: 'old-mine',
            name: 'Old Mine',
            url: null,
            aliases: [],
            regions: [],
            source: 'customer',
            status: 'active',
          },
          {
            name: 'Approved', url: null, aliases: [], regions: [], source: 'discovered', status: 'active',
          },
          {
            name: 'Pending', url: null, aliases: [], regions: [], source: 'discovered', status: 'pending',
          },
        ],
        brand_social_accounts: [{
          url: 'https://x.com/approved', regions: [], source: 'ai_generated', status: 'active',
        }],
      });
      const mine = {
        id: 'mine',
        name: 'Mine',
        url: 'https://mine.example',
        aliases: [],
        regions: [],
        source: 'customer',
        status: 'active',
      };
      const client = createCapturingClient({
        brands: [
          { data: writerRow, error: null },
          { data: writerRow, error: null },
          {
            data: {
              ...writerRow,
              competitors: [
                mine, ...writerRow.competitors.filter((row) => row.source !== 'customer'),
              ],
            },
            error: null,
          },
        ],
        competitors: [
          { data: [{ id: mine.id }], error: null },
          { data: [{ id: 'old-mine' }], error: null },
        ],
        brand_social_accounts: [{ data: null, error: null }, { data: null, error: null }],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          // A GET -> edit -> PATCH round-trip echoes every listed entry back.
          competitors: [
            {
              name: 'Mine', url: 'https://mine.example', aliases: [], regions: [],
            },
            {
              name: 'Approved', url: 'https://approved.example', aliases: [], regions: [], source: 'discovered', status: 'active',
            },
            {
              name: 'Pending', url: 'https://pending.example', aliases: [], regions: [], source: 'discovered', status: 'pending',
            },
          ],
          socialAccounts: [{
            url: 'https://x.com/approved', regions: [], source: 'ai_generated', status: 'active',
          }],
        },
        postgrestClient: client,
      });

      const upserted = (table) => client.capturedCalls.upsert
        .filter((call) => call.table === table)
        .flatMap((call) => call.row);
      expect(client.capturedCalls.insert.filter((call) => call.table === 'competitors')
        .flatMap((call) => call.row.map((row) => row.name))).to.deep.equal(['Mine']);
      expect(upserted('competitors')).to.deep.equal([]);
      expect(upserted('brand_social_accounts')).to.deep.equal([]);
      // Customer rows plus accepted discoveries: the operational set callers diff against
      // (Semrush competitor re-sync). The pending candidate stays out.
      expect(result.competitors.map(({ name, source, status }) => ({ name, source, status })))
        .to.have.deep.members([
          { name: 'Mine', source: 'customer', status: 'active' },
          { name: 'Approved', source: 'discovered', status: 'active' },
        ]);
      expect(result.socialAccounts).to.deep.equal([{
        url: 'https://x.com/approved', regions: [], source: 'ai_generated', status: 'active',
      }]);
    });

    it('returns writer clears even when a replica would still have previous rows', async () => {
      const staleReaderRow = makeBrandRow({
        brand_aliases: [{ alias: 'Previous Alias', regions: ['US'] }],
        competitors: [{
          id: 'previous-rival',
          source: 'customer',
          status: 'active',
          name: 'Previous Rival',
          url: 'https://previous-rival.example',
          aliases: [],
          regions: ['US'],
        }],
        brand_social_accounts: [{ url: 'https://social.example/previous', regions: ['US'] }],
        brand_earned_sources: [{
          name: 'Previous Source',
          url: 'https://earned.example/previous',
          regions: ['US'],
        }],
        brand_sites: [{
          site_id: 'site-previous',
          paths: ['/'],
          type: 'owned',
          sites: { base_url: 'https://previous.example' },
        }],
        brand_urls: [{ url: 'https://previous.example' }],
      });
      const client = createCapturingClient({
        ...successfulChildWrites(),
        competitors: { data: [{ id: 'previous-rival' }], error: null },
        brands: [
          { data: staleReaderRow, error: null },
          { data: staleReaderRow, error: null },
          { data: { ...staleReaderRow, competitors: [] }, error: null },
          { data: staleReaderRow, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          brandAliases: [],
          competitors: [],
          socialAccounts: [],
          earnedContent: [],
          urls: [],
        },
        postgrestClient: client,
        updatedBy: 'editor@example.com',
      });

      expect(result.brandAliases).to.deep.equal([]);
      expect(result.competitors).to.deep.equal([]);
      expect(result.socialAccounts).to.deep.equal([]);
      expect(result.earnedContent).to.deep.equal([]);
      expect(result.urls).to.deep.equal([]);
      expect(result.siteIds).to.deep.equal([]);
      expect(client.capturedCalls.upsert).to.deep.equal([]);
      expect(client.capturedCalls.delete.map(({ table }) => table)).to.have.members([
        'brand_aliases',
        'competitors',
        'brand_social_accounts',
        'brand_earned_sources',
        'brand_sites',
        'brand_urls',
      ]);
    });

    it('falls back to the writer row when the post-write reader has no brand yet', async () => {
      const client = createCapturingClient({
        brands: [
          { data: makeBrandRow(), error: null },
          {
            data: makeBrandRow({
              name: 'Updated Brand',
              updated_at: '2026-01-02T00:00:00Z',
            }),
            error: null,
          },
          { data: null, error: null },
        ],
        brand_aliases: [
          { data: null, error: null },
          { data: null, error: null },
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { brandAliases: [{ name: 'New Alias', regions: [] }] },
        postgrestClient: client,
      });

      expect(result.name).to.equal('Updated Brand');
      expect(result.updatedAt).to.equal('2026-01-02T00:00:00Z');
      expect(result.brandAliases).to.deep.equal([{ name: 'New Alias', regions: [] }]);
    });

    it('preserves nullable collections while urls: null explicitly clears URLs', async () => {
      const fullBrandRow = makeBrandRow({
        brand_aliases: [{ alias: 'Preserved Alias', regions: ['US'] }],
        competitors: [{
          name: 'Preserved Rival',
          url: 'https://rival.example',
          aliases: [],
          regions: ['US'],
        }],
        brand_social_accounts: [{ url: 'https://x.com/preserved', regions: ['US'] }],
        brand_earned_sources: [{
          name: 'Preserved Source',
          url: 'https://earned.example/preserved',
          regions: ['US'],
        }],
        brand_urls: [{ url: 'https://previous.example' }],
      });

      const postgrestClient = createCapturingClient({
        brands: [
          { data: fullBrandRow, error: null },
          { data: fullBrandRow, error: null },
        ],
        brand_sites: [
          { data: [], error: null },
          { data: null, error: null },
        ],
        brand_urls: { data: null, error: null },
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          brandAliases: null,
          competitors: null,
          socialAccounts: null,
          earnedContent: null,
          urls: null,
        },
        postgrestClient,
      });

      expect(result.brandAliases).to.deep.equal([
        { name: 'Preserved Alias', regions: ['US'] },
      ]);
      expect(result.competitors).to.deep.equal([{
        name: 'Preserved Rival',
        url: 'https://rival.example',
        aliases: [],
        regions: ['US'],
        source: 'customer',
        status: 'active',
      }]);
      expect(result.socialAccounts).to.deep.equal([
        {
          url: 'https://x.com/preserved', regions: ['US'], source: 'customer', status: 'active',
        },
      ]);
      expect(result.earnedContent).to.deep.equal([{
        name: 'Preserved Source',
        url: 'https://earned.example/preserved',
        regions: ['US'],
      }]);
      expect(result.urls).to.deep.equal([]);
      expect(result.siteIds).to.deep.equal([]);
      expect(postgrestClient.capturedCalls.delete.map(({ table }) => table)).to.have.members([
        'brand_sites',
        'brand_urls',
      ]);
    });
  });

  describe('deleteBrand', () => {
    it('throws when postgrestClient is missing', async () => {
      await expect(deleteBrand(ORG_ID, BRAND_ID, null)).to.be.rejectedWith('PostgREST client is required');
    });

    it('renames the brand to {name}_deleted and returns true (LLMO-6978)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { name: 'Acme', status: 'active' }, error: null }, // read name + status
          { data: { id: BRAND_ID }, error: null }, // rename + soft-delete
        ],
      });

      const result = await deleteBrand(ORG_ID, BRAND_ID, client, 'user@test.com');

      expect(result).to.be.true;
      expect(client.capturedCalls.update).to.have.lengthOf(1);
      expect(client.capturedCalls.update[0].row).to.deep.equal({
        status: 'deleted',
        name: 'Acme_deleted',
        updated_by: 'user@test.com',
      });
    });

    it('renames a brand with a NULL status (treated as live) rather than 404ing it', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { name: 'Acme', status: null }, error: null }, // read name + status
          { data: { id: BRAND_ID }, error: null }, // rename + soft-delete
        ],
      });

      const result = await deleteBrand(ORG_ID, BRAND_ID, client, 'user@test.com');

      expect(result).to.be.true;
      expect(client.capturedCalls.update[0].row.name).to.equal('Acme_deleted');
    });

    it('succeeds idempotently without renaming when the brand is already deleted', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { name: 'Acme_deleted', status: 'deleted' }, error: null }, // read
        ],
      });

      const result = await deleteBrand(ORG_ID, BRAND_ID, client);

      // Idempotent DELETE (→ 204), but no second write — the already-renamed
      // name is left untouched so it is never re-suffixed.
      expect(result).to.be.true;
      expect(client.capturedCalls.update).to.have.lengthOf(0);
    });

    it('appends an incrementing index when {name}_deleted already exists (LLMO-6978)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { name: 'Acme', status: 'active' }, error: null }, // read name + status
          // first rename collides with an existing deleted "Acme_deleted"
          { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_brand_name_per_org"' } },
          { data: { id: BRAND_ID }, error: null }, // retry with _deleted2 succeeds
        ],
      });

      const result = await deleteBrand(ORG_ID, BRAND_ID, client, 'user@test.com');

      expect(result).to.be.true;
      expect(client.capturedCalls.update.map((u) => u.row.name)).to.deep.equal([
        'Acme_deleted',
        'Acme_deleted2',
      ]);
    });

    it('returns false when no live brand is found (already deleted / not found)', async () => {
      const client = createTableMockClient({
        brands: [{ data: null, error: null }], // read finds no non-deleted row
      });

      const result = await deleteBrand(ORG_ID, BRAND_ID, client);

      expect(result).to.be.false;
    });

    it('throws when the current-name read fails', async () => {
      const client = createTableMockClient({
        brands: [{ data: null, error: { message: 'read failed' } }],
      });

      await expect(deleteBrand(ORG_ID, BRAND_ID, client))
        .to.be.rejectedWith('Failed to delete brand: read failed');
    });

    it('throws on a non-collision database error during the rename', async () => {
      const client = createTableMockClient({
        brands: [
          { data: { name: 'Acme' }, error: null }, // read current name
          { data: null, error: { message: 'delete failed' } }, // rename fails hard
        ],
      });

      await expect(deleteBrand(ORG_ID, BRAND_ID, client))
        .to.be.rejectedWith('Failed to delete brand: delete failed');
    });

    it('throws after exhausting the collision-retry budget', async () => {
      const client = createTableMockClient({
        brands: [
          { data: { name: 'Acme', status: 'active' }, error: null }, // read name + status
          // every rename attempt collides on the per-org name constraint
          // (clamped: reused for all updates), so the loop keeps retrying.
          { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "uq_brand_name_per_org"' } },
        ],
      });

      await expect(deleteBrand(ORG_ID, BRAND_ID, client))
        .to.be.rejectedWith('could not free the name "Acme" after 100 attempts');
    });

    it('reports success when a concurrent delete already soft-deleted the row (guarded zero-row UPDATE)', async () => {
      const client = createCapturingClient({
        brands: [
          { data: { name: 'Acme', status: 'active' }, error: null }, // read: still live
          // Our guarded UPDATE (.not status eq deleted) matches zero rows because a
          // racing deleteBrand already flipped this row to deleted between the read
          // and the write — so we neither 404 nor re-suffix the already-renamed brand.
          { data: null, error: null },
        ],
      });

      const result = await deleteBrand(ORG_ID, BRAND_ID, client, 'user@test.com');

      // Idempotent success: the racing caller completed the delete for us.
      expect(result).to.be.true;
      // Exactly one UPDATE, no extra retries — the write itself is the guard.
      expect(client.capturedCalls.update).to.have.lengthOf(1);
      expect(client.capturedCalls.update[0].row.name).to.equal('Acme_deleted');
    });

    it('surfaces a 23505 from a different unique constraint immediately instead of retrying', async () => {
      const client = createTableMockClient({
        brands: [
          { data: { name: 'Acme', status: 'active' }, error: null }, // read name + status
          // A 23505 that is NOT the per-org name collision — advancing the index
          // can't resolve it, so it must surface right away, not burn 100 attempts.
          { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "brands_base_site_unique"' } },
        ],
      });

      await expect(deleteBrand(ORG_ID, BRAND_ID, client))
        .to.be.rejectedWith('Failed to delete brand: duplicate key value violates unique constraint "brands_base_site_unique"');
    });
  });
  describe('active->pending demotion guard (LLMO-5587)', () => {
    it('updateBrand rejects an active->pending demotion with a typed 409', async () => {
      const postgrestClient = createTableMockClient({
        brands: [{ data: { site_id: 'site-1', status: 'active' }, error: null }],
      });

      const err = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { status: 'pending' }, postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_status_demotion_not_allowed');
    });

    it('updateBrand allows a pending->active promotion when a site is present', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { site_id: 'site-1', status: 'pending' }, error: null }, // existing fetch
          { data: { id: BRAND_ID }, error: null }, // update
          { data: makeBrandRow({ status: 'active', site_id: 'site-1' }), error: null }, // getBrandById
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { status: 'active' }, postgrestClient,
      });

      expect(result).to.not.be.null;
      expect(result.status).to.equal('active');
    });

    it('updateBrand does not false-positive on a routine edit that omits status', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          // LLMO-7284: a rename now always pre-reads the current row. Status
          // 'pending' keeps the AC13 promotion/rename guard from firing (this
          // test's own point — the guard only reacts to `status`, not a bare rename).
          { data: { id: BRAND_ID, status: 'pending' }, error: null },
          { data: makeBrandRow({ name: 'Renamed', status: 'active' }), error: null }, // update
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { name: 'Renamed' }, postgrestClient,
      });

      expect(result).to.not.be.null;
      expect(result.status).to.equal('active');
    });

    it('updateBrand rejects a pending->active promotion colliding with an active brand name (LLMO-7284 AC13)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Acme Inc', site_id: 'site-1', status: 'pending' }, error: null }, // existing fetch
          { data: [{ id: 'other-brand', name: 'acme  inc' }], error: null }, // active-duplicate scan -> match
        ],
      });

      const err = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { status: 'active' }, postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_duplicate_active_name');
    });

    it('updateBrand allows a pending->active promotion when the name is unique among active brands (LLMO-7284 AC13)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Acme Inc', site_id: 'site-1', status: 'pending' }, error: null }, // existing fetch
          { data: [], error: null }, // active-duplicate scan -> none
          { data: { id: BRAND_ID }, error: null }, // update
          { data: makeBrandRow({ status: 'active', site_id: 'site-1' }), error: null }, // getBrandById
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { status: 'active' }, postgrestClient,
      });

      expect(result.status).to.equal('active');
    });

    it('updateBrand rejects renaming an ACTIVE brand to a normalized variant of another active brand (LLMO-7284 AC13)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Foo', site_id: 'site-1', status: 'active' }, error: null }, // existing fetch
          { data: [{ id: 'other-brand', name: 'acme  inc' }], error: null }, // duplicate scan -> match
        ],
      });

      const err = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { name: 'Acme Inc' }, postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_duplicate_active_name');
    });

    it('updateBrand allows renaming an ACTIVE brand to a unique name', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Foo', site_id: 'site-1', status: 'active' }, error: null }, // existing fetch
          { data: [], error: null }, // duplicate scan -> none
          { data: { id: BRAND_ID }, error: null }, // update
          { data: makeBrandRow({ name: 'Bar', status: 'active', site_id: 'site-1' }), error: null }, // getBrandById
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { name: 'Bar' }, postgrestClient,
      });

      expect(result).to.not.be.null;
    });

    it('updateBrand SKIPS the duplicate scan when an active brand is renamed to its own normalized name (LLMO-7284 AC13)', async () => {
      // Renaming "Acme Inc" -> "acme  inc" is the SAME normalized identity, so isActiveRename
      // is false and the scan MUST NOT run. No duplicate-scan slot is provided: if the guard
      // wrongly fired it would consume the update slot (an object, not an array) and throw,
      // and it would 409 a cosmetic rename in an org that already holds a normalized twin.
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Acme Inc', site_id: 'site-1', status: 'active' }, error: null }, // existing fetch
          { data: { id: BRAND_ID }, error: null }, // update (NO scan slot before it)
          { data: makeBrandRow({ name: 'acme  inc', status: 'active', site_id: 'site-1' }), error: null }, // getBrandById
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { name: 'acme  inc' }, postgrestClient,
      });

      expect(result).to.not.be.null;
    });

    it('updateBrand rejects a promote-to-active without a site_id with a 400 (re-land of #2504)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [{ data: { site_id: null, status: 'pending' }, error: null }],
      });

      const err = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { status: 'active' }, postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(400);
    });

    it('updateBrand maps a 23514 chk_active_brand_has_site_id violation to a 400 (re-land of #2504)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { site_id: 'site-1', status: 'pending' }, error: null }, // existing fetch (guard passes)
          {
            data: null,
            error: {
              code: '23514',
              message: 'new row violates check constraint "chk_active_brand_has_site_id"',
            },
          },
        ],
      });

      const err = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { status: 'active' }, postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.equal('Cannot activate a brand without a base site URL');
    });

    it('upsertBrand rejects a by-name demotion of an active brand with a typed 409', async () => {
      const postgrestClient = createTableMockClient({
        brands: [{ data: { id: BRAND_ID, site_id: 'site-1', status: 'active' }, error: null }],
      });

      const err = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Express', status: 'pending' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_status_demotion_not_allowed');
      expect(err.message).to.contain(BRAND_ID);
    });

    it('upsertBrand refuses to promote a mid-flight pending brand (live attempt, no pointer) to active (LLMO-8443 O-2)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [{
          data: {
            id: BRAND_ID,
            site_id: 'site-1',
            status: 'pending',
            semrush_sub_workspace_id: null,
            semrush_provisioning_status: 'pending',
          },
          error: null,
        }],
      });

      const err = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Express', status: 'active' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_provisioning_in_progress');
    });

    it('upsertBrand maps a 23514 chk_active_brand_has_site_id violation to a 400 (re-land of #2504)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: null, error: null }, // existing fetch (new brand)
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          {
            data: null,
            error: {
              code: '23514',
              message: 'new row violates check constraint "chk_active_brand_has_site_id"',
            },
          },
        ],
        sites: { data: { id: 'site-1' }, error: null }, // site belongs to org
      });

      const err = await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'New', status: 'active', baseSiteId: 'site-1' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(400);
      expect(err.message).to.equal('Cannot activate a brand without a base site URL');
    });
  });

  describe('full-replace collection guards (LLMO-6591)', () => {
    it('upsertBrand does not touch child tables when a collection field is omitted', async () => {
      const postgrestClient = createCapturingClient({
        brands: [
          { data: null, error: null }, // existing lookup (new brand)
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test' }), error: null }, // getBrandById
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test' }, // brandAliases/competitors/socialAccounts/earnedContent omitted
        postgrestClient,
      });

      const touchedTables = postgrestClient.capturedCalls.delete.map((c) => c.table);
      expect(touchedTables).to.not.include('brand_aliases');
      expect(touchedTables).to.not.include('competitors');
      expect(touchedTables).to.not.include('brand_social_accounts');
      expect(touchedTables).to.not.include('brand_earned_sources');
    });

    it('upsertBrand still replaces a collection when an explicit empty array is supplied', async () => {
      const postgrestClient = createCapturingClient({
        brands: [
          { data: null, error: null },
          { data: { id: BRAND_ID, name: 'Test' }, error: null },
          { data: makeBrandRow({ name: 'Test' }), error: null },
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: { name: 'Test', brandAliases: [] }, // explicit -- intentional clear, must still delete
        postgrestClient,
      });

      const touchedTables = postgrestClient.capturedCalls.delete.map((c) => c.table);
      expect(touchedTables).to.include('brand_aliases');
    });

    it('updateBrand does not touch child tables when a collection field is omitted', async () => {
      const postgrestClient = createCapturingClient({
        brands: [
          // LLMO-7284: a rename now always pre-reads the current row first.
          { data: { id: BRAND_ID, status: 'pending' }, error: null },
          { data: makeBrandRow({ name: 'Renamed' }), error: null }, // update
        ],
      });

      await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { name: 'Renamed' }, postgrestClient,
      });

      const touchedTables = postgrestClient.capturedCalls.delete.map((c) => c.table);
      expect(touchedTables).to.not.include('brand_aliases');
      expect(touchedTables).to.not.include('competitors');
      expect(touchedTables).to.not.include('brand_social_accounts');
      expect(touchedTables).to.not.include('brand_earned_sources');
    });
  });

  describe('optimistic concurrency (LLMO-6591)', () => {
    it('updateBrand rejects a stale write with a typed 409', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          {
            data: { site_id: 'site-1', status: 'active', updated_at: '2026-01-01T00:00:00.000Z' },
            error: null,
          },
        ],
      });

      const onParentWritten = sinon.spy();
      const err = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { name: 'Renamed', expectedUpdatedAt: '2026-01-02T00:00:00.000Z' },
        postgrestClient,
        onParentWritten,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_stale_write');
      expect(onParentWritten).not.to.have.been.called;
    });

    it('updateBrand rejects (fails closed) rather than skips when expectedUpdatedAt is not a valid date', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          {
            data: { site_id: 'site-1', status: 'active', updated_at: '2026-01-01T00:00:00.000Z' },
            error: null,
          },
        ],
      });

      const err = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { name: 'Renamed', expectedUpdatedAt: 'not-a-date' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_stale_write');
    });

    it('updateBrand allows an intentional empty-collection write when expectedUpdatedAt matches', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          {
            data: { site_id: 'site-1', status: 'active', updated_at: '2026-01-01T00:00:00.000Z' },
            error: null,
          },
          { data: { id: BRAND_ID }, error: null }, // update
          { data: makeBrandRow({ name: 'Test' }), error: null }, // getBrandById
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          brandAliases: [], // deleting the last alias -- must still be allowed
          expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
        },
        postgrestClient,
      });

      expect(result).to.not.be.null;
    });

    it('updateBrand succeeds when expectedUpdatedAt is omitted (backward compatible)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          // LLMO-7284: a rename now always pre-reads the current row first.
          { data: { id: BRAND_ID, status: 'pending' }, error: null },
          { data: makeBrandRow({ name: 'Renamed' }), error: null }, // update
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID, brandId: BRAND_ID, updates: { name: 'Renamed' }, postgrestClient,
      });

      expect(result).to.not.be.null;
    });

    it('updateBrand rejects with 409 (not a silent 404/no-op) when a concurrent write races the update', async () => {
      // Pre-read finds the row with a matching updated_at, so the fast-fail
      // check passes -- but the atomic UPDATE itself matches zero rows because
      // another write landed between the read and the write (TOCTOU).
      const postgrestClient = createTableMockClient({
        brands: [
          {
            data: { site_id: 'site-1', status: 'active', updated_at: '2026-01-01T00:00:00.000Z' },
            error: null,
          },
          { data: null, error: null }, // UPDATE ... WHERE updated_at = <expected> matched nothing
        ],
      });

      const err = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { name: 'Renamed', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' },
        postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_stale_write');
    });

    it('updateBrand returns null (404 path) when the brand truly does not exist and no concurrency token was supplied', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          // LLMO-7284: a rename now always pre-reads the current row first — the
          // brand doesn't exist, so this comes back null too (no dup-scan follows).
          { data: null, error: null }, // pre-read: brand not found
          { data: null, error: null }, // UPDATE matched nothing (same reason)
        ],
      });

      const result = await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: { name: 'Renamed' },
        postgrestClient,
      });

      expect(result).to.be.null;
    });
  });

  describe('null vs undefined collection guards (LLMO-6591)', () => {
    it('updateBrand does not touch child tables when a collection field is explicitly null', async () => {
      const postgrestClient = createCapturingClient({
        brands: [
          // LLMO-7284: a rename now always pre-reads the current row first.
          { data: { id: BRAND_ID, status: 'pending' }, error: null },
          { data: makeBrandRow({ name: 'Renamed' }), error: null }, // update
        ],
      });

      await updateBrand({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        updates: {
          name: 'Renamed',
          brandAliases: null,
          competitors: null,
          socialAccounts: null,
          earnedContent: null,
        },
        postgrestClient,
      });

      const touchedTables = postgrestClient.capturedCalls.delete.map((c) => c.table);
      expect(touchedTables).to.not.include('brand_aliases');
      expect(touchedTables).to.not.include('competitors');
      expect(touchedTables).to.not.include('brand_social_accounts');
      expect(touchedTables).to.not.include('brand_earned_sources');
    });

    it('upsertBrand does not touch child tables when a collection field is explicitly null', async () => {
      const postgrestClient = createCapturingClient({
        brands: [
          { data: null, error: null }, // existing lookup (new brand)
          { data: { id: BRAND_ID, name: 'Test' }, error: null }, // upsert result
          { data: makeBrandRow({ name: 'Test' }), error: null }, // getBrandById
        ],
      });

      await upsertBrand({
        organizationId: ORG_ID,
        brand: {
          name: 'Test', brandAliases: null, competitors: null, socialAccounts: null, earnedContent: null,
        },
        postgrestClient,
      });

      const touchedTables = postgrestClient.capturedCalls.delete.map((c) => c.table);
      expect(touchedTables).to.not.include('brand_aliases');
      expect(touchedTables).to.not.include('competitors');
      expect(touchedTables).to.not.include('brand_social_accounts');
      expect(touchedTables).to.not.include('brand_earned_sources');
    });
  });

  describe('setBrandStatus', () => {
    it('throws when postgrestClient is missing', async () => {
      await expect(setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'pending', postgrestClient: null,
      })).to.be.rejectedWith('PostgREST client is required');
    });

    it('updates status and returns the mapped brand (LLMO-5587 intentful path)', async () => {
      const version = '2026-10-29T10:00:00.000Z';
      const postgrestClient = createTableMockClient({
        brands: [
          { data: makeBrandRow({ site_id: 'site-1', updated_at: version }), error: null },
          { data: makeBrandRow({ status: 'pending' }), error: null },
        ],
      });

      const result = await setBrandStatus({
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        status: 'pending',
        postgrestClient,
        updatedBy: 'user@test.com',
        environment: 'prod',
      });

      expect(result).to.not.be.null;
      expect(result.status).to.equal('pending');
      expect(postgrestClient.rpc).to.have.been.calledOnceWithExactly('wrpc_write_brand_primary_binding', {
        p_organization_id: ORG_ID,
        p_brand_id: BRAND_ID,
        p_site_id: 'site-1',
        p_status: 'pending',
        p_expected_updated_at: version,
        p_qualification_revision: null,
        p_environment: 'prod',
        p_metadata: {},
        p_updated_by: 'user@test.com',
        p_operation: 'update',
      });
    });

    it('surfaces a typed failure from the status RPC after a successful snapshot read', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: makeBrandRow({ status: 'pending' }), error: null },
          { data: null, error: { code: 'XX000', message: 'private database diagnostic' } },
        ],
      });
      const error = await setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'pending', postgrestClient,
      }).catch((failure) => failure);
      expect(error).to.include({ status: 503, code: 'shared_site_admission_unavailable', retryable: true });
      expect(error.message).not.to.include('private database diagnostic');
      expect(postgrestClient.rpc).to.have.been.calledOnce;
    });

    it('returns null when the brand is not found', async () => {
      const postgrestClient = createTableMockClient({
        brands: { data: null, error: null },
      });

      const result = await setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'active', postgrestClient,
      });

      expect(result).to.be.null;
    });

    it('maps chk_active_brand_has_site_id violation to a 400 (lifted from #2504)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Test', status: 'pending' }, error: null }, // LLMO-7284: pre-transition read
          { data: [], error: null }, // LLMO-7284: active-duplicate scan (no matches)
          {
            data: null,
            error: {
              code: '23514',
              message: 'new row violates check constraint "chk_active_brand_has_site_id"',
            },
          },
        ],
      });

      const err = await setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'active', postgrestClient,
      }).catch((e) => e);

      expect(err.message).to.equal('Cannot activate a brand without a base site URL');
      expect(err.status).to.equal(400);
    });

    it('rejects a status transition to active that collides with an active brand name (LLMO-7284 AC13)', async () => {
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Acme Inc', status: 'pending' }, error: null }, // pre-transition read
          { data: [{ id: 'other-brand', name: 'ACME  inc' }], error: null }, // duplicate scan -> match
        ],
      });

      const err = await setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'active', postgrestClient,
      }).catch((e) => e);

      expect(err.status).to.equal(409);
      expect(err.code).to.equal('brand_duplicate_active_name');
    });

    it('fails closed when the pre-transition read errors (LLMO-7284 AC13)', async () => {
      // The read that determines whether the promotion guard should run must fail
      // CLOSED: a swallowed read error must NOT let a brand be promoted unchecked.
      const postgrestClient = createTableMockClient({
        brands: [
          { data: null, error: { message: 'boom' } }, // pre-transition read errors
        ],
      });

      await expect(setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'active', postgrestClient,
      })).to.be.rejectedWith('Failed to read brand before status transition: boom');
    });

    it('setBrandStatus SKIPS the duplicate scan for a no-op re-approval of an already-active brand (LLMO-7284 AC13)', async () => {
      // The pre-transition read shows the brand is ALREADY active, so the promotion guard is
      // skipped (current.status !== 'active' is false). No duplicate-scan slot is provided: a
      // scan here would 409 a harmless re-approval in an org that already holds a normalized
      // twin (the dirty data the reconcile report surfaces).
      const postgrestClient = createTableMockClient({
        brands: [
          { data: { name: 'Acme Inc', status: 'active' }, error: null }, // pre-transition read (already active)
          { data: { id: BRAND_ID }, error: null }, // update (NO scan slot before it)
          { data: makeBrandRow({ name: 'Acme Inc', status: 'active', site_id: 'site-1' }), error: null }, // getBrandById
        ],
      });

      const result = await setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'active', postgrestClient,
      });

      expect(result.status).to.equal('active');
    });

    it('throws a generic error on other database failures', async () => {
      const postgrestClient = createTableMockClient({
        brands: [{ data: null, error: { message: 'boom' } }],
      });

      await expect(setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'pending', postgrestClient,
      })).to.be.rejectedWith('Failed to read brand before status transition: boom');
    });

    it('does not resurrect a soft-deleted brand (the .neq filter matches no row → null)', async () => {
      // A deleted brand is excluded by .neq('status','deleted'), so the update
      // affects no row and the function returns null (controller → 404).
      const postgrestClient = createTableMockClient({
        brands: { data: null, error: null },
      });

      const result = await setBrandStatus({
        organizationId: ORG_ID, brandId: BRAND_ID, status: 'active', postgrestClient,
      });

      expect(result).to.be.null;
    });
  });

  describe('derived serenity state on the brand payload', () => {
    const OTHER_BRAND_ID = '33333333-3333-4333-8333-333333333333';
    const ORG_STAMP = '2026-08-01T10:00:00Z';
    const BRAND_STAMP = '2026-08-10T09:00:00Z';

    const orgFlagRow = { flag_value: true, brand_id: null, updated_at: ORG_STAMP };
    const brandFlagRow = (brandId, value) => ({
      flag_value: value, brand_id: brandId, updated_at: BRAND_STAMP,
    });

    const flagClient = (flagRows, error = null) => createTableMockClient({
      feature_flags: { data: flagRows, error },
    });
    const scopesFrom = (flagRows) => readSerenityFlagScopes(ORG_ID, flagClient(flagRows));
    const someBrand = (id = BRAND_ID) => ({ id, name: 'TestBrand' });

    it('inherits an active organization when the brand has no override', async () => {
      const brand = withSerenityState(someBrand(), await scopesFrom([orgFlagRow]));
      expect(brand.serenityActive).to.equal(true);
      expect(brand.serenityActivatedAt).to.equal(ORG_STAMP);
      // The rest of the payload passes through untouched.
      expect(brand.name).to.equal('TestBrand');
    });

    it('reports a brand held back by a false override under an active organization', async () => {
      const scopes = await scopesFrom([orgFlagRow, brandFlagRow(BRAND_ID, false)]);
      const brand = withSerenityState(someBrand(), scopes);
      expect(brand.serenityActive).to.equal(false);
      // Nothing went live for this brand, so there is no activation moment.
      expect(brand.serenityActivatedAt).to.be.null;
    });

    it('reports a released brand while its organization has no row, stamped from the brand row', async () => {
      const scopes = await scopesFrom([brandFlagRow(BRAND_ID, true)]);
      const brand = withSerenityState(someBrand(), scopes);
      expect(brand.serenityActive).to.equal(true);
      expect(brand.serenityActivatedAt).to.equal(BRAND_STAMP);
    });

    it('is inactive with no activation stamp when the flag is unset entirely', async () => {
      const brand = withSerenityState(someBrand(), await scopesFrom([]));
      expect(brand.serenityActive).to.equal(false);
      expect(brand.serenityActivatedAt).to.be.null;
    });

    it('resolves a mixed organization per brand from ONE flag read', async () => {
      // The whole point of the mid-migration state: two brands in one org, one
      // released and one not, answered from a single feature_flags query.
      const client = flagClient([brandFlagRow(BRAND_ID, true)]);
      const scopes = await readSerenityFlagScopes(ORG_ID, client);

      expect([someBrand(BRAND_ID), someBrand(OTHER_BRAND_ID)]
        .map((b) => withSerenityState(b, scopes).serenityActive))
        .to.deep.equal([true, false]);
      expect(client.from.getCalls().filter((c) => c.args[0] === 'feature_flags'))
        .to.have.lengthOf(1);
    });

    it('propagates a flag-read failure rather than reporting the brand inactive', async () => {
      // The rows live in the same database as the brand read beside them, so an
      // error here is a real fault, not a default-off signal.
      await expect(readSerenityFlagScopes(ORG_ID, flagClient(null, { message: 'boom' })))
        .to.be.rejectedWith(/^Failed to read feature flag$/);
    });

    it('leaves the brand readers free of the flag query, so internal reads do not pay for it', async () => {
      // The derivation belongs to the handlers that return a brand payload. The
      // readers are shared with ~20 internal call sites that never surface these
      // fields, and must neither issue the query nor inherit its failure mode.
      const postgrestClient = createTableMockClient({
        brands: { data: makeBrandRow(), error: null },
      });

      const brand = await getBrandById(ORG_ID, BRAND_ID, postgrestClient);

      expect(brand.id).to.equal(BRAND_ID);
      expect(brand).to.not.have.property('serenityActive');
      expect(postgrestClient.from).to.not.have.been.calledWith('feature_flags');
    });
  });

  describe('edsSlugify', () => {
    it('matches Mystique eds_slugify', () => {
      expect(edsSlugify('Express - Branded')).to.equal('express-branded');
      expect(edsSlugify('Photo and Imaging - Others')).to.equal('photo-and-imaging-others');
      expect(edsSlugify('  A&B  ')).to.equal('a-b');
      expect(edsSlugify('日本語')).to.equal('');
    });
  });

  describe('resolveBrandDataFolder', () => {
    const SITE_ID = '44444444-4444-4444-8444-444444444444';
    let sandbox;
    let countQuery;
    let targetQuery;
    let client;

    const query = (result) => {
      const q = {};
      ['select', 'eq', 'or', 'limit'].forEach((m) => {
        q[m] = sandbox.stub().returns(q);
      });
      q.then = (resolve, reject) => Promise.resolve(result).then(resolve, reject);
      return q;
    };
    const setup = ({
      count = 10, countError = null, rows = [{ id: BRAND_ID, name: 'Express - Branded' }], error = null,
    } = {}) => {
      countQuery = query({ count, error: countError });
      targetQuery = query({ data: error ? null : rows, error });
      client = { from: sandbox.stub() };
      client.from.withArgs('brands').onFirstCall().returns(countQuery).onSecondCall()
        .returns(targetQuery);
    };
    const resolve = (dataFolder = 'base') => resolveBrandDataFolder(
      ORG_ID,
      SITE_ID,
      BRAND_ID,
      dataFolder,
      client,
    );

    beforeEach(() => {
      sandbox = sinon.createSandbox();
    });
    afterEach(() => sandbox.restore());

    it('keeps the base folder when the site hosts a single brand', async () => {
      setup({ count: 1 });
      expect(await resolve()).to.deep.equal({ dataFolder: 'base' });
    });

    it('uses the brand-slug folder when the site hosts several brands', async () => {
      setup({ count: 10 });
      expect(await resolve()).to.deep.equal({ dataFolder: 'base/express-branded' });
    });

    it('trims trailing slashes of the base folder', async () => {
      setup();
      expect(await resolve('base//')).to.deep.equal({ dataFolder: 'base/express-branded' });
    });

    it('slugs the brand id when the name is null', async () => {
      setup({ rows: [{ id: BRAND_ID, name: null }] });
      expect(await resolve()).to.deep.equal({ dataFolder: `base/${BRAND_ID}` });
    });

    it('returns a null folder when the name slugs to nothing', async () => {
      setup({ rows: [{ id: BRAND_ID, name: '日本語' }] });
      expect(await resolve()).to.deep.equal({ dataFolder: null });
    });

    it('returns null when the brand is not bound to the site', async () => {
      setup({ rows: [] });
      expect(await resolve()).to.equal(null);
      setup({ rows: null });
      expect(await resolve()).to.equal(null);
    });

    it('counts every brand row of the site, filtering only by site_id (Mystique contract)', async () => {
      setup();
      await resolve();
      expect(countQuery.select).to.have.been.calledOnceWithExactly('id', { count: 'exact', head: true });
      expect(countQuery.eq).to.have.been.calledOnceWithExactly('site_id', SITE_ID);
      expect(countQuery.or).to.not.have.been.called;
    });

    it('reads the target brand scoped to org, site and non-deleted status', async () => {
      setup();
      await resolve();
      expect(targetQuery.select).to.have.been.calledOnceWithExactly('id, name');
      expect(targetQuery.eq.args).to.deep.equal([
        ['organization_id', ORG_ID], ['site_id', SITE_ID], ['id', BRAND_ID],
      ]);
      expect(targetQuery.or).to.have.been.calledOnceWithExactly('status.is.null,status.neq.deleted');
    });

    it('throws when the count query fails', async () => {
      setup({ countError: { message: 'boom' } });
      await expect(resolve()).to.be.rejectedWith('Failed to count site brands: boom');
    });

    it('throws when the count is missing', async () => {
      setup({ count: null });
      await expect(resolve()).to.be.rejectedWith('Incomplete site brand count');
    });

    it('throws when the target brand query fails', async () => {
      setup({ error: { message: 'boom' } });
      await expect(resolve()).to.be.rejectedWith('Failed to read brand for data folder: boom');
    });
  });
});
