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

import {
  legacyProfileSelectors,
  sectionKeysForBody,
  stampSectionEdits,
  trackBrandContextEdits,
  trackReviewStatusEdit,
  trackSectionEdits,
} from '../../src/support/brand-section-edits.js';

use(sinonChai);

const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
const BRAND_ID = 'a1111111-1111-4111-b111-111111111111';
const SITE_ID = '0b4dcf79-fe5f-410b-b11f-641f0bf56da3';
const EMAIL = 'person@example.com';

const brandRow = (overrides = {}) => ({
  id: BRAND_ID,
  organization_id: ORG_ID,
  name: 'Acme',
  status: 'active',
  description: 'Makes things',
  regions: ['us', 'de'],
  competitors: [
    {
      id: 'c1', name: 'Rival', url: 'https://rival.example', aliases: ['R', 'Riv'], regions: ['us', 'fr'], source: 'customer', status: 'active',
    },
    {
      id: 'c2', name: 'Other', url: 'https://other.example', aliases: [], regions: [], source: 'customer', status: 'active',
    },
  ],
  brand_aliases: [],
  brand_urls: [{ url: 'https://acme.example/shop', source: 'customer', status: 'active' }],
  brand_sites: [],
  updated_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

const textRow = (template) => ({ id: BRAND_ID, status: 'active', template });

describe('brand-section-edits', () => {
  let sandbox;
  let log;
  let context;

  function fakeClient({
    brands = [], texts = [], upsertError = null, upsertResult = null,
  } = {}) {
    const upsert = upsertResult
      ? sandbox.stub().callsFake(upsertResult)
      : sandbox.stub().resolves({ error: upsertError });
    const next = (queue) => {
      const item = queue.shift();
      return typeof item === 'function' ? item() : Promise.resolve({ data: item, error: null });
    };
    const from = sandbox.stub().callsFake((table) => {
      if (table === 'brand_section_edits') {
        return { upsert };
      }
      let columns = '';
      const query = {
        select: (cols) => {
          columns = cols;
          return query;
        },
        eq: () => query,
        maybeSingle: () => next(columns.includes('brand_context_generated_template') ? texts : brands),
      };
      return query;
    });
    return { from, upsert };
  }

  const track = (client, keys, options) => trackSectionEdits(context, {
    organizationId: ORG_ID, brandId: BRAND_ID, keys, postgrestClient: client,
  }, options);

  const personAuthInfo = (overrides = {}) => {
    const authInfo = {
      isS2SConsumer: () => false,
      isS2SAdmin: () => false,
      profile: { email: EMAIL },
      ...overrides,
    };
    return { ...authInfo, getProfile: () => authInfo.profile };
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = {
      error: sandbox.stub(), warn: sandbox.stub(), info: sandbox.stub(), debug: sandbox.stub(),
    };
    context = { log, attributes: { authInfo: personAuthInfo() } };
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('sectionKeysForBody', () => {
    it('maps present body fields to their section keys', () => {
      expect(sectionKeysForBody({
        name: 'Acme', description: undefined, region: [], brandContextStatus: 'active', foo: 1,
      })).to.have.members(['name', 'region', 'brandContextText']);
      expect(sectionKeysForBody({ brandContext: null })).to.deep.equal(['brandContextText']);
      expect(sectionKeysForBody(null)).to.deep.equal([]);
    });
  });

  describe('trackSectionEdits', () => {
    [
      ['an S2S consumer', personAuthInfo({ isS2SConsumer: () => true })],
      ['an S2S admin', personAuthInfo({ isS2SAdmin: () => true })],
      ['a legacy API key', personAuthInfo({ getType: () => 'legacyApiKey' })],
      ['a caller without an IMS user id', personAuthInfo({ profile: { email: '' } })],
      ['a caller without a profile', personAuthInfo({ profile: undefined })],
      ['a caller without auth info', undefined],
    ].forEach(([label, authInfo]) => {
      it(`neither reads nor writes for ${label}`, async () => {
        context.attributes.authInfo = authInfo;
        const client = fakeClient({ brands: [brandRow(), brandRow({ name: 'New' })] });
        const tracker = await track(client, ['name']);
        await tracker.commit();
        expect(client.from).not.to.have.been.called;
      });
    });

    it('neither reads nor writes without a known key', async () => {
      const client = fakeClient({ brands: [brandRow(), brandRow({ name: 'New' })] });
      await (await track(client, ['unknownKey'])).commit();
      await (await track(client, undefined)).commit();
      expect(client.from).not.to.have.been.called;
    });

    it('stamps only the sections whose content changed, reading the brand once per phase', async () => {
      const client = fakeClient({ brands: [brandRow(), brandRow({ name: 'Acme Corp' })] });
      const tracker = await track(client, ['name', 'description', 'name']);
      expect(client.from).to.have.been.calledOnceWith('brands');
      await tracker.commit();
      expect(client.from.withArgs('brands')).to.have.been.calledTwice;
      expect(client.from).to.have.been.calledWith('brand_section_edits');
      expect(client.upsert).to.have.been.calledOnceWith([{
        organization_id: ORG_ID, brand_id: BRAND_ID, section: 'name', updated_by: EMAIL,
      }], { onConflict: 'brand_id,section' });
    });

    it('stamps the IMS user id that userDetails resolves, not the email claim', async () => {
      context.attributes.authInfo = personAuthInfo({
        profile: { user_id: 'ABC123@AdobeID', email: 'GUID@hexOrg.e' },
      });
      const client = fakeClient({ brands: [brandRow(), brandRow({ name: 'Acme Corp' })] });
      await (await track(client, ['name'])).commit();
      expect(client.upsert.firstCall.args[0][0].updated_by).to.equal('ABC123@AdobeID');
    });

    it('does not stamp reordered arrays', async () => {
      const before = brandRow();
      const after = brandRow({
        regions: ['de', 'us'],
        competitors: [
          { ...before.competitors[1], id: 'c9' },
          {
            ...before.competitors[0], aliases: ['Riv', 'R'], regions: ['fr', 'us'], updated_at: 'x',
          },
        ],
      });
      const client = fakeClient({ brands: [before, after] });
      await (await track(client, ['competitors', 'region'])).commit();
      expect(client.from.withArgs('brands')).to.have.been.calledTwice;
      expect(client.from).not.to.have.been.calledWith('brand_section_edits');
      expect(log.warn).not.to.have.been.called;
    });

    it('does not stamp a change of derived attributes only (urls onboarded/siteId)', async () => {
      const after = brandRow({
        brand_sites: [{
          site_id: SITE_ID, paths: [], type: 'primary', sites: { base_url: 'https://acme.example' },
        }],
      });
      const client = fakeClient({ brands: [brandRow(), after] });
      await (await track(client, ['urls'])).commit();
      expect(client.from.withArgs('brands')).to.have.been.calledTwice;
      expect(client.from).not.to.have.been.calledWith('brand_section_edits');
    });

    it('stamps a changed list item attribute', async () => {
      const before = brandRow();
      const after = brandRow({
        competitors: [{ ...before.competitors[0], aliases: ['R'] }, before.competitors[1]],
      });
      const client = fakeClient({ brands: [before, after] });
      await (await track(client, ['competitors'])).commit();
      expect(client.upsert.firstCall.args[0].map((row) => row.section))
        .to.deep.equal(['competitors']);
    });

    it('measures brandContextText by the approved text only', async () => {
      const approved = { approved_text: 'Old', reviewed_fingerprint: 'fp1' };
      const client = fakeClient({
        brands: [brandRow(), brandRow()],
        texts: [
          textRow(approved), textRow({ ...approved, approved_text: 'New' }),
          textRow(approved), textRow({ ...approved, reviewed_fingerprint: 'fp2' }),
          textRow(approved), textRow({ ...approved, text: 'Suggested', input_fingerprint: 'fp3' }),
          null, null,
        ],
      });
      const stampedSections = () => client.upsert.getCalls()
        .map((call) => call.args[0].map((row) => row.section));

      await (await track(client, ['brandContextText', 'name'])).commit();
      expect(stampedSections(), 'approved text changed').to.deep.equal([['brandContextText']]);

      await (await track(client, ['brandContextText'])).commit();
      expect(client.upsert, 'suggestion dismissed').to.have.been.calledOnce;

      await (await track(client, ['brandContextText'])).commit();
      expect(client.upsert, 'suggestion-only change').to.have.been.calledOnce;

      await (await track(client, ['brandContextText'])).commit();
      expect(client.upsert, 'no text row').to.have.been.calledOnce;
      expect(client.from.withArgs('brands')).to.have.callCount(10);
    });

    it('logs and skips the stamp when a read fails, without throwing', async () => {
      const failed = () => Promise.resolve({ data: null, error: { message: 'boom' } });
      const client = fakeClient({ brands: [failed, brandRow(), failed] });
      const skipped = await track(client, ['name']);
      await skipped.commit();
      const tracker = await track(client, ['name']);
      await tracker.commit();

      expect(client.from).not.to.have.been.calledWith('brand_section_edits');
      expect(log.warn).to.have.been.calledTwice;
      expect(log.warn.firstCall.args[1]).to.deep.equal({
        phase: 'before-read', organizationId: ORG_ID, brandId: BRAND_ID, keys: ['name'], error: 'Failed to get brand: boom',
      });
      expect(log.warn.secondCall.args[1].phase).to.equal('commit');
      expect(JSON.stringify(log.warn.args)).not.to.include(EMAIL);
    });

    it('logs an upsert failure without throwing', async () => {
      const client = fakeClient({
        brands: [brandRow(), brandRow({ name: 'Changed' })],
        upsertError: { message: 'denied' },
      });
      await (await track(client, ['name'])).commit();
      expect(client.upsert).to.have.been.calledOnce;
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[1].error).to.equal('Failed to stamp section edits: denied');
    });

    it('skips the stamp, without hanging, when the before-read exceeds its budget', async () => {
      const client = fakeClient({ brands: [() => new Promise(() => {})] });
      const tracker = await track(client, ['name'], { budgetMs: 5 });
      await tracker.commit();
      expect(client.from).to.have.been.calledOnceWith('brands');
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[1].error).to.equal('section read exceeded its 5 ms budget');
    });

    it('logs and stops waiting, without hanging, when the upsert exceeds its budget', async () => {
      const client = fakeClient({
        brands: [brandRow(), brandRow({ name: 'Changed' })],
        upsertResult: () => new Promise(() => {}),
      });
      await (await track(client, ['name'], { budgetMs: 5 })).commit();
      expect(client.upsert).to.have.been.calledOnce;
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[1].error).to.equal('section-edit upsert exceeded its 5 ms budget');
    });

    it('logs to the console when the context has no logger', async () => {
      const consoleWarn = sandbox.stub(console, 'warn');
      delete context.log;
      const failed = () => Promise.reject(new Error('down'));
      const client = fakeClient({ brands: [failed] });
      await (await track(client, ['name'])).commit();
      expect(consoleWarn).to.have.been.calledOnce;
    });
  });

  function queuedClient(rows = []) {
    const upsert = sandbox.stub().resolves({ error: null });
    const from = sandbox.stub().callsFake((table) => {
      if (table === 'brand_section_edits') {
        return { upsert };
      }
      const query = {};
      ['select', 'eq', 'neq', 'in', 'not'].forEach((method) => {
        query[method] = sandbox.stub().returns(query);
      });
      query.maybeSingle = () => {
        const row = rows.shift();
        return typeof row === 'function' ? row() : Promise.resolve({ data: row, error: null });
      };
      return query;
    });
    return { from, upsert };
  }

  const stampedSections = (client) => client.upsert.getCalls()
    .flatMap(({ args: [rows] }) => rows.map((row) => row.section));

  describe('trackBrandContextEdits', () => {
    const ALIAS_A = 'a0000000-0000-4000-8000-00000000000a';
    const ALIAS_B = 'a0000000-0000-4000-8000-00000000000b';
    const ALIAS_C = 'a0000000-0000-4000-8000-00000000000c';
    const alias = (id, name, overrides = {}) => ({
      id, alias: name, position: 0, source: 'customer', status: 'active', updated_at: 't', ...overrides,
    });
    const detailsRow = ({
      profile, aliases, personas, goals, statuses = {},
    } = {}) => ({
      id: BRAND_ID,
      status: 'active',
      ...(profile ? {
        profile: [{ id: 'p1', updated_at: 't', ...profile }],
        field_status: Object.keys(profile).map((field) => ({
          section: 'profile', field, source: 'customer', status: statuses[field] ?? 'active',
        })),
      } : {}),
      ...(aliases ? { aliases } : {}),
      ...(personas ? { buyer_personas: personas } : {}),
      ...(goals ? { business_goals: goals } : {}),
    });
    const trackDetails = (client, selectors) => trackBrandContextEdits(context, {
      organizationId: ORG_ID, brandId: BRAND_ID, postgrestClient: client, ...selectors,
    });

    it('stamps details.profile when a named field changes, reading once per phase', async () => {
      const client = queuedClient([
        detailsRow({ profile: { brand_tagline: 'Old' } }),
        detailsRow({ profile: { brand_tagline: 'New' } }),
      ]);
      const tracker = await trackDetails(client, {
        fields: [{ section: 'profile', field: 'brandTagline' }],
      });
      expect(client.from).to.have.been.calledOnceWith('brands');
      await tracker.commit();
      expect(client.from.withArgs('brands')).to.have.been.calledTwice;
      expect(client.upsert).to.have.been.calledOnceWith([{
        organization_id: ORG_ID, brand_id: BRAND_ID, section: 'details.profile', updated_by: EMAIL,
      }], { onConflict: 'brand_id,section' });
    });

    it('does not stamp an unchanged field or item when other fields and items change meanwhile', async () => {
      const client = queuedClient([
        detailsRow({
          profile: { brand_tagline: 'Same', mission_statement: 'Old' },
          aliases: [alias(ALIAS_A, 'Sac'), alias(ALIAS_B, 'Old')],
        }),
        detailsRow({
          profile: { brand_tagline: 'Same', mission_statement: 'New' },
          aliases: [alias(ALIAS_A, 'Sac', { updated_at: 'u' }), alias(ALIAS_B, 'New')],
        }),
      ]);
      const tracker = await trackDetails(client, {
        fields: [{ section: 'profile', field: 'brandTagline' }],
        items: [{ section: 'aliases', id: ALIAS_A }],
      });
      await tracker.commit([{ section: 'aliases', id: ALIAS_A, currentId: ALIAS_A }]);
      expect(client.from.withArgs('brands')).to.have.been.calledTwice;
      expect(client.upsert).not.to.have.been.called;
      expect(log.warn).not.to.have.been.called;
    });

    it('stamps a rename, a delete and the add of a new item', async () => {
      const client = queuedClient([
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac')] }),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac', { status: 'deleted' }), alias(ALIAS_B, 'Sack')] }),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac')] }),
        detailsRow({ aliases: [] }),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac')] }),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac'), alias(ALIAS_C, 'Lovesac')] }),
      ]);
      const rename = await trackDetails(client, { items: [{ section: 'aliases', id: ALIAS_A }] });
      await rename.commit([{ section: 'aliases', id: ALIAS_A, currentId: ALIAS_B }]);
      const remove = await trackDetails(client, { items: [{ section: 'aliases', id: ALIAS_A }] });
      await remove.commit([{ section: 'aliases', id: ALIAS_A, currentId: ALIAS_A }]);
      const add = await trackDetails(client, { items: [{ section: 'aliases' }] });
      expect(client.from.withArgs('brands')).to.have.callCount(5);
      await add.commit([{ section: 'aliases', currentId: ALIAS_C }]);
      expect(stampedSections(client))
        .to.deep.equal(['details.aliases', 'details.aliases', 'details.aliases']);
    });

    it('stamps details.businessGoals for a goal edit and a goal add', async () => {
      const goal = (id, endDate) => ({
        id, title: 'Win NA sofas', statement: 'Lead.', end_date: endDate, position: 0, source: 'customer', status: 'active',
      });
      const client = queuedClient([
        detailsRow({ goals: [goal('goal-1', '2027-03-31')] }),
        detailsRow({ goals: [goal('goal-1', '2027-12-31')] }),
        detailsRow({ goals: [] }),
        detailsRow({ goals: [goal('goal-2', '2027-12-31')] }),
      ]);
      const edit = await trackDetails(client, { items: [{ section: 'businessGoals', id: 'goal-1' }] });
      await edit.commit([{ section: 'businessGoals', id: 'goal-1', currentId: 'goal-1' }]);
      const add = await trackDetails(client, { items: [{ section: 'businessGoals' }] });
      await add.commit([{ section: 'businessGoals', currentId: 'goal-2' }]);
      expect(stampedSections(client)).to.deep.equal(['details.businessGoals', 'details.businessGoals']);
    });

    it('does not stamp an add that resolves to an existing, unchanged item', async () => {
      const client = queuedClient([
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac')] }),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac')] }),
      ]);
      const tracker = await trackDetails(client, { items: [{ section: 'aliases' }] });
      await tracker.commit([{ section: 'aliases', currentId: ALIAS_A }]);
      expect(client.upsert).not.to.have.been.called;
    });

    it('stamps accepting or removing a suggestion, not dismissing one', async () => {
      const persona = (status) => ({
        id: 'persona-1', name: 'CFO', description: 'd', position: 0, source: 'ai_generated', status,
      });
      const tagline = (status) => detailsRow({ profile: { brand_tagline: 'AI' }, statuses: { brand_tagline: status } });
      const client = queuedClient([
        tagline('pending'), tagline('ignored'),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac', { status: 'pending' })] }),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac', { status: 'ignored' })] }),
        detailsRow({ personas: [persona('pending')] }), detailsRow({ personas: [persona('ignored')] }),
        detailsRow({ personas: [persona('pending')] }), detailsRow({ personas: [persona('deleted')] }),
        tagline('pending'), tagline('active'),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac', { status: 'active' })] }),
        detailsRow({ aliases: [alias(ALIAS_A, 'Sac', { status: 'ignored' })] }),
      ]);
      const profileField = { fields: [{ section: 'profile', field: 'brandTagline' }] };
      const aliasItem = { items: [{ section: 'aliases', id: ALIAS_A }] };

      await (await trackDetails(client, profileField)).commit();
      await (await trackDetails(client, aliasItem)).commit();
      await (await trackDetails(client, { items: [{ section: 'buyerPersonas', id: 'persona-1' }] })).commit();
      await (await trackDetails(client, { items: [{ section: 'buyerPersonas', name: 'cfo' }] })).commit();
      expect(client.upsert, 'dismissals').not.to.have.been.called;

      await (await trackDetails(client, profileField)).commit();
      await (await trackDetails(client, aliasItem)).commit();
      expect(stampedSections(client)).to.deep.equal(['details.profile', 'details.aliases']);
    });

    it('neither reads nor writes for untracked sections or a non-person caller', async () => {
      const client = queuedClient([detailsRow(), detailsRow()]);
      await (await trackDetails(client, {
        fields: [{ section: 'identity', field: 'brandName' }],
        items: [{ section: 'productLines', id: ALIAS_A }, { section: 'productLines' }],
      })).commit([{ section: 'productLines', currentId: ALIAS_A }]);
      await (await trackDetails(client, {})).commit();
      context.attributes.authInfo = personAuthInfo({ isS2SConsumer: () => true });
      await (await trackDetails(client, { items: [{ section: 'aliases', id: ALIAS_A }] })).commit();
      expect(client.from).not.to.have.been.called;
    });

    it('maps a legacy profile edit to profile fields and persona name selectors', async () => {
      const selectors = legacyProfileSelectors({
        key_products: ['Sactionals'],
        brand_tagline: 'Designed for Life',
        buyer_personas: { upsert: [{ name: 'CFO' }], remove: ['Old'] },
      });
      expect(selectors).to.deep.equal({
        fields: [
          { section: 'profile', field: 'discoveredProducts' },
          { section: 'profile', field: 'brandTagline' },
        ],
        items: [{ section: 'buyerPersonas', name: 'CFO' }, { section: 'buyerPersonas', name: 'Old' }],
      });
      expect(legacyProfileSelectors(null)).to.deep.equal({ fields: [], items: [] });

      const persona = (name, description) => ({
        id: `id-${name}`, name, description, position: 0, source: 'customer', status: 'active',
      });
      const client = queuedClient([
        detailsRow({ personas: [persona('cfo ', 'Old'), persona('Old', 'x'), persona('CTO', 'a')] }),
        detailsRow({ personas: [persona('CFO', 'New'), persona('CTO', 'b')] }),
      ]);
      const tracker = await trackDetails(client, selectors);
      await tracker.commit();
      expect(stampedSections(client)).to.deep.equal(['details.buyerPersonas']);
    });
  });

  describe('trackReviewStatusEdit', () => {
    const URL = 'https://acme.example/shop';
    const trackStatus = (client, section = 'urls', options = undefined) => trackReviewStatusEdit(context, {
      organizationId: ORG_ID, brandId: BRAND_ID, section, value: URL, postgrestClient: client,
    }, options);

    it('reads the one candidate with the setter scope', async () => {
      const client = queuedClient([{ status: 'pending' }]);
      await trackStatus(client, 'competitors');
      expect(client.from).to.have.been.calledOnceWith('competitors');
      const query = client.from.firstCall.returnValue;
      expect(query.select).to.have.been.calledOnceWith('status');
      expect(query.eq.args).to.deep.equal([['brand_id', BRAND_ID], ['name', URL]]);
      expect(query.neq).to.have.been.calledOnceWith('source', 'customer');
      expect(query.in).to.have.been.calledOnceWith('status', ['pending', 'active', 'ignored']);
    });

    [
      ['pending', { status: 'active' }, true],
      ['pending', { status: 'ignored' }, false],
      ['active', { status: 'ignored' }, true],
      ['ignored', { status: 'active' }, true],
      [undefined, { status: 'active' }, true],
      ['active', { status: 'active' }, false],
      ['pending', null, false],
    ].forEach(([before, updated, stamped]) => {
      it(`${stamped ? 'stamps' : 'does not stamp'} ${before ?? 'no row'} → ${updated?.status ?? 'no update'}`, async () => {
        const client = queuedClient([before ? { status: before } : null]);
        await (await trackStatus(client)).commit(updated);
        expect(stampedSections(client)).to.deep.equal(stamped ? ['urls'] : []);
      });
    });

    it('logs and skips the stamp, without throwing, when the before-read fails or times out', async () => {
      const client = queuedClient([
        { status: 'pending' },
        () => Promise.resolve({ data: null, error: { message: 'boom' } }),
        () => new Promise(() => {}),
      ]);
      await (await trackStatus(client, 'name')).commit({ status: 'active' });
      await (await trackStatus(client, 'socialAccounts')).commit({ status: 'pending' });
      await (await trackStatus(client)).commit({ status: 'active' });
      await (await trackStatus(client, 'relatedBrands', { budgetMs: 5 })).commit({ status: 'active' });
      expect(client.from.args.map(([table]) => table))
        .to.deep.equal(['brand_social_accounts', 'brand_urls', 'brand_associated_brands']);
      expect(client.upsert).not.to.have.been.called;
      expect(log.warn.args.map(([, details]) => details.error)).to.deep.equal([
        'Failed to read review status: boom',
        'section read exceeded its 5 ms budget',
      ]);
    });
  });

  describe('stampSectionEdits', () => {
    const stamp = (keys, postgrestClient, options = undefined) => stampSectionEdits(context, {
      organizationId: ORG_ID, brandId: BRAND_ID, keys, postgrestClient,
    }, options);

    it('upserts the given keys once for a person', async () => {
      const client = fakeClient();
      await stamp(['serenity.markets', 'serenity.markets', 'details.identity'], client);
      expect(client.from).to.have.been.calledOnceWith('brand_section_edits');
      expect(client.upsert).to.have.been.calledOnceWith([
        {
          organization_id: ORG_ID, brand_id: BRAND_ID, section: 'serenity.markets', updated_by: EMAIL,
        },
        {
          organization_id: ORG_ID, brand_id: BRAND_ID, section: 'details.identity', updated_by: EMAIL,
        },
      ], { onConflict: 'brand_id,section' });
    });

    it('logs and stops waiting, without hanging, when the upsert exceeds its budget', async () => {
      const client = fakeClient({ upsertResult: () => new Promise(() => {}) });
      await stamp(['serenity.markets'], client, { budgetMs: 5 });
      expect(client.upsert).to.have.been.calledOnce;
      expect(log.warn).to.have.been.calledOnceWith('brand-section-edits: section edits not stamped', {
        phase: 'stamp',
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        keys: ['serenity.markets'],
        error: 'section-edit upsert exceeded its 5 ms budget',
      });
    });

    it('does nothing for a non-person caller or without keys', async () => {
      const client = fakeClient();
      await stamp([], client);
      await stamp(undefined, client);
      context.attributes.authInfo = personAuthInfo({ isS2SConsumer: () => true });
      await stamp(['name'], client);
      expect(client.from).not.to.have.been.called;
    });

    it('rejects an invalid key without throwing or writing', async () => {
      const client = fakeClient();
      await stamp(['name', '1bad'], client);
      expect(client.from).not.to.have.been.called;
      expect(log.warn).to.have.been.calledOnce;
      expect(log.warn.firstCall.args[1]).to.deep.equal({
        phase: 'stamp', organizationId: ORG_ID, brandId: BRAND_ID, keys: ['name', '1bad'], error: 'invalid section key',
      });
    });

    it('builds the writer client when none is given and logs its failure', async () => {
      await stamp(['name']);
      expect(log.warn).to.have.been.calledWith('brand-section-edits: section edits not stamped', {
        phase: 'stamp',
        organizationId: ORG_ID,
        brandId: BRAND_ID,
        keys: ['name'],
        error: 'POSTGREST_URL is not configured for writer-consistent access',
      });
    });
  });
});
