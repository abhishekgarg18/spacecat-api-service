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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';

import {
  BRAND_CONTEXT_SECTIONS,
  buildBrandContextSelect,
  editBrandContext,
  getBrandContextDetails,
  mapBrandContextDetails,
  parseBrandContextChanges,
  parseBrandContextSections,
} from '../../src/support/brand-context-details.js';

use(chaiAsPromised);

const ORG = '0663cae1-b56f-43ba-8a4a-0ba1a0fccd1c';
const BRAND = '019ce709-c2c4-732c-8cd2-26ce75969809';
const ID = '01a1c06f-952d-7df5-91f4-dbc6a67115e8';
const KEYS = { organization_id: ORG, brand_id: BRAND };

const ROW = {
  id: BRAND,
  profile: {
    id: 'p1',
    ...KEYS,
    brand_tagline: 'Designed for Life',
    company_name: 'Acme',
    agent_version: 'v2',
    origin: 'ai_generated',
    status: 'active',
    updated_at: '2026-11-09T00:00:00Z',
    updated_by: 'mystique',
  },
  identity: [],
  generated_template: [{
    id: 't1',
    ...KEYS,
    text: 'Acme makes sofas.',
    template_status: 'ok',
    approved_text: 'Acme sells furniture.',
    approved_at: '2026-11-10T00:00:00Z',
    approved_by: 'a@example.com',
    approved_source: 'customer',
    reviewed_fingerprint: 'fp-1',
    reviewed_at: '2026-11-10T00:00:00Z',
  }],
  field_status: [
    {
      section: 'profile', field: 'brand_tagline', source: 'customer', status: 'active',
    },
    {
      section: 'industry', field: 'gics_classifications', source: 'ai_generated', status: 'pending',
    },
  ],
  industries: [
    {
      is_primary: false,
      origin: 'ai_generated',
      industry: {
        sector: 'S', industry_group: 'G', industry: 'I', sub_industry: 'Retail',
      },
    },
    {
      is_primary: true,
      origin: 'manual',
      industry: {
        sector: 'S', industry_group: 'G', industry: 'I', sub_industry: 'Home Furnishings',
      },
    },
    { is_primary: false, industry: null },
  ],
  aliases: [
    {
      id: 'a2', ...KEYS, alias: 'B', position: 1, status: 'pending',
    },
    {
      id: 'a1', ...KEYS, alias: 'A', position: 0, status: 'active',
    },
    {
      id: 'a3', ...KEYS, alias: 'Old', position: 2, status: 'deleted',
    },
    {
      id: 'a4', ...KEYS, alias: 'Gone', position: 3, status: 'expired',
    },
  ],
  product_lines: [{
    id: ID,
    category: 'Sofas',
    status: 'pending',
    topics: [
      { id: 'tp2', name: 'Two', position: 1 },
      {
        id: 'tp1', name: 'One', position: 0, product_line_id: ID,
      },
      { id: 'tp3', name: 'Ignored', status: 'deleted' },
    ],
  }],
  related_brands: [{
    id: 'r1', name: 'Rival', status: 'active', urls: [{ id: 'u1', url: 'https://rival.example' }],
  }],
  serenity: [{ id: 's1', ...KEYS, products_available: true }],
  serenity_markets: [{ id: 'm1', region: 'US', position: 0 }],
  serenity_competitors: null,
  serenity_products: [],
  experience_context: [],
  source_urls: [{ id: 'su2', url: 'b', position: 1 }, { id: 'su1', url: 'a', position: 0 }],
  facts: [
    { id: 'f2', fact_key: 'b_fact' },
    { id: 'f1', fact_key: 'a_fact', is_estimated: false },
  ],
  field_lineage: [{ fact_key: 'a_fact', field: 'brand_tagline', source: 'web' }],
  references: [
    { fact_key: 'a_fact', url: 'https://2', position: 1 },
    { fact_key: 'a_fact', url: 'https://1', position: 0 },
  ],
};

describe('brand-context-details', () => {
  describe('parseBrandContextSections', () => {
    it('defaults to every section', () => {
      expect(parseBrandContextSections(undefined).sections).to.equal(BRAND_CONTEXT_SECTIONS);
      expect(parseBrandContextSections(' ').sections).to.equal(BRAND_CONTEXT_SECTIONS);
    });

    it('accepts known names, trimmed and deduplicated', () => {
      expect(parseBrandContextSections('profile, aliases,profile').sections)
        .to.deep.equal(['profile', 'aliases']);
    });

    it('rejects unknown or empty names', () => {
      expect(parseBrandContextSections('profile,nope').error).to.match(/^Unknown brand context section/);
      expect(parseBrandContextSections(',').error).to.match(/^Unknown brand context section/);
      ['constructor', '__proto__', 'toString', 'hasOwnProperty'].forEach((name) => {
        expect(parseBrandContextSections(name).error).to.match(/^Unknown brand context section/);
      });
    });
  });

  describe('buildBrandContextSelect', () => {
    it('embeds field review status only for field sections', () => {
      expect(buildBrandContextSelect(['aliases']))
        .to.equal('id,status,aliases:brand_context_aliases(*)');
      expect(buildBrandContextSelect(['generatedTemplate', 'productLines'])).to.equal(
        'id,status,field_status:brand_context_field_status(*),'
        + 'generated_template:brand_context_generated_template(*),'
        + 'product_lines:brand_context_product_lines(*,topics:brand_context_product_line_topics(*))',
      );
    });
  });

  describe('mapBrandContextDetails', () => {
    const all = mapBrandContextDetails(ROW, BRAND_CONTEXT_SECTIONS);

    it('maps scalar sections to reviewed fields and metadata', () => {
      expect(all.profile.fields.brandTagline).to.deep.equal({ value: 'Designed for Life', source: 'customer', status: 'active' });
      expect(all.profile.fields.companyName).to.deep.equal({ value: 'Acme', source: null, status: 'pending' });
      expect(all.profile.fields).to.not.have.any.keys('id', 'organizationId', 'agentVersion', 'status', 'updatedAt');
      expect(all.profile.metadata).to.deep.equal({
        agentVersion: 'v2', enrichmentVersion: null, lastEnrichedAt: null, origin: 'ai_generated', status: 'active',
      });
      expect(all.profile.updatedBy).to.equal('mystique');
      expect(all.generatedTemplate.metadata.templateStatus).to.equal('ok');
      expect(all.generatedTemplate.fields).to.have.all.keys('text');
      expect(all.generatedTemplate.updatedAt).to.equal(null);
      expect(all.identity).to.equal(null);
    });

    it('maps a template row that only holds the approved text to null', () => {
      const row = {
        id: 'x',
        generated_template: [{
          id: 't1', ...KEYS, text: null, aliases: [], approved_text: 'Mine', approved_at: '2026-11-10T00:00:00Z', approved_source: 'ai_generated',
        }],
      };
      expect(mapBrandContextDetails(row, ['generatedTemplate']).generatedTemplate).to.equal(null);
    });

    it('lists industries primary first with the field review status', () => {
      const { value, source, status } = all.industry.fields.gicsClassifications;
      expect(value.map((c) => [c.subIndustry, c.isPrimary, c.origin])).to.deep.equal([
        ['Home Furnishings', true, 'manual'], ['Retail', false, 'ai_generated'],
      ]);
      expect([source, status]).to.deep.equal(['ai_generated', 'pending']);
    });

    it('orders list items and hides deleted and expired ones', () => {
      expect(all.aliases.map((a) => a.id)).to.deep.equal(['a1', 'a2']);
      expect(all.aliases[0]).to.not.have.any.keys('organizationId', 'brandId');
      expect(all.productLines[0].topics.map((t) => t.id)).to.deep.equal(['tp1', 'tp2']);
      expect(all.productLines[0].topics[0].productLineId).to.equal(ID);
      expect(all.relatedBrands[0].urls).to.deep.equal([{ id: 'u1', url: 'https://rival.example' }]);
      expect(all.buyerPersonas).to.deep.equal([]);
    });

    it('keeps the order of items with the same position stable by id', () => {
      const rows = [{ id: 'b', position: 0, status: 'active' }, { id: 'a', status: 'active' }, { id: 'c', position: -1, status: 'active' }];
      const out = mapBrandContextDetails({ id: 'x', aliases: rows }, ['aliases']);
      expect(out.aliases.map((a) => a.id)).to.deep.equal(['c', 'a', 'b']);
    });

    it('maps the read-only sections', () => {
      expect(all.serenity).to.include({ id: 's1', productsAvailable: true });
      expect(all.serenity.markets).to.have.length(1);
      expect(all.serenity.competitors).to.deep.equal([]);
      expect(all.experienceContext).to.equal(null);
      expect(all.sourceUrls.map((u) => u.id)).to.deep.equal(['su1', 'su2']);
      expect(all.facts.map((f) => f.factKey)).to.deep.equal(['a_fact', 'b_fact']);
      expect(all.facts[0].fields).to.deep.equal([{ field: 'brand_tagline', source: 'web' }]);
      expect(all.facts[0].references.map((r) => r.url)).to.deep.equal(['https://1', 'https://2']);
      expect(all.facts[1]).to.deep.include({ fields: [], references: [] });
    });

    it('maps an Experience Context with its rules and profile items', () => {
      const out = mapBrandContextDetails({
        ...ROW,
        experience_context: { id: 'e1', ...KEYS, tone_label: 'Warm' },
        experience_context_rules: [{ id: 'r1', position: 0 }],
        serenity: null,
      }, ['experienceContext', 'serenity']);
      expect(out.experienceContext).to.deep.equal({
        id: 'e1', toneLabel: 'Warm', rules: [{ id: 'r1', position: 0 }], profileItems: [],
      });
      expect(out.serenity).to.deep.equal({ markets: [{ id: 'm1', region: 'US', position: 0 }], competitors: [], products: [] });
    });
  });

  describe('getBrandContextDetails', () => {
    const clientWith = (result) => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        not: sinon.stub().returnsThis(),
        maybeSingle: sinon.stub().resolves(result),
      };
      return { client: { from: sinon.stub().returns(query) }, query };
    };

    it('reads the brand scoped to the organization', async () => {
      const { client, query } = clientWith({ data: ROW, error: null });
      const out = await getBrandContextDetails(ORG, BRAND, client, ['aliases']);
      expect(client.from.calledOnceWith('brands')).to.equal(true);
      expect(query.select.firstCall.args[0]).to.equal('id,status,aliases:brand_context_aliases(*)');
      expect(query.eq.args).to.deep.equal([['organization_id', ORG], ['id', BRAND]]);
      expect(out.brandId).to.equal(BRAND);
      expect(Object.keys(out.sections)).to.deep.equal(['aliases']);
    });

    it('filters deleted and expired rows out of the list embeds, not out of the brand', async () => {
      const { client, query } = clientWith({ data: ROW, error: null });
      await getBrandContextDetails(ORG, BRAND, client, ['aliases', 'productLines', 'profile']);
      expect(query.not.args).to.deep.equal([
        ['aliases.status', 'in', '(deleted,expired)'],
        ['product_lines.status', 'in', '(deleted,expired)'],
        ['product_lines.topics.status', 'in', '(deleted,expired)'],
      ]);
    });

    it('returns null for an unknown or deleted brand and throws on a read error', async () => {
      expect(await getBrandContextDetails(ORG, BRAND, clientWith({ data: null, error: null }).client, ['aliases']))
        .to.equal(null);
      expect(await getBrandContextDetails(ORG, BRAND, clientWith({ data: { ...ROW, status: 'deleted' }, error: null }).client, ['aliases']))
        .to.equal(null);
      await expect(getBrandContextDetails(ORG, BRAND, clientWith({ data: null, error: { message: 'boom' } }).client, ['aliases']))
        .to.be.rejectedWith('Failed to read brand context details: boom');
      await expect(getBrandContextDetails(ORG, BRAND, null, ['aliases']))
        .to.be.rejectedWith('PostgREST client is required');
    });
  });

  describe('parseBrandContextChanges', () => {
    it('converts camelCase changes to the RPC input', () => {
      const { changes, sections, error } = parseBrandContextChanges({
        items: [
          { section: 'productLineTopics', id: ID, status: 'ignored' },
          { section: 'associatedBrands', id: ID, values: { baseUrl: 'https://x.example' } },
        ],
        add: [{ section: 'productLineTopics', productLineId: ID, values: { name: 'Sofas' } }],
        fields: [
          { section: 'profile', field: 'brandTagline', value: 'Hi' },
          { section: 'industry', field: 'gicsClassifications', status: 'active' },
        ],
      });
      expect(error).to.equal(undefined);
      expect(changes).to.deep.equal({
        items: [
          { section: 'product_line_topics', id: ID, status: 'ignored' },
          { section: 'associated_brands', id: ID, values: { base_url: 'https://x.example' } },
        ],
        add: [{ section: 'product_line_topics', product_line_id: ID, values: { name: 'Sofas' } }],
        fields: [
          { section: 'profile', field: 'brand_tagline', value: 'Hi' },
          { section: 'industry', field: 'gics_classifications', status: 'active' },
        ],
      });
      expect(sections).to.deep.equal(['productLines', 'associatedBrands', 'profile', 'industry']);
    });

    [
      [null, 'Request body must be an object'],
      [[], 'Request body must be an object'],
      [{ extra: [] }, 'Unknown body key: extra'],
      [{ items: {} }, 'items must be an array'],
      [{}, 'Between 1 and 200 changes are required'],
      [{ items: [] }, 'Between 1 and 200 changes are required'],
      [{ items: ['x'] }, 'Each item change must be an object'],
      [{ items: [{ section: 'nope', id: ID, status: 'active' }] }, 'Unknown list section in items'],
      [{ items: [{ section: 'profile', id: ID, status: 'active' }] }, 'Unknown list section in items'],
      [{ items: [{ section: 'aliases', id: 'x', status: 'active' }] }, 'items[].id must be a valid UUID'],
      [{ items: [{ section: 'aliases', id: ID }] }, 'An item change needs status or values'],
      [{ items: [{ section: 'aliases', id: ID, status: 'pending' }] }, 'status must be one of: active, ignored, deleted'],
      [{ items: [{ section: 'aliases', id: ID, values: {} }] }, 'values must be a non-empty object'],
      [{ items: [{ section: 'aliases', id: ID, values: { Bad_key: 1 } }] }, 'values keys must be camelCase field names'],
      [{ add: [{ section: 'aliases', values: { alias: 'A' }, id: ID }] }, 'Unknown add change key: id'],
      [{ add: [{ section: 'serenity', values: { a: 1 } }] }, 'Unknown list section in add'],
      [{ add: [{ section: 'productLineTopics', values: { name: 'A' } }] }, 'productLineId is required for productLineTopics, and only there'],
      [{ add: [{ section: 'aliases', productLineId: ID, values: { alias: 'A' } }] }, 'productLineId is required for productLineTopics, and only there'],
      [{ add: [{ section: 'productLineTopics', productLineId: 'x', values: { name: 'A' } }] }, 'productLineId must be a valid UUID'],
      [{ add: [{ section: 'aliases', values: 'A' }] }, 'values must be a non-empty object'],
      [{ fields: [{ section: 'aliases', field: 'alias', value: 'A' }] }, 'Unknown field section in fields'],
      [{ fields: [{ section: 'profile', field: 'brand_tagline', value: 'A' }] }, 'fields[].field must be a camelCase field name'],
      [{ fields: [{ section: 'profile', field: 3, value: 'A' }] }, 'fields[].field must be a camelCase field name'],
      [{ fields: [{ section: 'profile', field: 'updatedBy', value: 'x' }] }, 'fields[].field must not be one of: id, organizationId, brandId, createdAt, createdBy, updatedAt, updatedBy'],
      [{ add: [{ section: 'aliases', values: { brandId: ID, alias: 'x' } }] }, 'values keys must not include: id, organizationId, brandId, createdAt, createdBy, updatedAt, updatedBy'],
      [{ items: [{ section: 'aliases', id: ID, values: { id: ID } }] }, 'values keys must not include: id, organizationId, brandId, createdAt, createdBy, updatedAt, updatedBy'],
      [{ fields: [{ section: 'generatedTemplate', field: 'approvedText', value: 'x' }] }, 'generatedTemplate.approvedText is not editable here'],
      [{ fields: [{ section: 'profile', field: 'brandTagline' }] }, 'A field change needs status or value'],
      [{ fields: [{ section: 'profile', field: 'brandTagline', status: 'nope' }] }, 'status must be one of: active, ignored, deleted'],
    ].forEach(([body, message]) => {
      it(`rejects ${JSON.stringify(body)}`, () => {
        expect(parseBrandContextChanges(body).error).to.equal(message);
      });
    });

    it('rejects more than 200 changes, also across arrays', () => {
      const items = Array.from({ length: 201 }, () => ({ section: 'aliases', id: ID, status: 'active' }));
      expect(parseBrandContextChanges({ items }).error).to.equal('Between 1 and 200 changes are required');
      expect(parseBrandContextChanges({
        items: items.slice(0, 150),
        fields: Array.from({ length: 51 }, () => ({ section: 'profile', field: 'brandTagline', status: 'active' })),
      }).error).to.equal('Between 1 and 200 changes are required');
    });

    it('caps the size of each value and of all values together', () => {
      const text = (length) => 'x'.repeat(length);
      expect(parseBrandContextChanges({
        fields: [{ section: 'generatedTemplate', field: 'text', value: text(100_000) }],
      }).error).to.equal(undefined);
      expect(parseBrandContextChanges({
        add: [{ section: 'aliases', values: { alias: text(200_000) } }],
      }).error).to.equal('Each values or value may hold at most 200000 characters of JSON');
      expect(parseBrandContextChanges({
        fields: [{ section: 'generatedTemplate', field: 'text', value: text(200_000) }],
      }).error).to.equal('Each values or value may hold at most 200000 characters of JSON');
      const items = Array.from({ length: 6 }, () => ({ section: 'aliases', id: ID, values: { alias: text(190_000) } }));
      expect(parseBrandContextChanges({ items }).error)
        .to.equal('All values together may hold at most 1000000 characters of JSON');
    });
  });

  describe('editBrandContext', () => {
    const edit = (result) => {
      const postgrestClient = { rpc: sinon.stub().resolves(result) };
      return {
        postgrestClient,
        run: () => editBrandContext({
          organizationId: ORG, brandId: BRAND, changes: { items: [] }, updatedBy: 'me@example.com', postgrestClient,
        }),
      };
    };

    it('calls the RPC and returns the changed rows in camelCase', async () => {
      const { postgrestClient, run } = edit({
        data: {
          brand_id: BRAND,
          items: [{ section: 'product_lines', id: ID, current_id: 'n1' }],
          fields: [{ section: 'generated_template', field: 'how_to_win' }],
        },
        error: null,
      });
      expect(await run()).to.deep.equal({
        items: [{ section: 'productLines', id: ID, currentId: 'n1' }],
        fields: [{ section: 'generatedTemplate', field: 'howToWin' }],
      });
      expect(postgrestClient.rpc.firstCall.args).to.deep.equal(['wrpc_edit_brand_context', {
        p_organization_id: ORG, p_brand_id: BRAND, p_changes: { items: [] }, p_updated_by: 'me@example.com',
      }]);
      const empty = await edit({ data: null, error: null }).run();
      expect(empty).to.deep.equal({ items: [], fields: [] });
    });

    [
      [{ code: '22023', message: 'Unknown profile field: nope' }, 400, 'Unknown profile field: nope', 'brand_context_edit_rejected'],
      [{ code: '22P02', message: 'invalid input syntax' }, 400, 'A brand context value is not valid', 'brand_context_edit_rejected'],
      [{ code: '23514', message: 'check' }, 400, 'A brand context value is not valid', 'brand_context_edit_rejected'],
      [{ code: '23505', message: 'duplicate key value violates "uq_x"' }, 409, 'The change gives two brand context items the same name', 'brand_context_edit_conflict'],
      [{ code: '55P03', message: 'lock' }, 503, 'The brand context is being updated; retry shortly', 'brand_context_edit_busy'],
      [{ code: '40001', message: 'serialize' }, 503, 'The brand context is being updated; retry shortly', 'brand_context_edit_busy'],
      [{ code: '40P01', message: 'deadlock' }, 503, 'The brand context is being updated; retry shortly', 'brand_context_edit_busy'],
      [{ code: 'PGRST202', message: 'missing' }, 503, 'Brand context editing is not available yet', 'brand_context_edit_unavailable'],
    ].forEach(([error, status, message, code]) => {
      it(`maps ${error.code} to ${status}`, async () => {
        const err = await edit({ data: null, error }).run().catch((e) => e);
        expect([err.status, err.message, err.code]).to.deep.equal([status, message, code]);
        expect(err.cause).to.equal(error);
      });
    });

    it('throws other errors and requires a client', async () => {
      const down = { message: 'down' };
      const err = await edit({ data: null, error: down }).run().catch((e) => e);
      expect([err.message, err.status, err.cause]).to.deep.equal(['Failed to edit brand context: down', undefined, down]);
      await expect(editBrandContext({ postgrestClient: {} })).to.be.rejectedWith('PostgREST client is required');
    });
  });
});
