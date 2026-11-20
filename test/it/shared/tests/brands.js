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
import { clearSerenityFlagCache } from '../../../../src/support/serenity/serenity-active.js';
import { BRAND_CONTEXT_SECTIONS } from '../../../../src/support/brand-context-details.js';
import {
  ORG_1_ID,
  ORG_2_ID,
  BRAND_1_ID,
  SITE_1_ID,
  SITE_2_ID,
  SITE_2_BASE_URL,
  SITE_3_ID, // belongs to ORG_2, not ORG_1 (seed-data/sites.js) — used for cross-org tests
  MARKET_SITE_1_ID,
  MARKET_SITE_1_BASE_URL,
} from '../seed-ids.js';
import { stubProvisioningEnqueue, SEMRUSH_AUDIENCE_HEADERS } from '../helpers/provisioning-enqueue-stub.js';

use(sinonChai);

/**
 * @param {Function} getHttpClient
 * @param {Function} resetData
 * @param {object} [fixtures] - optional backend-specific seeders (LLMO-7617); a test whose
 *   seeder is absent skips: `reviewCandidates(brandId)`, `candidateLifecycle(brandId)`,
 *   `brandContext(brandId, { status })`, `brandContextDetails(brandId)`,
 *   `brandContextSuggestion(brandId, { text, fingerprint, generatedAt })`.
 */
export default function brandsTests(getHttpClient, resetData, fixtures = {}) {
  describe('Brands v2 competitor aliases', () => {
    before(() => resetData());

    it('rejects invalid competitor saves and preserves an omitted exact-name URL', async () => {
      const http = getHttpClient();
      const createPath = `/v2/orgs/${ORG_1_ID}/brands`;
      const invalid = await http.admin.post(createPath, {
        name: 'Invalid Competitor URL', status: 'pending', competitors: [{ name: 'Missing' }],
      });
      expect(invalid.status).to.equal(400);
      expect(invalid.body.message).to.include('Missing');
      const created = await http.admin.post(createPath, {
        name: 'URL Contract IT',
        status: 'pending',
        competitors: [{ name: 'Rival', url: ' HTTPS://EXAMPLE.COM:443/a/../b?Q=%2f#Frag ' }],
      });
      expect(created.status).to.equal(201);
      const path = `${createPath}/${created.body.id}`;
      const saved = await http.admin.patch(path, {
        competitors: [{ name: 'Rival', aliases: ['R'] }],
      });
      expect(saved.status).to.equal(200);
      expect(saved.body.competitors[0].url).to.equal('https://example.com:443/a/../b?Q=%2f#Frag');
      for (const url of [null, '', 'https://user:password@example.com']) {
        // eslint-disable-next-line no-await-in-loop
        const rejected = await http.admin.patch(path, {
          description: 'Must not persist', competitors: [{ name: 'Rival', url }],
        });
        expect(rejected.status).to.equal(400);
      }
      const kept = await http.admin.get(path);
      expect(kept.body.updatedAt).to.equal(saved.body.updatedAt);
      expect(kept.body.description).not.to.equal('Must not persist');
      const renamed = await http.admin.patch(path, { competitors: [{ name: 'rival' }] });
      expect(renamed.status).to.equal(400);
    });

    [true, false].forEach((echoUnchanged) => {
      it(`does not return a concurrently rejected ${echoUnchanged ? 'unchanged' : 'omitted'} discovery`, async function test() {
        if (!fixtures.withCompetitorWriteBlocked || !fixtures.reviewCandidates) {
          this.skip();
        }
        const http = getHttpClient();
        const created = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name: `Concurrent Competitor ${echoUnchanged}`,
          status: 'pending',
          competitors: [{ name: 'Own Rival', url: 'https://own-rival.example', aliases: ['Original'] }],
        });
        expect(created.status, JSON.stringify(created.body)).to.equal(201);
        const path = `/v2/orgs/${ORG_1_ID}/brands/${created.body.id}`;
        await fixtures.reviewCandidates(created.body.id);
        const entries = [{ name: 'Own Rival', aliases: ['Changed'] }];
        if (echoUnchanged) {
          entries.push({
            name: 'Accepted Rival',
            url: 'https://accepted-rival.example',
            regions: [],
            aliases: [],
            source: 'ai_generated',
            status: 'active',
          });
        }
        const saved = await fixtures.withCompetitorWriteBlocked(
          created.body.id,
          'Own Rival',
          async (waitForBlocked, release) => {
            const pendingSave = http.admin.patch(path, { competitors: entries });
            await waitForBlocked();
            const beforeReview = await http.admin.get(path);
            const reviewed = await http.admin.patch(`${path}/competitors/status`, {
              name: 'Accepted Rival', status: 'ignored',
            });
            expect(reviewed.status).to.equal(200);
            expect(reviewed.body.status).to.equal('ignored');
            const afterReview = await http.admin.get(path);
            expect(afterReview.body.updatedAt).to.equal(beforeReview.body.updatedAt);
            await release();
            return pendingSave;
          },
        );
        expect(saved.status, JSON.stringify(saved.body)).to.equal(200);
        expect(saved.body.competitors.map((row) => row.name)).to.deep.equal(['Own Rival']);
        expect(saved.body.competitors[0].aliases).to.deep.equal(['Changed']);
        const persisted = await http.admin.get(path);
        expect(persisted.body.competitors).to.deep.equal(saved.body.competitors);
        expect(persisted.body.updatedAt).to.equal(saved.body.updatedAt);
      });
    });

    it('persists aliases across repeated saves, preserves omission, and clears explicitly', async () => {
      const http = getHttpClient();
      const created = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Competitor Alias Brand',
        status: 'pending',
        region: ['US'],
        competitors: [{ name: 'Rival', url: 'https://rival.example', aliases: ['Original'] }],
      });
      expect(created.status, JSON.stringify(created.body)).to.equal(201);
      const path = `/v2/orgs/${ORG_1_ID}/brands/${created.body.id}`;
      for (let save = 0; save < 2; save += 1) {
        // eslint-disable-next-line no-await-in-loop
        const saved = await http.admin.patch(path, {
          competitors: [{
            name: 'Rival',
            aliases: [' New ', 'new', 'Other'],
            source: 'ai_generated',
            status: 'pending',
          }],
        });
        expect(saved.status).to.equal(200);
        expect(saved.body.competitors[0]).to.include({ source: 'customer', status: 'active' });
        expect(saved.body.competitors[0].aliases).to.deep.equal(['New', 'Other']);
      }
      const preserved = await http.admin.patch(path, { competitors: [{ name: 'Rival' }] });
      expect(preserved.status).to.equal(200);
      expect(preserved.body.competitors[0].aliases).to.deep.equal(['New', 'Other']);
      const cleared = await http.admin.patch(path, { competitors: [{ name: 'Rival', aliases: [] }] });
      expect(cleared.status).to.equal(200);
      const read = await http.admin.get(path);
      expect(read.body.competitors[0].aliases).to.deep.equal([]);
      const invalid = await http.admin.patch(path, {
        competitors: [{ name: 'Rival', aliases: [123] }],
      });
      expect(invalid.status).to.equal(400);
      const distinct = await http.admin.patch(path, {
        competitors: [
          { name: 'Rival' },
          {
            name: 'rival', url: 'https://lower.example', aliases: ['Lower'], source: 'discovered', status: 'ignored',
          },
        ],
      });
      expect(distinct.status).to.equal(200);
      expect(distinct.body.competitors.map((c) => c.name)).to.have.members(['Rival', 'rival']);
      expect(distinct.body.competitors.find((c) => c.name === 'rival'))
        .to.include({ source: 'customer', status: 'active' });
      const removed = await http.admin.patch(path, { competitors: [] });
      expect(removed.status).to.equal(200);
      expect(removed.body.competitors).to.deep.equal([]);
    });

    it('edits accepted AI aliases without promoting pending or ignored candidates', async function test() {
      if (!fixtures.reviewCandidates) {
        this.skip();
      }
      const http = getHttpClient();
      const created = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Governed Competitor Alias Brand', status: 'pending', region: ['US'],
      });
      expect(created.status, JSON.stringify(created.body)).to.equal(201);
      await fixtures.reviewCandidates(created.body.id);
      const path = `/v2/orgs/${ORG_1_ID}/brands/${created.body.id}`;
      const saved = await http.admin.patch(path, {
        competitors: [
          { name: 'Accepted Rival', aliases: ['Accepted Alias'], source: 'customer' },
          { name: 'Found Rival', aliases: ['Not Approved'], status: 'active' },
          { name: 'Rejected Rival', aliases: ['Not Approved'], status: 'active' },
        ],
      });
      expect(saved.status).to.equal(200);
      expect(saved.body.competitors).to.deep.equal([{
        name: 'Accepted Rival',
        url: 'https://accepted-rival.example',
        aliases: ['Accepted Alias'],
        regions: [],
        source: 'ai_generated',
        status: 'active',
      }]);
      const read = await http.admin.get(`${path}?include=candidates`);
      expect(read.body.competitors.find((c) => c.name === 'Found Rival'))
        .to.include({ source: 'discovered', status: 'pending' });
      expect(read.body.competitors.find((c) => c.name === 'Found Rival').aliases).to.deep.equal([]);
      const omitted = await http.admin.patch(path, { competitors: [] });
      expect(omitted.status).to.equal(200);
      expect(omitted.body.competitors[0].aliases).to.deep.equal(['Accepted Alias']);
    });

    it('makes an accepted AI competitor customer-owned when its url or regions are edited', async function test() {
      if (!fixtures.reviewCandidates) {
        this.skip();
      }
      const http = getHttpClient();
      const edits = [
        ['url', { url: 'https://accepted-rival-new.example' }],
        ['regions', { regions: ['US'] }],
      ];
      for (const [label, edit] of edits) {
        // eslint-disable-next-line no-await-in-loop
        const created = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name: `Source Flip ${label} Brand`, status: 'pending', region: ['US'],
        });
        expect(created.status, JSON.stringify(created.body)).to.equal(201);
        // eslint-disable-next-line no-await-in-loop
        await fixtures.reviewCandidates(created.body.id);
        const path = `/v2/orgs/${ORG_1_ID}/brands/${created.body.id}`;
        // eslint-disable-next-line no-await-in-loop
        const saved = await http.admin.patch(path, {
          competitors: [{ name: 'Accepted Rival', ...edit }],
        });
        expect(saved.status, `${label}: ${JSON.stringify(saved.body)}`).to.equal(200);
        // eslint-disable-next-line no-await-in-loop
        const read = await http.admin.get(path);
        const row = read.body.competitors.find((c) => c.name === 'Accepted Rival');
        expect(row, label).to.include({ source: 'customer', status: 'active' });
        expect(row, label).to.deep.include(edit);
      }
    });
  });

  describe('Brands v2 configuration regions independent of provisioning', () => {
    before(() => resetData());

    it('preserves bound GET/PATCH and review scopes without clearing omitted discoveries', async function boundConfiguration() {
      if (!fixtures.boundConfiguration) {
        this.skip();
      }
      const http = getHttpClient();
      const created = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Bound configuration regions IT',
        status: 'pending',
        region: ['US'],
        brandAliases: [{ name: 'Legacy alias', regions: ['US'] }],
      });
      expect(created.status).to.equal(201);
      const brandId = created.body.id;
      const readStored = await fixtures.boundConfiguration(brandId);
      const base = `/v2/orgs/${ORG_1_ID}/brands/${brandId}`;
      const read = await http.admin.get(base);
      expect(read.status).to.equal(200);
      expect(read.body.region).to.deep.equal(['US']);
      expect(read.body.brandAliases[0].regions).to.deep.equal(['US']);
      expect((await readStored()).brand_aliases[0].regions).to.deep.equal(['US']);

      const patched = await http.admin.patch(base, {
        region: ['US'],
        expectedUpdatedAt: read.body.updatedAt,
        brandAliases: [{ name: 'US alias', regions: ['US'] }],
        competitors: [{ name: 'Rival', url: 'https://rival.example', regions: ['US'] }],
        relatedBrands: [{ name: 'Associated', url: 'https://associated.example', regions: ['US'] }],
        socialAccounts: [{ url: 'https://social.example/brand', regions: ['US'] }],
        earnedContent: [{ name: 'News', url: 'https://news.example/brand', regions: ['US'] }],
      });
      expect(patched.status).to.equal(200);
      const stored = await readStored();
      expect(stored.regions).to.deep.equal(['US']);
      for (const table of [
        'brand_aliases', 'brand_associated_brands', 'brand_social_accounts', 'brand_earned_sources',
      ]) {
        expect(stored[table]).to.have.length(1);
        expect(stored[table][0].regions, table).to.deep.equal(['US']);
      }
      expect(stored.competitors.find((row) => row.name === 'Rival').regions).to.deep.equal(['US']);
      const discoveries = stored.competitors.filter((row) => row.source === 'discovered');
      expect(discoveries).to.have.length(2);
      discoveries.forEach((row) => expect(row.regions).to.deep.equal(['US']));

      const metadata = await http.admin.patch(base, { description: 'Metadata only', relatedBrands: null });
      expect(metadata.status).to.equal(200);
      expect(metadata.body.relatedBrands).to.have.length(1);
      expect((await readStored()).brand_associated_brands).to.have.length(1);
      const upserted = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: created.body.name,
        status: 'pending',
        region: ['GB'],
      });
      expect(upserted.status).to.equal(201);
      expect(upserted.body.semrushSubWorkspaceId).to.equal(metadata.body.semrushSubWorkspaceId);
      expect(upserted.body.region).to.deep.equal(['GB']);
      expect(upserted.body.brandAliases).to.have.length(1);
      expect((await readStored()).regions).to.deep.equal(['GB']);
      const review = await http.admin.patch(`${base}/competitors/status`, {
        name: 'Accepted discovery', status: 'active',
      });
      expect(review.status).to.equal(200);
      const reviewed = await readStored();
      expect(reviewed.competitors.find((row) => row.name === 'Accepted discovery').regions)
        .to.deep.equal(['US']);
      expect(reviewed.competitors.find((row) => row.name === 'Rejected discovery').regions)
        .to.deep.equal(['US']);
      const stale = await http.admin.patch(base, {
        expectedUpdatedAt: read.body.updatedAt, brandAliases: [],
      });
      expect(stale.status).to.equal(409);
      expect((await readStored()).brand_aliases).to.have.length(1);

      const marketAgnostic = await http.admin.patch(base, {
        region: [],
        brandAliases: [{ name: 'US alias', regions: [] }],
        competitors: [{ name: 'Rival', url: 'https://rival.example', regions: [] }],
        relatedBrands: [{ name: 'Associated', url: 'https://associated.example', regions: [] }],
        socialAccounts: [{ url: 'https://social.example/brand', regions: [] }],
        earnedContent: [{ name: 'News', url: 'https://news.example/brand', regions: [] }],
      });
      expect(marketAgnostic.status).to.equal(200);
      const marketAgnosticStored = await readStored();
      expect(marketAgnosticStored.regions).to.deep.equal([]);
      for (const table of [
        'brand_aliases', 'brand_associated_brands', 'brand_social_accounts', 'brand_earned_sources',
      ]) {
        expect(marketAgnosticStored[table][0].regions, table).to.deep.equal([]);
      }
      expect(marketAgnosticStored.competitors.find((row) => row.name === 'Rival').regions)
        .to.deep.equal([]);
      marketAgnosticStored.competitors.filter((row) => row.source === 'discovered')
        .forEach((row) => expect(row.regions).to.deep.equal(['US']));
    });
  });

  describe('Brands v2 section edits', () => {
    before(() => resetData());

    it('returns the person edit time per section only with ?include=sectionEdits', async () => {
      const http = getHttpClient();
      const editor = http.llmoAdmin;
      // The IT token carries the IMS user id on `sub` (and `email`).
      const editorImsId = 'test-llmo-admin@example.com';

      const createRes = await http.admin.post(
        `/v2/orgs/${ORG_1_ID}/brands`,
        { name: 'Section Edits Brand', region: ['US'], status: 'pending' },
      );
      expect(createRes.status).to.equal(201);
      const url = `/v2/orgs/${ORG_1_ID}/brands/${createRes.body.id}`;

      const patch = await editor.patch(url, { description: 'Edited by a person' });
      expect(patch.status, JSON.stringify(patch.body)).to.equal(200);
      expect(patch.body).to.not.have.property('sectionEdits');

      const withEdits = await editor.get(`${url}?include=sectionEdits`);
      expect(withEdits.status).to.equal(200);
      const { description } = withEdits.body.sectionEdits;
      expect(description.updatedBy).to.equal(editorImsId);
      expect(description.updatedAt).to.match(/^\d{4}-\d{2}-\d{2}T/);
      expect(Number.isNaN(Date.parse(description.updatedAt))).to.equal(false);
      expect(withEdits.body.sectionEdits).to.not.have.property('name');

      const plain = await editor.get(url);
      expect(plain.status).to.equal(200);
      expect(plain.body).to.not.have.property('sectionEdits');

      const again = await editor.patch(url, { description: 'Edited by a person' });
      expect(again.status, JSON.stringify(again.body)).to.equal(200);
      const afterAgain = await editor.get(`${url}?include=sectionEdits`);
      expect(afterAgain.body.sectionEdits.description).to.deep.equal(description);

      const changed = await editor.patch(url, { description: 'Edited again' });
      expect(changed.status, JSON.stringify(changed.body)).to.equal(200);
      const afterChange = await editor.get(`${url}?include=sectionEdits`);
      const next = afterChange.body.sectionEdits.description;
      expect(next.updatedBy).to.equal(editorImsId);
      expect(Date.parse(next.updatedAt)).to.be.greaterThan(Date.parse(description.updatedAt));
    });
  });

  describe('Brands v2 claims guidance', () => {
    before(() => resetData());

    it('creates, returns, preserves, and clears brand guidance fields', async () => {
      const http = getHttpClient();

      const createRes = await http.admin.post(
        `/v2/orgs/${ORG_1_ID}/brands`,
        {
          name: 'Claims Guidance Brand',
          brandContext: '  Context for claims extraction  ',
          mentionSentimentGuidance: '  Sentiment guidance text  ',
          businessGoals: '  Business goals text  ',
          region: ['US'],
          // SITES-49202: active brands now require a base site (site_id); a
          // URL-less create must be pending (matches the flat-mode idiom below).
          status: 'pending',
        },
      );
      expect(createRes.status).to.equal(201);
      expect(createRes.body.brandContext).to.equal('Context for claims extraction');
      expect(createRes.body.mentionSentimentGuidance).to.equal('Sentiment guidance text');
      expect(createRes.body.businessGoals).to.equal('Business goals text');
      const { id: brandId } = createRes.body;

      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(getRes.status).to.equal(200);
      expect(getRes.body.brandContext).to.equal('Context for claims extraction');
      expect(getRes.body.mentionSentimentGuidance).to.equal('Sentiment guidance text');
      expect(getRes.body.businessGoals).to.equal('Business goals text');

      const listRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands`);
      expect(listRes.status).to.equal(200);
      const listed = listRes.body.brands.find((brand) => brand.id === brandId);
      expect(listed.brandContext).to.equal('Context for claims extraction');
      expect(listed.mentionSentimentGuidance).to.equal('Sentiment guidance text');
      expect(listed.businessGoals).to.equal('Business goals text');

      const preserveRes = await http.admin.patch(
        `/v2/orgs/${ORG_1_ID}/brands/${brandId}`,
        { description: 'Updated without guidance fields' },
      );
      expect(preserveRes.status).to.equal(200);
      expect(preserveRes.body.brandContext).to.equal('Context for claims extraction');
      expect(preserveRes.body.mentionSentimentGuidance).to.equal('Sentiment guidance text');
      expect(preserveRes.body.businessGoals).to.equal('Business goals text');

      const clearRes = await http.admin.patch(
        `/v2/orgs/${ORG_1_ID}/brands/${brandId}`,
        {
          brandContext: null,
          mentionSentimentGuidance: '   ',
          businessGoals: null,
        },
      );
      expect(clearRes.status).to.equal(200);
      expect(clearRes.body.brandContext).to.equal(null);
      expect(clearRes.body.mentionSentimentGuidance).to.equal(null);
      expect(clearRes.body.businessGoals).to.equal(null);
    });

    it('rejects invalid brand guidance payloads', async () => {
      const http = getHttpClient();

      const wrongType = await http.admin.post(
        `/v2/orgs/${ORG_1_ID}/brands`,
        { name: 'Bad Claims Guidance Brand', brandContext: { value: 'wrong' } },
      );
      expect(wrongType.status).to.equal(400);

      const tooLong = await http.admin.post(
        `/v2/orgs/${ORG_1_ID}/brands`,
        {
          name: 'Long Claims Guidance Brand',
          mentionSentimentGuidance: 'x'.repeat(4001),
        },
      );
      expect(tooLong.status).to.equal(400);

      const tooLongGoals = await http.admin.post(
        `/v2/orgs/${ORG_1_ID}/brands`,
        {
          name: 'Long Business Goals Brand',
          businessGoals: 'x'.repeat(4001),
        },
      );
      expect(tooLongGoals.status).to.equal(400);
    });
  });

  describe('Brands v2 promptPreferences (job-owned field)', () => {
    before(() => resetData());

    it('reads promptPreferences and ignores it on PATCH', async () => {
      const http = getHttpClient();

      const createRes = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Prompt Preferences Brand',
        region: ['US'],
        status: 'pending',
      });
      expect(createRes.status).to.equal(201);
      expect(createRes.body.promptPreferences).to.deep.equal({});
      const { id: brandId } = createRes.body;

      const patchRes = await http.admin.patch(
        `/v2/orgs/${ORG_1_ID}/brands/${brandId}`,
        { description: 'Updated', promptPreferences: { topic: { avoid: ['pricing'] } } },
      );
      expect(patchRes.status).to.equal(200);
      expect(patchRes.body.description).to.equal('Updated');
      expect(patchRes.body.promptPreferences).to.deep.equal({});

      const listRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands`);
      expect(listRes.status).to.equal(200);
      const listed = listRes.body.brands.find((brand) => brand.id === brandId);
      expect(listed.promptPreferences).to.deep.equal({});
    });

    it('rejects PUT .../prompt-preferences from a non-admin user with 403', async () => {
      const http = getHttpClient();

      const res = await http.user.put(
        `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/prompt-preferences`,
        { promptPreferences: { topic: {} } },
      );
      expect(res.status).to.equal(403);
    });

    it('rejects a non-object promptPreferences on PUT with 400 and leaves the brand unchanged', async () => {
      const http = getHttpClient();
      const before = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`);
      expect(before.status).to.equal(200);

      const res = await http.admin.put(
        `/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}/prompt-preferences`,
        { promptPreferences: ['not', 'an', 'object'] },
      );
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal('promptPreferences must be an object (send {} to clear)');

      const after = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`);
      expect(after.body.promptPreferences).to.deep.equal(before.body.promptPreferences);
      expect(after.body.updatedAt).to.equal(before.body.updatedAt);
    });
  });

  describe('Brands v2 brand-context-prefill (LLMO-8282)', () => {
    before(() => resetData());

    async function createBlankBrand(http, name) {
      const createRes = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name,
        region: ['US'],
        status: 'pending',
      });
      expect(createRes.status).to.equal(201);
      expect(createRes.body.brandContext).to.equal(null);
      return createRes.body;
    }

    const prefillUrl = (brandId) => `/v2/orgs/${ORG_1_ID}/brands/${brandId}/brand-context-prefill`;

    it('fills a blank brandContext and re-drafts it only while it is a pending draft', async () => {
      const http = getHttpClient();
      const { id: brandId, updatedAt: createdAt } = await createBlankBrand(http, 'Brand Context Prefill Brand');
      const brandUrl = `/v2/orgs/${ORG_1_ID}/brands/${brandId}`;

      const first = await http.admin.post(prefillUrl(brandId), { brandContext: '  Generated draft  ' });
      expect(first.status).to.equal(200);
      expect(first.body).to.deep.equal({ prefilled: true, reason: 'first_draft' });

      const afterFirst = await http.admin.get(brandUrl);
      expect(afterFirst.body.brandContext).to.equal('Generated draft');
      expect(afterFirst.body.updatedBy).to.equal('brand-context-prefill');
      expect(afterFirst.body.brandContextStatus).to.equal('pending');
      expect(afterFirst.body.updatedAt).to.not.equal(createdAt);

      const redraft = await http.admin.post(prefillUrl(brandId), { brandContext: 'Another draft' });
      expect(redraft.status).to.equal(200);
      expect(redraft.body).to.deep.equal({ prefilled: true, reason: 'redrafted' });
      const afterRedraft = await http.admin.get(brandUrl);
      expect(afterRedraft.body.brandContext).to.equal('Another draft');
      expect(afterRedraft.body.brandContextStatus).to.equal('pending');

      const same = await http.admin.post(prefillUrl(brandId), { brandContext: 'Another draft' });
      expect(same.body).to.deep.equal({ prefilled: false, reason: 'same_text' });
      const afterSame = await http.admin.get(brandUrl);
      expect(afterSame.body.updatedAt).to.equal(afterRedraft.body.updatedAt);

      const edited = await http.admin.patch(brandUrl, { brandContext: 'Customer text', brandContextStatus: 'active' });
      expect(edited.status).to.equal(200);
      const afterEdit = await http.admin.post(prefillUrl(brandId), { brandContext: 'Third draft' });
      expect(afterEdit.body).to.deep.equal({ prefilled: false, reason: 'customer_text' });
      const final = await http.admin.get(brandUrl);
      expect(final.body.brandContext).to.equal('Customer text');
      expect(final.body.updatedAt).to.equal(edited.body.updatedAt);
    });

    it('keeps a prefilled draft pending until the customer edits it', async () => {
      const http = getHttpClient();
      const { id: brandId } = await createBlankBrand(http, 'Brand Context Status Brand');
      const brandUrl = `/v2/orgs/${ORG_1_ID}/brands/${brandId}`;
      await http.admin.post(prefillUrl(brandId), { brandContext: 'Generated draft' });

      const echoed = await http.admin.patch(brandUrl, { brandContext: 'Generated draft', brandContextStatus: 'pending' });
      expect(echoed.status).to.equal(200);
      expect(echoed.body.brandContextStatus).to.equal('pending');

      const invalid = await http.admin.patch(brandUrl, { brandContextStatus: 'draft' });
      expect(invalid.status).to.equal(400);

      const edited = await http.admin.patch(brandUrl, { brandContext: 'Customer edit', brandContextStatus: 'active' });
      expect(edited.status).to.equal(200);
      expect(edited.body.brandContextStatus).to.equal('active');
    });

    it('ends the pending state when the customer clears the draft', async () => {
      const http = getHttpClient();
      const { id: brandId } = await createBlankBrand(http, 'Brand Context Status Cleared Brand');
      await http.admin.post(prefillUrl(brandId), { brandContext: 'Generated draft' });

      const cleared = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`, { brandContext: '' });
      expect(cleared.status).to.equal(200);
      expect(cleared.body.brandContextStatus).to.equal('active');
    });

    it('keeps customer text saved without a status (LLMO-9424)', async () => {
      const http = getHttpClient();
      const { id: brandId } = await createBlankBrand(http, 'Brand Context Status Omitted Brand');
      const brandUrl = `/v2/orgs/${ORG_1_ID}/brands/${brandId}`;
      await http.admin.post(prefillUrl(brandId), { brandContext: 'Generated draft' });

      const edited = await http.admin.patch(brandUrl, { brandContext: 'My text' });
      expect(edited.status).to.equal(200);
      expect(edited.body.brandContextStatus).to.equal('active');

      const again = await http.admin.post(prefillUrl(brandId), { brandContext: 'Newer draft' });
      expect(again.body).to.deep.equal({ prefilled: false, reason: 'customer_text' });
      const after = await http.admin.get(brandUrl);
      expect(after.body.brandContext).to.equal('My text');
    });

    it('does not pre-fill again after the customer clears the draft', async () => {
      const http = getHttpClient();
      const { id: brandId } = await createBlankBrand(http, 'Brand Context Prefill Cleared Brand');

      const first = await http.admin.post(prefillUrl(brandId), { brandContext: 'Generated draft' });
      expect(first.body).to.deep.equal({ prefilled: true, reason: 'first_draft' });

      const cleared = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`, { brandContext: '' });
      expect(cleared.status).to.equal(200);
      expect(cleared.body.brandContext).to.equal(null);

      const again = await http.admin.post(prefillUrl(brandId), { brandContext: 'Generated draft' });
      expect(again.status).to.equal(200);
      expect(again.body).to.deep.equal({ prefilled: false, reason: 'cleared' });

      const after = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(after.body.brandContext).to.equal(null);
    });

    it('returns 404 for a deleted brand', async () => {
      const http = getHttpClient();
      const { id: brandId } = await createBlankBrand(http, 'Brand Context Prefill Deleted Brand');
      const deleted = await http.admin.delete(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(deleted.status).to.be.oneOf([200, 204]);

      const response = await http.admin.post(prefillUrl(brandId), { brandContext: 'Generated draft' });
      expect(response.status).to.equal(404);
    });

    it('lets an S2S consumer with brand:write prefill with a session scoped to the brand org', async () => {
      const http = getHttpClient();
      const { id: brandId } = await createBlankBrand(http, 'Brand Context Prefill S2S Brand');

      // CONSUMER_2 holds brand:write; this token's tenants claim names ORG_1, as a
      // /auth/s2s/login session minted for ORG_1's imsOrgId (or one of its site baseURLs) does.
      const response = await http.s2sSentimentRead.post(prefillUrl(brandId), { brandContext: 'S2S draft' });
      expect(response.status).to.equal(200);
      expect(response.body).to.deep.equal({ prefilled: true, reason: 'first_draft' });

      const after = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(after.body.brandContext).to.equal('S2S draft');
    });

    it('rejects an S2S consumer with brand:write whose session is not scoped to the brand org', async () => {
      const http = getHttpClient();
      const { id: brandId } = await createBlankBrand(http, 'Brand Context Prefill Unscoped Brand');

      // Same consumer, but the token carries no ORG_1 tenant: the capability gate passes
      // and the organization access check rejects it.
      const response = await http.s2sConsumerReadAll.post(prefillUrl(brandId), { brandContext: 'S2S draft' });
      expect(response.status).to.equal(403);

      const after = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(after.body.brandContext).to.equal(null);
    });

    it('rejects a non-admin caller with 403 and a blank value with 400', async () => {
      const http = getHttpClient();
      const url = prefillUrl(BRAND_1_ID);

      const forbiddenRes = await http.user.post(url, { brandContext: 'Generated draft' });
      expect(forbiddenRes.status).to.equal(403);

      const blankRes = await http.admin.post(url, { brandContext: '   ' });
      expect(blankRes.status).to.equal(400);
      expect(blankRes.body.message).to.equal('brandContext must be a non-empty string');
    });
  });

  describe('Brands v2 aliases (regions) + competitors (aliases) round-trip', () => {
    before(() => resetData());

    it('persists brand-alias regions and competitor aliases through create, GET, and PATCH', async () => {
      const http = getHttpClient();

      // Flat-mode brand (no semrushMarket → no sub-workspace), so PATCH exercises
      // the data layer without triggering the upstream Semrush re-sync.
      const createRes = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Aliases Roundtrip Brand',
        // SITES-49202: URL-less create must be pending (active now needs site_id).
        status: 'pending',
        region: ['us', 'de'],
        brandAliases: [
          { name: 'Acme', regions: [] },
          { name: 'Acme DE', regions: ['de'] },
        ],
        competitors: [
          {
            name: 'Rival', url: 'https://rival.com', aliases: ['Rival Inc', 'RVL'], regions: ['us'],
          },
        ],
      });
      expect(createRes.status).to.equal(201);
      const { id: brandId } = createRes.body;
      expect(createRes.body.brandAliases).to.have.deep.members([
        { name: 'Acme', regions: [] },
        { name: 'Acme DE', regions: ['de'] },
      ]);
      // Customer-supplied competitors carry governed provenance (LLMO-7617).
      expect(createRes.body.competitors).to.deep.equal([
        {
          name: 'Rival',
          url: 'https://rival.com',
          aliases: ['Rival Inc', 'RVL'],
          regions: ['us'],
          source: 'customer',
          status: 'active',
        },
      ]);

      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(getRes.status).to.equal(200);
      expect(getRes.body.competitors[0].aliases).to.deep.equal(['Rival Inc', 'RVL']);
      const acmeDe = getRes.body.brandAliases.find((a) => a.name === 'Acme DE');
      expect(acmeDe.regions).to.deep.equal(['de']);

      // PATCH (full-replace) the competitor aliases and an alias's regions.
      const patchRes = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`, {
        brandAliases: [{ name: 'Acme', regions: ['us'] }],
        competitors: [
          {
            name: 'Rival', url: 'https://rival.com', aliases: ['Rival Worldwide'], regions: ['us'],
          },
        ],
      });
      expect(patchRes.status).to.equal(200);
      expect(patchRes.body.brandAliases).to.deep.equal([{ name: 'Acme', regions: ['us'] }]);
      expect(patchRes.body.competitors).to.deep.equal([
        {
          name: 'Rival',
          url: 'https://rival.com',
          aliases: ['Rival Worldwide'],
          regions: ['us'],
          source: 'customer',
          status: 'active',
        },
      ]);
      // Flat-mode brand → no Semrush re-sync → no rejected-alias surface.
      expect(patchRes.body).to.not.have.property('semrushRejectedAliases');
    });
  });

  describe('Brands v2 rename keeps the previous name as an alias', () => {
    before(() => resetData());

    const createBrand = async (http, name, brandAliases = []) => {
      const created = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name, status: 'pending', region: ['us'], brandAliases,
      });
      expect(created.status, JSON.stringify(created.body)).to.equal(201);
      return `/v2/orgs/${ORG_1_ID}/brands/${created.body.id}`;
    };

    it('stores the previous name as an alias by default and when the request sends null aliases', async () => {
      const http = getHttpClient();
      const path = await createBrand(http, 'Rename Default IT', [{ name: 'Existing', regions: ['us'] }]);
      const renamed = await http.admin.patch(path, { name: 'Rename Default IT New' });
      expect(renamed.status, JSON.stringify(renamed.body)).to.equal(200);
      expect(renamed.body.name).to.equal('Rename Default IT New');
      expect(renamed.body.brandAliases).to.have.deep.members([
        { name: 'Existing', regions: ['us'] },
        { name: 'Rename Default IT', regions: [] },
      ]);
      const renamedAgain = await http.admin.patch(path, {
        name: 'Rename Default IT Third', brandAliases: null,
      });
      expect(renamedAgain.status, JSON.stringify(renamedAgain.body)).to.equal(200);
      const read = await http.admin.get(path);
      expect(read.body.brandAliases.map((a) => a.name)).to.have.members([
        'Existing', 'Rename Default IT', 'Rename Default IT New',
      ]);
    });

    it('adds the previous name to the aliases sent with the rename', async () => {
      const http = getHttpClient();
      const path = await createBrand(http, 'Rename Sent IT', [{ name: 'Dropped', regions: [] }]);
      const renamed = await http.admin.patch(path, {
        name: 'Rename Sent IT New',
        brandAliases: [{ name: 'Kept', regions: [] }],
      });
      expect(renamed.status, JSON.stringify(renamed.body)).to.equal(200);
      expect(renamed.body.brandAliases.map((a) => a.name)).to.have.members(['Kept', 'Rename Sent IT']);
    });

    it('does not store the previous name when keepPreviousNameAsAlias is false', async () => {
      const http = getHttpClient();
      const path = await createBrand(http, 'Rename Drop IT');
      const renamed = await http.admin.patch(path, {
        name: 'Rename Drop IT New', keepPreviousNameAsAlias: false,
      });
      expect(renamed.status, JSON.stringify(renamed.body)).to.equal(200);
      const read = await http.admin.get(path);
      expect(read.body.name).to.equal('Rename Drop IT New');
      expect(read.body.brandAliases).to.deep.equal([]);
    });

    it('rejects a keepPreviousNameAsAlias that is not a boolean and leaves the brand unchanged', async () => {
      const http = getHttpClient();
      const path = await createBrand(http, 'Rename Invalid IT');
      const rejected = await http.admin.patch(path, {
        name: 'Rename Invalid IT New', keepPreviousNameAsAlias: 'false',
      });
      expect(rejected.status).to.equal(400);
      const read = await http.admin.get(path);
      expect(read.body.name).to.equal('Rename Invalid IT');
      expect(read.body.brandAliases).to.deep.equal([]);
    });
  });

  describe('Brands v2 review candidates (LLMO-7617)', () => {
    before(() => resetData());

    const names = (entries) => (entries || []).map((e) => e.name).sort();

    it('lists candidates on request, reviews only candidates, and never launders an echo', async function reviewCandidates() {
      if (!fixtures.reviewCandidates) {
        this.skip();
      }
      const http = getHttpClient();
      const brandUrl = (id) => `/v2/orgs/${ORG_1_ID}/brands/${id}`;

      // Flat-mode brand (no semrushMarket), so PATCH never reaches the Semrush re-sync.
      const createRes = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Review Candidates Brand',
        status: 'pending',
        region: ['us'],
        competitors: [{ name: 'Rival', url: 'https://rival.com' }],
      });
      expect(createRes.status).to.equal(201);
      const { id: brandId } = createRes.body;
      await fixtures.reviewCandidates(brandId);

      // Default read = the operational brand: customer + accepted discoveries.
      const opRes = await http.admin.get(brandUrl(brandId));
      expect(opRes.status).to.equal(200);
      expect(names(opRes.body.competitors)).to.deep.equal(['Accepted Rival', 'Rival']);
      expect(opRes.body.relatedBrands || []).to.deep.equal([]);

      // ?include=candidates adds the pending ones; a rejected row is never listed.
      const editRes = await http.admin.get(`${brandUrl(brandId)}?include=candidates`);
      expect(editRes.status).to.equal(200);
      expect(names(editRes.body.competitors))
        .to.deep.equal(['Accepted Rival', 'Found Rival', 'Rival']);
      expect(names(editRes.body.relatedBrands)).to.deep.equal(['Found Sub']);

      const listRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands?include=candidates`);
      expect(listRes.status).to.equal(200);
      const listed = listRes.body.brands.find((b) => b.id === brandId);
      expect(names(listed.competitors)).to.include('Found Rival');
      const opList = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands`);
      expect(names(opList.body.brands.find((b) => b.id === brandId).competitors))
        .to.not.include('Found Rival');

      // The status endpoints review candidates only — a customer row is not one.
      const customerRes = await http.admin.patch(`${brandUrl(brandId)}/competitors/status`, {
        name: 'Rival', status: 'ignored',
      });
      expect(customerRes.status).to.equal(404);

      // Saving the edit-view draft echoes every candidate back. The echoes are dropped,
      // so nothing is promoted to customer/active and the accepted discovery survives.
      const echoed = editRes.body.competitors;
      const patchRes = await http.admin.patch(brandUrl(brandId), {
        competitors: echoed,
        relatedBrands: editRes.body.relatedBrands,
      });
      expect(patchRes.status).to.equal(200);
      expect(patchRes.body.competitors.map((c) => [c.name, c.source, c.status]).sort())
        .to.deep.equal([
          ['Accepted Rival', 'ai_generated', 'active'],
          ['Rival', 'customer', 'active'],
        ]);
      const afterSave = await http.admin.get(`${brandUrl(brandId)}?include=candidates`);
      expect(afterSave.body.competitors.find((c) => c.name === 'Found Rival'))
        .to.include({ source: 'discovered', status: 'pending' });
      expect(afterSave.body.relatedBrands)
        .to.deep.equal(editRes.body.relatedBrands);

      // Approving a candidate makes it part of the operational brand.
      const approveRes = await http.admin.patch(`${brandUrl(brandId)}/competitors/status`, {
        name: 'Found Rival', status: 'active',
      });
      expect(approveRes.status).to.equal(200);
      expect(approveRes.body).to.include({ name: 'Found Rival', source: 'discovered', status: 'active' });
      const approved = await http.admin.get(brandUrl(brandId));
      expect(names(approved.body.competitors))
        .to.deep.equal(['Accepted Rival', 'Found Rival', 'Rival']);
    });

    // Every per-item /status endpoint against every lifecycle state (candidateLifecycle
    // fixture): a pending discovery can be approved and then ignored; a customer row is not a
    // candidate; a soft-deleted or expired discovery is never revived.
    describe('per-item status endpoints', () => {
      let brandId;

      before(async function seedLifecycle() {
        if (!fixtures.candidateLifecycle) {
          this.skip();
        }
        const createRes = await getHttpClient().admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name: 'Candidate Lifecycle Brand',
          status: 'pending',
          region: ['us'],
        });
        expect(createRes.status).to.equal(201);
        brandId = createRes.body.id;
        await fixtures.candidateLifecycle(brandId);
      });

      [
        {
          path: 'socials',
          field: 'socialAccounts',
          bodyKey: 'url',
          keyOf: (entry) => entry.url,
          key: (state) => `https://social.example.com/${state}`,
        },
        {
          path: 'urls',
          field: 'urls',
          bodyKey: 'url',
          keyOf: (entry) => entry.value,
          key: (state) => `https://${state}.example.com`,
        },
        {
          path: 'competitors',
          field: 'competitors',
          bodyKey: 'name',
          keyOf: (entry) => entry.name,
          key: (state) => `${state[0].toUpperCase()}${state.slice(1)} Rival`,
        },
        {
          path: 'associated-brands',
          field: 'relatedBrands',
          bodyKey: 'name',
          keyOf: (entry) => entry.name,
          key: (state) => `${state[0].toUpperCase()}${state.slice(1)} Sub`,
        },
      ].forEach(({
        path, field, bodyKey, keyOf, key,
      }) => {
        it(`${path}/status reviews a candidate and never a customer, deleted or expired row`, async () => {
          const http = getHttpClient();
          const brandUrl = `/v2/orgs/${ORG_1_ID}/brands/${brandId}`;
          const setStatus = (state, status) => http.admin.patch(`${brandUrl}/${path}/status`, {
            [bodyKey]: key(state), status,
          });
          const listed = async (query = '') => {
            const res = await http.admin.get(`${brandUrl}${query}`);
            expect(res.status).to.equal(200);
            return (res.body[field] || []).map(keyOf).sort();
          };
          const own = [key('own')];
          const foundAndOwn = [key('found'), key('own')].sort();

          expect(await listed()).to.deep.equal(own);
          expect(await listed('?include=candidates')).to.deep.equal(foundAndOwn);

          const approveRes = await setStatus('found', 'active');
          expect(approveRes.status).to.equal(200);
          expect(keyOf(approveRes.body)).to.equal(key('found'));
          expect(approveRes.body).to.include({ source: 'discovered', status: 'active' });
          expect(await listed()).to.deep.equal(foundAndOwn);

          // A thumbs-down revokes the earlier approval and hides the row from both views.
          const ignoreRes = await setStatus('found', 'ignored');
          expect(ignoreRes.status).to.equal(200);
          expect(ignoreRes.body).to.include({ source: 'discovered', status: 'ignored' });
          expect(await listed('?include=candidates')).to.deep.equal(own);

          const guarded = await Promise.all([
            setStatus('own', 'ignored'),
            setStatus('gone', 'active'),
            setStatus('stale', 'active'),
          ]);
          expect(guarded.map((res) => res.status)).to.deep.equal([404, 404, 404]);
          // Nothing moved: the customer row is still listed, deleted/expired stay hidden.
          expect(await listed()).to.deep.equal(own);
          expect(await listed('?include=candidates')).to.deep.equal(own);
        });
      });
    });
  });

  describe('Brands v2 brand context (LLMO-7617)', () => {
    before(() => resetData());

    it('serves the governed record with the canonical business goals, 404 without an active one', async function brandContext() {
      if (!fixtures.brandContext) {
        this.skip();
      }
      const http = getHttpClient();
      const contextUrl = (id) => `/v2/orgs/${ORG_1_ID}/brands/${id}/brand-context`;
      const createBrand = async (name, extra = {}) => {
        const res = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
          name, status: 'pending', region: ['us'], ...extra,
        });
        expect(res.status).to.equal(201);
        return res.body.id;
      };

      const brandId = await createBrand('Brand Context Brand', { businessGoals: 'Grow US share' });
      await fixtures.brandContext(brandId);

      const res = await http.admin.get(contextUrl(brandId));
      expect(res.status).to.equal(200);
      expect(res.body).to.include({
        brandId,
        organizationId: ORG_1_ID,
        companyName: 'Context Brand Inc',
        companyWebsite: 'https://context-brand.example.com',
        parentCompany: 'Context Holdings',
        industry: 'Retail',
        isEstimated: true,
        status: 'active',
        // Canonical brands.business_goals wins over the roll-up's generation-time snapshot.
        businessGoals: 'Grow US share',
        businessGoalsSource: 'customer',
      });
      expect(res.body.marketSegment).to.deep.equal(['Furniture']);
      expect(res.body.identity).to.include({ brandTagline: 'Sit better', brandType: null });
      expect(res.body.identity.aliases).to.deep.equal(['Context Co']);
      expect(res.body.identity.targetGeographies).to.deep.equal(['US']);
      expect(res.body.identity.topCompetitors).to.deep.equal([
        { name: 'Rival', origin: null },
        { name: 'Other Rival', origin: 'web_search' },
      ]);
      expect(res.body.fieldProvenance).to.deep.equal({
        key_products: 'Found Through Web Search',
        brand_voice: 'Customer-Configured',
        support_channels: 'AI-discovered',
        brand_tagline: 'Found Through Web Search',
        certifications: 'Found Through Web Search',
        sustainability_posture: 'AI-discovered',
        buyer_personas: 'Found Through Web Search',
      });
      expect(res.body.identity.supportChannels).to.deep.equal(['help center']);
      expect(res.body.identity.certifications).to.deep.equal(['B Corp']);
      expect(res.body.identity.sustainabilityPosture).to.equal('Net zero by 2030');
      expect(res.body.references).to.deep.equal([
        { url: 'https://context-brand.example.com/about', via: 'web_search', title: 'About' },
      ]);
      expect(new Date(res.body.generatedAt).toISOString()).to.equal('2026-10-01T00:00:00.000Z');
      // Focus areas are an Offsite-pipeline output, not part of the Brand Foundation contract.
      expect(res.body).to.not.have.property('focusAreas');
      expect(res.body).to.not.have.property('extended');

      const noRecordId = await createBrand('No Context Brand');
      expect((await http.admin.get(contextUrl(noRecordId))).status).to.equal(404);

      const expiredId = await createBrand('Expired Context Brand');
      await fixtures.brandContext(expiredId, { status: 'expired' });
      expect((await http.admin.get(contextUrl(expiredId))).status).to.equal(404);

      // The same record feeds the brand-profile fields on GET brand and on the list; a brand
      // with no record, or only a non-active one, still lists with empty fields.
      const emptyProfile = {
        keyProducts: { value: [], source: null },
        brandTagline: { value: null, source: null },
        buyerPersonas: { value: [], source: null },
      };
      const expected = {
        keyProducts: { value: ['Sofa'], source: 'discovered' },
        brandVoiceAttributes: { value: ['warm'], source: 'customer' },
        certifications: { value: ['B Corp'], source: 'discovered' },
        supportChannels: { value: ['help center'], source: 'ai_generated' },
        brandTagline: { value: 'Sit better', source: 'discovered' },
        missionStatement: { value: 'Make sitting better', source: null },
        sustainabilityPosture: { value: 'Net zero by 2030', source: 'ai_generated' },
        buyerPersonas: {
          value: [{
            name: 'Home Furnishing Shopper',
            description: 'Buys modular furniture for a growing family',
            primaryProductLines: ['Sactionals'],
            topicPriorities: ['Durability', 'Modularity'],
          }],
          source: 'discovered',
        },
      };
      const brandUrl = (id) => `/v2/orgs/${ORG_1_ID}/brands/${id}`;
      const got = await http.admin.get(brandUrl(brandId));
      expect(got.status).to.equal(200);
      expect(got.body).to.deep.include(expected);

      const listRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands`);
      expect(listRes.status).to.equal(200);
      const byId = (id) => listRes.body.brands.find((b) => b.id === id);
      expect(byId(brandId)).to.deep.include(expected);
      expect(byId(noRecordId)).to.deep.include(emptyProfile);
      expect(byId(expiredId)).to.deep.include(emptyProfile);
      expect((await http.admin.get(brandUrl(expiredId))).body).to.deep.include(emptyProfile);

      // Write responses never carry the profile (it needs view access, which GET checks), and
      // profile fields in a write body change nothing.
      const patched = await http.admin.patch(brandUrl(brandId), {
        description: 'Edited',
        keyProducts: { value: ['Planted'], source: 'customer' },
        brandTagline: 'Planted',
      });
      expect(patched.status).to.equal(200);
      expect(patched.body).to.not.have.any.keys('keyProducts', 'brandTagline', 'supportChannels');
      const upserted = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Brand Context Brand', status: 'pending', region: ['us'],
      });
      expect(upserted.status).to.equal(201);
      expect(upserted.body.id).to.equal(brandId);
      expect(upserted.body).to.not.have.any.keys('keyProducts', 'brandTagline', 'supportChannels');
      expect((await http.admin.get(brandUrl(brandId))).body).to.deep.include(expected);
      const after = await http.admin.get(contextUrl(brandId));
      expect(after.body.identity.keyProducts).to.deep.equal(['Sofa']);
      expect(after.body.identity.brandTagline).to.equal('Sit better');
    });
  });

  describe('Brands v2 PATCH brand-context profile edits', () => {
    const contextUrl = (orgId, id) => `/v2/orgs/${orgId}/brands/${id}/brand-context`;
    const brandUrl = (id) => `/v2/orgs/${ORG_1_ID}/brands/${id}`;
    const createBrand = async (name, extra = {}) => {
      const res = await getHttpClient().admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name, status: 'pending', region: ['us'], ...extra,
      });
      expect(res.status).to.equal(201);
      return res.body.id;
    };
    const storedContext = async (id) => (
      await getHttpClient().admin.get(contextUrl(ORG_1_ID, id))
    ).body;

    before(() => resetData());

    // Needs the data-service image carrying wrpc_set_brand_profile with buyer personas
    // (>= v5.191.0, mysticat-data-service#185).
    beforeEach(function requireFixture() {
      if (!fixtures.brandContext) {
        this.skip();
      }
    });

    it('stores partial edits as customer-owned and leaves the other fields alone', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Profile Edit Brand');
      await fixtures.brandContext(brandId);
      const edited = await http.admin.patch(contextUrl(ORG_1_ID, brandId), {
        brandTagline: '  Designed\u200b for Life ',
        certifications: [],
        supportChannels: { value: ['chat', 'Chat', 'ch\u200bat'], source: 'ai_generated' },
      });
      expect(edited.status, JSON.stringify(edited.body)).to.equal(200);
      expect(edited.body.identity).to.include({ brandTagline: 'Designed for Life' });
      expect(edited.body.identity.certifications).to.deep.equal([]);
      expect(edited.body.identity.supportChannels).to.deep.equal(['chat']);
      expect(edited.body.identity.keyProducts).to.deep.equal(['Sofa']);
      expect(edited.body.fieldProvenance).to.deep.equal({
        key_products: 'Found Through Web Search',
        brand_voice: 'Customer-Configured',
        support_channels: 'Customer-Configured',
        brand_tagline: 'Customer-Configured',
        certifications: 'Customer-Configured',
        sustainability_posture: 'AI-discovered',
        buyer_personas: 'Found Through Web Search',
      });
      const read = await http.admin.get(brandUrl(brandId));
      expect(read.body.brandTagline).to.deep.equal({ value: 'Designed for Life', source: 'customer' });
      expect(read.body.supportChannels).to.deep.equal({ value: ['chat'], source: 'customer' });
      expect(read.body.certifications.value).to.deep.equal([]);
      expect(read.body.keyProducts).to.deep.equal({ value: ['Sofa'], source: 'discovered' });
    });

    it('rejects invalid or unauthorized edits without mutating the stored record', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Profile Reject Brand');
      await fixtures.brandContext(brandId);
      const before = await storedContext(brandId);
      const patchContext = (orgId, body) => http.admin.patch(contextUrl(orgId, brandId), body);
      const tooMany = Array.from({ length: 201 }, (_, i) => `product ${i}`);
      expect((await patchContext(ORG_1_ID, { keyProducts: tooMany })).status).to.equal(400);
      expect((await patchContext(ORG_1_ID, { keyProducts: ['x'.repeat(201)] })).status).to.equal(400);
      expect((await patchContext(ORG_1_ID, { unknownField: 'x' })).status).to.equal(400);
      expect((await patchContext(ORG_1_ID, { brandTagline: 'x', brandVoice: ['a'] })).status).to.equal(400);
      expect((await patchContext(ORG_2_ID, { brandTagline: 'Foreign' })).status).to.equal(404);
      const wrongProduct = await http.user.patch(
        contextUrl(ORG_1_ID, brandId),
        { brandTagline: 'Wrong product' },
        { 'x-product': 'ASO' },
      );
      expect(wrongProduct.status).to.equal(403);
      expect(await storedContext(brandId)).to.deep.equal(before);
    });

    it('creates the record for a brand without one, named after the brand with its site website', async () => {
      const http = getHttpClient();
      const createdId = await createBrand('Profile Create Brand', { baseSiteId: SITE_2_ID });
      expect((await http.admin.get(contextUrl(ORG_1_ID, createdId))).status).to.equal(404);
      const created = await http.admin.patch(contextUrl(ORG_1_ID, createdId), { missionStatement: 'Make sitting better' });
      expect(created.status, JSON.stringify(created.body)).to.equal(200);
      expect(created.body).to.include({
        brandId: createdId,
        organizationId: ORG_1_ID,
        companyName: 'Profile Create Brand',
        companyWebsite: SITE_2_BASE_URL,
        status: 'active',
      });
      expect(created.body.identity.missionStatement).to.equal('Make sitting better');
      expect(created.body.fieldProvenance).to.deep.equal({ mission_statement: 'Customer-Configured' });
    });

    it('rejects a brand with no website and creates nothing', async () => {
      const http = getHttpClient();
      const noSiteId = await createBrand('Profile No Site Brand');
      expect((await http.admin.patch(contextUrl(ORG_1_ID, noSiteId), { brandTagline: 'x' })).status).to.equal(400);
      expect((await http.admin.get(contextUrl(ORG_1_ID, noSiteId))).status).to.equal(404);
    });

    // The fixture stores one persona, 'Home Furnishing Shopper' (Found Through Web Search).
    const personaBrand = async (name) => {
      const brandId = await createBrand(name);
      await fixtures.brandContext(brandId);
      return brandId;
    };
    const patchPersonas = (brandId, buyerPersonas, extra = {}) => getHttpClient().admin.patch(
      contextUrl(ORG_1_ID, brandId),
      { buyerPersonas, ...extra },
    );
    const personaNames = (body) => body.identity.buyerPersonas.map((p) => p.name);

    it('applies a persona edit per persona: remove before upsert, replace in place, keep the rest', async () => {
      const http = getHttpClient();
      const brandId = await personaBrand('Persona Edit Brand');

      const added = await patchPersonas(brandId, {
        upsert: [
          {
            name: 'CFO', description: 'Owns budget', primaryProductLines: ['Payments'], topicPriorities: ['pricing'],
          },
          { name: 'CTO', description: 'Owns platform' },
        ],
      });
      expect(added.status, JSON.stringify(added.body)).to.equal(200);
      expect(personaNames(added.body)).to.deep.equal(['Home Furnishing Shopper', 'CFO', 'CTO']);
      expect(added.body.identity.buyerPersonaNames).to.deep.equal(['Home Furnishing Shopper', 'CFO', 'CTO']);
      expect(added.body.fieldProvenance).to.include({
        buyer_personas: 'Customer-Configured',
        buyer_persona_names: 'Customer-Configured',
      });

      // Matched trimmed and case-insensitively, then replaced where it is stored; the other
      // personas are untouched.
      const replaced = await patchPersonas(brandId, { upsert: [{ name: ' cfo ', description: 'Owns the budget' }] });
      expect(replaced.status, JSON.stringify(replaced.body)).to.equal(200);
      expect(replaced.body.identity.buyerPersonas).to.deep.equal([
        {
          name: 'Home Furnishing Shopper',
          description: 'Buys modular furniture for a growing family',
          primaryProductLines: ['Sactionals'],
          topicPriorities: ['Durability', 'Modularity'],
        },
        {
          name: 'cfo', description: 'Owns the budget', primaryProductLines: [], topicPriorities: [],
        },
        {
          name: 'CTO', description: 'Owns platform', primaryProductLines: [], topicPriorities: [],
        },
      ]);

      // Remove runs first, so the same name is removed and then appended again, at the end.
      const readded = await patchPersonas(brandId, {
        remove: ['CFO'],
        upsert: [{ name: 'CFO', description: 'Re-added' }],
      });
      expect(readded.status, JSON.stringify(readded.body)).to.equal(200);
      expect(personaNames(readded.body)).to.deep.equal(['Home Furnishing Shopper', 'CTO', 'CFO']);
      expect(readded.body.identity.buyerPersonas[2].description).to.equal('Re-added');

      const read = await http.admin.get(brandUrl(brandId));
      expect(read.body.buyerPersonas.source).to.equal('customer');
      expect(read.body.buyerPersonas.value.map((p) => p.name))
        .to.deep.equal(['Home Furnishing Shopper', 'CTO', 'CFO']);
    });

    it('rejects an edit that would store more than 20 personas and changes nothing', async () => {
      const brandId = await personaBrand('Persona Cap Brand');
      const filled = await patchPersonas(brandId, {
        upsert: Array.from({ length: 19 }, (_, i) => ({ name: `Persona ${i}` })),
      });
      expect(filled.status, JSON.stringify(filled.body)).to.equal(200);
      expect(filled.body.identity.buyerPersonas).to.have.length(20);
      const before = await storedContext(brandId);

      // The same edit also changes the tagline: it is rejected as a whole.
      const rejected = await patchPersonas(
        brandId,
        { upsert: [{ name: 'One too many' }] },
        { brandTagline: 'Must not persist' },
      );
      expect(rejected.status).to.equal(400);
      expect(await storedContext(brandId)).to.deep.equal(before);

      // Remove runs before upsert, so replacing one persona at the cap is allowed.
      const swapped = await patchPersonas(brandId, {
        remove: ['Persona 0'],
        upsert: [{ name: 'One more' }],
      });
      expect(swapped.status, JSON.stringify(swapped.body)).to.equal(200);
      expect(personaNames(swapped.body)).to.have.length(20);
      expect(personaNames(swapped.body)).to.include('One more');
      expect(personaNames(swapped.body)).to.not.include('Persona 0');
    });

    it('keeps the personas customer-owned after the last one is removed', async () => {
      const http = getHttpClient();
      const brandId = await personaBrand('Persona Empty Brand');

      const emptied = await patchPersonas(brandId, { remove: ['home furnishing shopper'] });

      expect(emptied.status, JSON.stringify(emptied.body)).to.equal(200);
      expect(emptied.body.identity.buyerPersonas).to.deep.equal([]);
      expect(emptied.body.identity.buyerPersonaNames).to.deep.equal([]);
      expect(emptied.body.fieldProvenance).to.include({
        buyer_personas: 'Customer-Configured',
        buyer_persona_names: 'Customer-Configured',
      });
      const read = await http.admin.get(brandUrl(brandId));
      expect(read.body.buyerPersonas).to.deep.equal({ value: [], source: null });
    });
  });

  describe('Brands v2 brand-context details (LLMO-9462)', () => {
    const detailsUrl = (orgId, id, query = '') => (
      `/v2/orgs/${orgId}/brands/${id}/brand-context/details${query}`
    );
    const createBrand = async (name) => {
      const res = await getHttpClient().admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name, status: 'pending', region: ['us'],
      });
      expect(res.status).to.equal(201);
      return res.body.id;
    };
    const aliasNamed = (aliases, alias) => aliases.find((item) => item.alias === alias);

    before(() => resetData());

    beforeEach(function requireFixture() {
      if (!fixtures.brandContextDetails) {
        this.skip();
      }
    });

    it('reads every section by default and a subset on request', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Details Read Brand');
      await fixtures.brandContextDetails(brandId);

      const all = await http.admin.get(detailsUrl(ORG_1_ID, brandId));
      expect(all.status, JSON.stringify(all.body)).to.equal(200);
      expect(all.body.brandId).to.equal(brandId);
      expect(Object.keys(all.body.sections)).to.have.members(BRAND_CONTEXT_SECTIONS);
      const reviewed = ({ alias, source, status }) => ({ alias, source, status });
      expect(all.body.sections.aliases.map(reviewed)).to.have.deep.members([
        { alias: 'Details Co', source: 'ai_generated', status: 'pending' },
        { alias: 'DB', source: 'ai_generated', status: 'pending' },
      ]);
      expect(all.body.sections.profile.fields.companyName)
        .to.deep.equal({ value: 'Details Brand Inc', source: 'discovered', status: 'pending' });
      expect(all.body.sections.buyerPersonas.map(({ name }) => name)).to.deep.equal(['Home Shopper']);

      const subset = await http.admin.get(detailsUrl(ORG_1_ID, brandId, '?sections=aliases,profile'));
      expect(subset.status).to.equal(200);
      expect(Object.keys(subset.body.sections)).to.have.members(['aliases', 'profile']);

      expect((await http.admin.get(detailsUrl(ORG_1_ID, brandId, '?sections=aliases,nope'))).status).to.equal(400);
      expect((await http.admin.get(detailsUrl(ORG_2_ID, brandId))).status).to.equal(404);
    });

    it('returns 404 for a soft-deleted brand', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Details Deleted Brand');
      await fixtures.brandContextDetails(brandId);
      const deleted = await http.admin.delete(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(deleted.status, JSON.stringify(deleted.body)).to.be.oneOf([200, 204]);

      expect((await http.admin.get(detailsUrl(ORG_1_ID, brandId))).status).to.equal(404);
      expect((await http.admin.patch(detailsUrl(ORG_1_ID, brandId), {
        fields: [{ section: 'profile', field: 'brandTagline', value: 'Gone' }],
      })).status).to.equal(404);
    });

    it('approves, adds and edits in one all-or-nothing PATCH and reads the result back', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Details Edit Brand');
      await fixtures.brandContextDetails(brandId);
      const before = await http.admin.get(detailsUrl(ORG_1_ID, brandId, '?sections=aliases'));
      const detailsCo = aliasNamed(before.body.sections.aliases, 'Details Co');

      const edited = await http.admin.patch(detailsUrl(ORG_1_ID, brandId), {
        items: [{ section: 'aliases', id: detailsCo.id, status: 'active' }],
        add: [{ section: 'aliases', values: { alias: 'Customer Alias' } }],
        fields: [{ section: 'profile', field: 'brandTagline', value: 'Designed for Life' }],
      });

      expect(edited.status, JSON.stringify(edited.body)).to.equal(200);
      expect(edited.body.changes.fields).to.deep.equal([{ section: 'profile', field: 'brandTagline' }]);
      expect(edited.body.changes.items).to.have.lengthOf(2);
      expect(edited.body.changes.items).to.deep.include({ section: 'aliases', id: detailsCo.id, currentId: detailsCo.id });
      const added = edited.body.changes.items.find((item) => !item.id);
      expect(added).to.include({ section: 'aliases' });
      expect(Object.keys(edited.body.sections)).to.have.members(['aliases', 'profile']);

      const after = await http.admin.get(detailsUrl(ORG_1_ID, brandId, '?sections=aliases,profile'));
      expect(after.body.sections).to.deep.equal(edited.body.sections);
      const { aliases, profile } = after.body.sections;
      expect(aliasNamed(aliases, 'Details Co')).to.include({ status: 'active' });
      expect(aliasNamed(aliases, 'Customer Alias')).to.include({ id: added.currentId, source: 'customer', status: 'active' });
      expect(aliasNamed(aliases, 'DB')).to.include({ status: 'pending' });
      expect(profile.fields.brandTagline).to.deep.equal({ value: 'Designed for Life', source: 'customer', status: 'active' });
    });

    it('rejects an unknown item, an oversized value or a foreign org without changing anything', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Details Reject Brand');
      await fixtures.brandContextDetails(brandId);
      const stored = async () => (
        await http.admin.get(detailsUrl(ORG_1_ID, brandId, '?sections=aliases,profile'))
      ).body;
      const before = await stored();
      const approve = { section: 'aliases', id: aliasNamed(before.sections.aliases, 'DB').id, status: 'active' };

      const unknown = await http.admin.patch(detailsUrl(ORG_1_ID, brandId), {
        items: [approve, { section: 'aliases', id: '00000000-0000-4000-8000-000000000000', status: 'active' }],
      });
      expect(unknown.status, JSON.stringify(unknown.body)).to.equal(400);
      expect(unknown.body.code).to.equal('brand_context_edit_rejected');

      const oversized = await http.admin.patch(detailsUrl(ORG_1_ID, brandId), {
        items: [approve],
        fields: [{ section: 'profile', field: 'brandTagline', value: 'x'.repeat(200_001) }],
      });
      expect(oversized.status).to.equal(400);

      const foreign = await http.admin.patch(detailsUrl(ORG_2_ID, brandId), { items: [approve] });
      expect(foreign.status).to.equal(404);
      expect(await stored()).to.deep.equal(before);
    });

    it('rejects an item of another brand in the same org and rolls the valid change back', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Details Own Brand');
      const otherId = await createBrand('Details Other Brand');
      await fixtures.brandContextDetails(brandId);
      await fixtures.brandContextDetails(otherId);
      const stored = async (id) => (
        await http.admin.get(detailsUrl(ORG_1_ID, id, '?sections=aliases'))
      ).body;
      const own = await stored(brandId);
      const other = await stored(otherId);
      const ownApprove = { section: 'aliases', id: aliasNamed(own.sections.aliases, 'DB').id, status: 'active' };
      const foreignApprove = { section: 'aliases', id: aliasNamed(other.sections.aliases, 'DB').id, status: 'active' };

      const res = await http.admin.patch(
        detailsUrl(ORG_1_ID, brandId),
        { items: [ownApprove, foreignApprove] },
      );

      expect(res.status, JSON.stringify(res.body)).to.equal(400);
      expect(res.body.code).to.equal('brand_context_edit_rejected');
      expect(await stored(brandId)).to.deep.equal(own);
      expect(await stored(otherId)).to.deep.equal(other);
    });
  });

  describe('Brands v2 brand-context text (LLMO-9750)', () => {
    const textUrl = (id, orgId = ORG_1_ID) => `/v2/orgs/${orgId}/brands/${id}/brand-context/text`;
    const dismissUrl = (id, orgId = ORG_1_ID) => (
      `/v2/orgs/${orgId}/brands/${id}/brand-context/suggestion/dismiss`
    );
    const brandUrl = (id) => `/v2/orgs/${ORG_1_ID}/brands/${id}`;
    const emptyText = {
      approved: {
        text: null, approvedAt: null, approvedBy: null, source: null,
      },
      suggestion: null,
      showSuggestion: false,
      reviewedFingerprint: null,
      reviewedAt: null,
    };
    const createBrand = async (name) => {
      const res = await getHttpClient().admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name, status: 'pending', region: ['us'],
      });
      expect(res.status).to.equal(201);
      return res.body.id;
    };
    const readText = async (id) => {
      const res = await getHttpClient().admin.get(textUrl(id));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      return res.body;
    };
    const requireSuggestionFixture = (context) => {
      if (!fixtures.brandContextSuggestion) {
        context.skip();
      }
    };

    before(() => resetData());

    it('serves an empty text for a brand without a template row and 404s for unknown or deleted brands', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Text Empty Brand');

      const res = await http.admin.get(textUrl(brandId));
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.deep.equal(emptyText);

      expect((await http.admin.get(textUrl('00000000-0000-4000-8000-000000000000'))).status).to.equal(404);
      const deleted = await http.admin.delete(brandUrl(brandId));
      expect(deleted.status, JSON.stringify(deleted.body)).to.be.oneOf([200, 204]);
      expect((await http.admin.get(textUrl(brandId))).status).to.equal(404);
    });

    it('saves a first approval, reads it back and mirrors it to the brand', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Text First Save Brand');

      const saved = await http.admin.put(textUrl(brandId), {
        text: '  Customer approved context  ', expectedApprovedAt: null,
      });
      expect(saved.status, JSON.stringify(saved.body)).to.equal(200);
      expect(saved.body.approved.text).to.equal('Customer approved context');
      expect(saved.body.approved.approvedAt).to.be.a('string');
      expect(saved.body.approved.approvedBy).to.be.a('string').and.not.to.equal('');
      expect(saved.body.approved.source).to.equal('customer');
      expect(saved.body.suggestion).to.equal(null);
      expect(saved.body.showSuggestion).to.equal(false);

      expect(await readText(brandId)).to.deep.equal(saved.body);

      const brand = await http.admin.get(brandUrl(brandId));
      expect(brand.status).to.equal(200);
      expect(brand.body.brandContext).to.equal('Customer approved context');
      expect(brand.body.brandContextStatus).to.equal('active');
    });

    it('stores the declared ai_generated source, requires a fingerprint for it and resets it on an edit', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Text Source Brand');

      const unsigned = await http.admin.put(textUrl(brandId), {
        text: 'Accepted AI text', expectedApprovedAt: null, source: 'ai_generated',
      });
      expect(unsigned.status, JSON.stringify(unsigned.body)).to.equal(400);
      expect(await readText(brandId)).to.deep.equal(emptyText);

      const accepted = await http.admin.put(textUrl(brandId), {
        text: 'Accepted AI text', expectedApprovedAt: null, fingerprint: 'fp-any-run', source: 'ai_generated',
      });
      expect(accepted.status, JSON.stringify(accepted.body)).to.equal(200);
      expect(accepted.body.approved.source).to.equal('ai_generated');
      expect(await readText(brandId)).to.deep.equal(accepted.body);

      const edited = await http.admin.put(textUrl(brandId), {
        text: 'Accepted AI text, edited', expectedApprovedAt: accepted.body.approved.approvedAt,
      });
      expect(edited.status, JSON.stringify(edited.body)).to.equal(200);
      expect(edited.body.approved.source).to.equal('customer');
    });

    it('rejects a stale write by a few milliseconds and accepts sub-millisecond differences', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Text Stale Brand');
      const first = await http.admin.put(textUrl(brandId), {
        text: 'Original text', expectedApprovedAt: null,
      });
      expect(first.status, JSON.stringify(first.body)).to.equal(200);
      const stored = first.body.approved.approvedAt;
      const storedMs = Date.parse(stored);

      for (const offset of [-5, 5]) {
        // eslint-disable-next-line no-await-in-loop
        const stale = await http.admin.put(textUrl(brandId), {
          text: 'Lost edit', expectedApprovedAt: new Date(storedMs + offset).toISOString(),
        });
        expect(stale.status, JSON.stringify(stale.body)).to.equal(409);
        expect(stale.body.code).to.equal('brand_context_stale_write');
      }
      expect(await readText(brandId)).to.deep.equal(first.body);

      // Same millisecond, different microseconds: the lock compares at millisecond precision.
      const sameMillisecond = new Date(storedMs).toISOString().replace('Z', '789Z');
      const accepted = await http.admin.put(textUrl(brandId), {
        text: 'Second text', expectedApprovedAt: sameMillisecond,
      });
      expect(accepted.status, JSON.stringify(accepted.body)).to.equal(200);
      expect(accepted.body.approved.text).to.equal('Second text');
      expect(Date.parse(accepted.body.approved.approvedAt)).to.be.greaterThan(storedMs);
    });

    it('moves approvedAt only when the text changes and clears the text on a blank save', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Text Clear Brand');
      const first = await http.admin.put(textUrl(brandId), { text: 'Keep me', expectedApprovedAt: null });
      expect(first.status).to.equal(200);
      const { approvedAt } = first.body.approved;

      const same = await http.admin.put(textUrl(brandId), { text: 'Keep me', expectedApprovedAt: approvedAt });
      expect(same.status).to.equal(200);
      expect(same.body.approved.approvedAt).to.equal(approvedAt);

      const cleared = await http.admin.put(textUrl(brandId), { text: '   ', expectedApprovedAt: approvedAt });
      expect(cleared.status, JSON.stringify(cleared.body)).to.equal(200);
      expect(cleared.body.approved.text).to.equal(null);
      expect(Date.parse(cleared.body.approved.approvedAt))
        .to.be.greaterThan(Date.parse(approvedAt));
    });

    it('copies an active brandContext written through /brands to the approved text', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Text Trigger Brand');
      const edited = await http.admin.patch(brandUrl(brandId), {
        brandContext: 'Written through brands', brandContextStatus: 'active',
      });
      expect(edited.status, JSON.stringify(edited.body)).to.equal(200);

      const text = await readText(brandId);
      expect(text.approved.text).to.equal('Written through brands');
      expect(text.approved.approvedAt).to.be.a('string');
    });

    it('offers a seeded suggestion and records it as reviewed when it is saved with its fingerprint', async function suggestion() {
      requireSuggestionFixture(this);
      const http = getHttpClient();
      const brandId = await createBrand('Text Suggestion Brand');
      await fixtures.brandContextSuggestion(brandId);

      const offered = await readText(brandId);
      expect(offered.showSuggestion).to.equal(true);
      expect(offered.suggestion).to.include({
        text: 'Suggested brand context from the generator.', fingerprint: 'fp-suggestion-1',
      });
      expect(Date.parse(offered.suggestion.generatedAt)).to.equal(Date.parse('2026-11-01T10:00:00.000Z'));
      expect(offered.approved.text).to.equal(null);
      expect(offered.reviewedFingerprint).to.equal(null);

      const accepted = await http.admin.put(textUrl(brandId), {
        text: offered.suggestion.text,
        expectedApprovedAt: null,
        fingerprint: offered.suggestion.fingerprint,
      });
      expect(accepted.status, JSON.stringify(accepted.body)).to.equal(200);
      expect(accepted.body.approved.text).to.equal(offered.suggestion.text);
      expect(accepted.body.reviewedFingerprint).to.equal('fp-suggestion-1');
      expect(accepted.body.reviewedAt).to.be.a('string');
      expect(accepted.body.showSuggestion).to.equal(false);
      expect(await readText(brandId)).to.deep.equal(accepted.body);
    });

    it('saves the text but ignores a fingerprint that is not the current suggestion', async function staleFingerprint() {
      requireSuggestionFixture(this);
      const http = getHttpClient();
      const brandId = await createBrand('Text Old Fingerprint Brand');
      await fixtures.brandContextSuggestion(brandId);

      const saved = await http.admin.put(textUrl(brandId), {
        text: 'My own text', expectedApprovedAt: null, fingerprint: 'fp-older-run',
      });
      expect(saved.status, JSON.stringify(saved.body)).to.equal(200);
      expect(saved.body.approved.text).to.equal('My own text');
      expect(saved.body.reviewedFingerprint).to.equal(null);
      expect(saved.body.showSuggestion).to.equal(true);
    });

    it('dismisses the current suggestion once, idempotently, and ignores a non-current fingerprint', async function dismiss() {
      requireSuggestionFixture(this);
      const http = getHttpClient();
      const brandId = await createBrand('Text Dismiss Brand');
      await fixtures.brandContextSuggestion(brandId);

      const stale = await http.admin.post(dismissUrl(brandId), { fingerprint: 'fp-older-run' });
      expect(stale.status, JSON.stringify(stale.body)).to.equal(200);
      expect(stale.body.showSuggestion).to.equal(true);
      expect(stale.body.reviewedFingerprint).to.equal(null);

      const dismissed = await http.admin.post(dismissUrl(brandId), { fingerprint: 'fp-suggestion-1' });
      expect(dismissed.status, JSON.stringify(dismissed.body)).to.equal(200);
      expect(dismissed.body.showSuggestion).to.equal(false);
      expect(dismissed.body.reviewedFingerprint).to.equal('fp-suggestion-1');
      expect(dismissed.body.reviewedAt).to.be.a('string');
      expect(dismissed.body.approved.text).to.equal(null);

      const again = await http.admin.post(dismissUrl(brandId), { fingerprint: 'fp-suggestion-1' });
      expect(again.status).to.equal(200);
      expect(again.body).to.deep.equal(dismissed.body);
      expect(await readText(brandId)).to.deep.equal(dismissed.body);
    });

    it('answers a dismissal for a brand without a template row with the empty text', async () => {
      const brandId = await createBrand('Text Dismiss Empty Brand');

      const res = await getHttpClient().admin.post(dismissUrl(brandId), { fingerprint: 'fp-any' });
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect(res.body).to.deep.equal(emptyText);
    });

    it('rejects a write by a caller without access to the org or the capability and persists nothing', async function authorization() {
      requireSuggestionFixture(this);
      const http = getHttpClient();
      const brandId = await createBrand('Text Authorization Brand');
      await fixtures.brandContextSuggestion(brandId);
      const before = await readText(brandId);
      const body = { text: 'Unauthorized text', expectedApprovedAt: null, fingerprint: 'fp-suggestion-1' };
      const dismissBody = { fingerprint: 'fp-suggestion-1' };

      // trialUser is an ORG_1 member that passes the LLMO product gate but holds no
      // llmo/can_configure and is not an LLMO administrator. The FACS view-only and the plain
      // sessions of this org have no LLMO trial identity and stop at the product gate.
      const missing = 'Missing required capability: llmo/can_configure';
      const memberPut = await http.trialUser.put(textUrl(brandId), body);
      expect(memberPut.status, JSON.stringify(memberPut.body)).to.equal(403);
      expect(memberPut.body.message).to.equal(missing);
      const memberDismiss = await http.trialUser.post(dismissUrl(brandId), dismissBody);
      expect(memberDismiss.status, JSON.stringify(memberDismiss.body)).to.equal(403);
      expect(memberDismiss.body.message).to.equal(missing);
      for (const persona of ['facsViewer', 'user']) {
        // eslint-disable-next-line no-await-in-loop
        expect((await http[persona].put(textUrl(brandId), body)).status).to.equal(403);
        // eslint-disable-next-line no-await-in-loop
        expect((await http[persona].post(dismissUrl(brandId), dismissBody)).status).to.equal(403);
      }
      // The member can still read.
      expect((await http.trialUser.get(textUrl(brandId))).status).to.equal(200);

      // A caller of another organization, and the brand reached through the wrong organization.
      expect((await http.user.get(textUrl(brandId, ORG_2_ID))).status).to.equal(403);
      expect((await http.user.put(textUrl(brandId, ORG_2_ID), body)).status).to.equal(403);
      const dismissViaOrg2 = await http.user.post(dismissUrl(brandId, ORG_2_ID), dismissBody);
      expect(dismissViaOrg2.status).to.equal(403);
      expect((await http.admin.get(textUrl(brandId, ORG_2_ID))).status).to.equal(404);
      expect((await http.admin.put(textUrl(brandId, ORG_2_ID), body)).status).to.equal(404);
      const dismissViaOrg2Admin = await http.admin.post(dismissUrl(brandId, ORG_2_ID), dismissBody);
      expect(dismissViaOrg2Admin.status).to.equal(404);

      expect(await readText(brandId)).to.deep.equal(before);
      const brand = await http.admin.get(brandUrl(brandId));
      expect(brand.body.brandContext).to.equal(null);
    });

    it('rejects an impossible expectedApprovedAt with 400 and persists nothing', async () => {
      const http = getHttpClient();
      const brandId = await createBrand('Text Bad Input Brand');

      // Matches the ISO pattern, but PostgreSQL refuses to cast February 30th (SQLSTATE 22008).
      const res = await http.admin.put(textUrl(brandId), {
        text: 'Never saved', expectedApprovedAt: '2026-02-30T00:00:00Z',
      });
      expect(res.status, JSON.stringify(res.body)).to.equal(400);

      expect(await readText(brandId)).to.deep.equal(emptyText);
      const brand = await http.admin.get(brandUrl(brandId));
      expect(brand.body.brandContext).to.equal(null);
    });
  });

  describe('Brands v2 consistency=strong reads (LLMO-9800)', () => {
    const brandUrl = (id) => `/v2/orgs/${ORG_1_ID}/brands/${id}`;

    before(() => resetData());

    it('serves a save on the next strong read of the brand, its details and its text, same as the default read', async () => {
      const http = getHttpClient();
      const created = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Strong Read Brand', status: 'pending', region: ['us'],
      });
      expect(created.status, JSON.stringify(created.body)).to.equal(201);
      const brandPath = brandUrl(created.body.id);
      const saved = await http.admin.put(`${brandPath}/brand-context/text`, {
        text: 'Strongly read context', expectedApprovedAt: null,
      });
      expect(saved.status, JSON.stringify(saved.body)).to.equal(200);

      const paths = [brandPath, `${brandPath}/brand-context/details`, `${brandPath}/brand-context/text`];
      const [brand, details, text] = await Promise.all(paths.map(async (path) => {
        const strong = await http.admin.get(`${path}?consistency=strong`);
        expect(strong.status, `${path} ${JSON.stringify(strong.body)}`).to.equal(200);
        const reader = await http.admin.get(path);
        expect(reader.status).to.equal(200);
        expect(strong.body, path).to.deep.equal(reader.body);
        return strong.body;
      }));
      expect(brand.brandContext).to.equal('Strongly read context');
      expect(details.brandId).to.equal(created.body.id);
      expect(text.approved.text).to.equal('Strongly read context');
    });
  });

  describe('Brands v2 Serenity market-mirror linkage', () => {
    before(() => resetData());

    it('excludes the Serenity market-mirror site from the brand urls[] and siteIds', async () => {
      const http = getHttpClient();

      // BRAND_1 is linked to the market-mirror Site (MARKET_SITE_1) via a
      // brand_sites row tagged type='serenity'. The market's domain is NOT a
      // brand URL (the brand is a shell with no domain of its own), so the row
      // is a pure backend linkage and must not surface in the brand response.
      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`);
      expect(getRes.status).to.equal(200);

      expect(getRes.body.siteIds || []).to.not.include(MARKET_SITE_1_ID);
      const urlValues = (getRes.body.urls || []).map((u) => u.value);
      expect(urlValues).to.not.include(MARKET_SITE_1_BASE_URL);

      // The same exclusion must hold on the list endpoint.
      const listRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands`);
      expect(listRes.status).to.equal(200);
      const listed = listRes.body.brands.find((brand) => brand.id === BRAND_1_ID);
      expect(listed).to.be.an('object');
      expect(listed.siteIds || []).to.not.include(MARKET_SITE_1_ID);
      const listedUrlValues = (listed.urls || []).map((u) => u.value);
      expect(listedUrlValues).to.not.include(MARKET_SITE_1_BASE_URL);
    });
  });

  describe('Brands v2 pending-brand primary URL: unset + reuse (LLMO-5870)', () => {
    before(async () => {
      await resetData();
      const enabled = await getHttpClient().admin.put(
        `/organizations/${ORG_1_ID}/feature-flags/llmo/shared_primary_sites`,
        { value: true },
      );
      expect(enabled.status).to.be.oneOf([200, 201]);
    });

    it('clears a pending brand baseSiteId so the freed site can be reused by another brand', async () => {
      const http = getHttpClient();

      // 1. A pending brand with no baseSiteId. Created explicitly pending: in a
      //    serenity-active org every create is a Semrush create (LLMO-6405), so a
      //    bare active create would provision a sub-workspace and land active rather
      //    than falling back to the legacy no-anchor -> pending demotion.
      const createA = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Pending URL Holder', region: ['US'], status: 'pending',
      });
      expect(createA.status).to.equal(201);
      expect(createA.body.status).to.equal('pending');
      const brandAId = createA.body.id;
      expect(createA.body.baseSiteId == null).to.equal(true);

      // 2. Setting the primary site on a pending brand (NULL -> value) is allowed
      //    and leaves the brand pending.
      const setA = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandAId}`, {
        baseSiteId: SITE_2_ID,
      });
      expect(setA.status).to.equal(200);
      expect(setA.body.baseSiteId).to.equal(SITE_2_ID);
      expect(setA.body.baseUrl).to.equal(SITE_2_BASE_URL);
      expect(setA.body.status).to.equal('pending');

      // 3. A second pending brand cannot claim the same site while A holds it.
      const createB = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Wants Same URL', region: ['US'], status: 'pending',
      });
      expect(createB.status).to.equal(201);
      const brandBId = createB.body.id;
      const conflict = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandBId}`, {
        baseSiteId: SITE_2_ID,
      });
      expect(conflict.status).to.equal(503);
      expect(conflict.body.code).to.equal('shared_site_qualification_unavailable');

      // 4. Clearing brand A's primary URL (pending -> baseSiteId: null) frees the site.
      const clearA = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandAId}`, {
        baseSiteId: null,
      });
      expect(clearA.status).to.equal(200);
      expect(clearA.body.baseSiteId == null).to.equal(true);
      expect(clearA.body.baseUrl == null).to.equal(true);
      expect(clearA.body.status).to.equal('pending');

      // 5. Brand B can now reuse the freed site.
      const reuse = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandBId}`, {
        baseSiteId: SITE_2_ID,
      });
      expect(reuse.status).to.equal(200);
      expect(reuse.body.baseSiteId).to.equal(SITE_2_ID);
    });
  });

  describe('Brands v2 rejects a cross-org baseSiteId (serenity-docs#346)', () => {
    before(() => resetData());

    it('rejects a fresh create anchored to another org\'s site', async () => {
      const http = getHttpClient();

      // SITE_3_ID belongs to ORG_2 (seed-data/sites.js) — anchoring an ORG_1
      // brand to it is exactly the org-ID mismatch signature the investigation
      // traced (a brand silently pointing at a different org's site).
      //
      // status: 'pending' defers ALL Semrush provisioning (see createBrandForOrg),
      // so this stays a plain flat-mode create regardless of ORG_1's serenity
      // rollout flag — the guard fires on the baseSiteId anchor check itself,
      // independent of that unrelated machinery.
      const res = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Cross-Org Anchor Attempt', region: ['US'], status: 'pending', baseSiteId: SITE_3_ID,
      });

      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal('brand_site_org_mismatch');
    });

    it('rejects setting an existing pending brand\'s baseSiteId to another org\'s site', async () => {
      const http = getHttpClient();

      const create = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Pending Brand For Cross-Org Attempt', region: ['US'], status: 'pending',
      });
      expect(create.status).to.equal(201);
      const { id: brandId } = create.body;

      const res = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`, {
        baseSiteId: SITE_3_ID,
      });

      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal('brand_site_org_mismatch');

      // The brand must be untouched — no partial write.
      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(getRes.body.baseSiteId == null).to.equal(true);
    });
  });

  describe('Brands v2 delete frees the name for reuse (LLMO-6978)', () => {
    before(() => resetData());

    it('renames a deleted brand to {name}_deleted so the name can be recreated, indexing repeats', async () => {
      const http = getHttpClient();
      const NAME = 'Reusable Name Brand';

      // 1. Create a brand, then soft-delete it. Deleting must free the name by
      //    renaming the row to `${NAME}_deleted` (uq_brand_name_per_org spans
      //    deleted rows, so keeping the original name would block recreation).
      const createA = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: NAME, region: ['US'], status: 'pending',
      });
      expect(createA.status).to.equal(201);
      const brandAId = createA.body.id;

      const deleteA = await http.admin.delete(`/v2/orgs/${ORG_1_ID}/brands/${brandAId}`);
      expect(deleteA.status).to.equal(204);

      // 2. Recreating a brand with the ORIGINAL name now succeeds (previously
      //    rejected by uq_brand_name_per_org) and yields a NEW brand id.
      const createB = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: NAME, region: ['US'], status: 'pending',
      });
      expect(createB.status).to.equal(201);
      expect(createB.body.id).to.not.equal(brandAId);
      const brandBId = createB.body.id;

      // 3. Deleting the second same-named brand collides with the first deleted
      //    `${NAME}_deleted`, so it must take the `_deleted2` index (exercises the
      //    23505 retry path against the real per-org unique constraint).
      const deleteB = await http.admin.delete(`/v2/orgs/${ORG_1_ID}/brands/${brandBId}`);
      expect(deleteB.status).to.equal(204);

      // 4. The name is still free — a third create with the same name succeeds.
      const createC = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: NAME, region: ['US'], status: 'pending',
      });
      expect(createC.status).to.equal(201);
      expect(createC.body.id).to.not.equal(brandAId);
      expect(createC.body.id).to.not.equal(brandBId);

      // 5. The two deleted rows carry the indexed `_deleted` names; the live list
      //    (which excludes deleted brands) shows exactly one brand with the name.
      const deletedList = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands?status=deleted`);
      expect(deletedList.status).to.equal(200);
      const deletedNames = deletedList.body.brands
        .filter((b) => b.name === `${NAME}_deleted` || b.name === `${NAME}_deleted2`)
        .map((b) => b.name)
        .sort();
      expect(deletedNames).to.deep.equal([`${NAME}_deleted`, `${NAME}_deleted2`]);

      const liveList = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands`);
      expect(liveList.status).to.equal(200);
      const liveWithName = liveList.body.brands.filter((b) => b.name === NAME);
      expect(liveWithName).to.have.lengthOf(1);
      expect(liveWithName[0].id).to.equal(createC.body.id);
    });
  });

  // ORG_1 is serenity-active (seed-data/feature-flags.js), so a bare create is an async
  // Semrush create: it answers 202 with the provisioning job and stores the brand pending,
  // and the provisioning worker never runs in IT. The enqueue boundaries are stubbed
  // (the SQS send is the proof that a replay starts no second attempt).
  describe('Brands v2 idempotent create via Idempotency-Key (LLMO-8443)', () => {
    let sandbox;

    before(async () => {
      await resetData();
      clearSerenityFlagCache();
    });

    afterEach(() => sandbox?.restore());

    it('replays the first brand and its in-flight job for the same key, never replays a deleted one, and 409s on a different name', async () => {
      sandbox = sinon.createSandbox();
      const { sendMessage } = stubProvisioningEnqueue(sandbox);
      const http = getHttpClient();
      const path = `/v2/orgs/${ORG_1_ID}/brands`;
      const NAME = 'Idempotent Create IT';
      const headers = { ...SEMRUSH_AUDIENCE_HEADERS, 'Idempotency-Key': 'it-create-attempt-1' };
      const countByName = async (name) => {
        const list = await http.admin.get(path);
        expect(list.status).to.equal(200);
        return list.body.brands.filter((b) => b.name === name).length;
      };

      const first = await http.admin.post(path, { name: NAME }, headers);
      expect(first.status, JSON.stringify(first.body)).to.equal(202);
      expect(first.headers.get('idempotent-replayed')).to.equal(null);
      expect(first.body.jobId).to.be.a('string').and.not.empty;
      expect(first.body.jobType).to.be.a('string').and.not.empty;
      expect(first.body.jobStatus).to.be.a('string').and.not.empty;
      const brandId = first.body.id;
      expect(sendMessage).to.have.been.calledOnce;

      // The attempt is still in flight: the replay hands back the same brand and job,
      // and starts nothing.
      const replay = await http.admin.post(path, { name: NAME }, headers);
      expect(replay.status, JSON.stringify(replay.body)).to.equal(202);
      expect(replay.headers.get('idempotent-replayed')).to.equal('true');
      expect(replay.body.id).to.equal(brandId);
      expect(replay.body.jobId).to.equal(first.body.jobId);
      expect(sendMessage).to.have.been.calledOnce;
      expect(await countByName(NAME)).to.equal(1);

      const reused = await http.admin.post(path, { name: 'Another Name' }, headers);
      expect(reused.status).to.equal(409);
      expect(reused.body.error).to.equal('idempotencyKeyReused');
      expect(await countByName('Another Name')).to.equal(0);

      const deleted = await http.admin.delete(`${path}/${brandId}`);
      expect(deleted.status).to.equal(204);

      // The key's brand is gone: it is never resurrected, and the request runs as a
      // plain create that gets a fresh id and its own attempt.
      const again = await http.admin.post(path, { name: NAME }, headers);
      expect(again.status, JSON.stringify(again.body)).to.equal(202);
      expect(again.headers.get('idempotent-replayed')).to.equal(null);
      expect(again.body.id).to.not.equal(brandId);
      expect(sendMessage).to.have.been.calledTwice;
      expect(await countByName(NAME)).to.equal(1);
    });
  });

  describe('Brands v2 primary-site re-point (serenity-docs#349)', () => {
    // Per-test reset: test 1 moves BRAND_1 off SITE_1, which test 2 relies on
    // still being BRAND_1's active primary.
    beforeEach(() => resetData());

    it('re-points an ACTIVE brand to a different free site (was immutable pre-#349)', async () => {
      const http = getHttpClient();

      // BRAND_1 is seeded ACTIVE, anchored to SITE_1. It carries only the legacy
      // semrush_workspace_id (NOT a sub-workspace pointer), so this is a flat-mode
      // re-point — no Semrush propagation, provable in the pure-PostgreSQL suite.
      const before = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`);
      expect(before.status).to.equal(200);
      expect(before.body.status).to.equal('active');
      expect(before.body.baseSiteId).to.equal(SITE_1_ID);

      // SITE_2 is a free ORG_1 site (no active brand's primary). Re-point onto it.
      const repoint = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`, {
        baseSiteId: SITE_2_ID,
      });
      expect(repoint.status).to.equal(200);
      expect(repoint.body.baseSiteId).to.equal(SITE_2_ID);
      expect(repoint.body.baseUrl).to.equal(SITE_2_BASE_URL);
      expect(repoint.body.status).to.equal('active');
    });

    it('rejects an unqualified occupied target with 503 when sharing is enabled', async () => {
      const http = getHttpClient();
      const enabled = await http.admin.put(
        `/organizations/${ORG_1_ID}/feature-flags/llmo/shared_primary_sites`,
        { value: true },
      );
      expect(enabled.status).to.be.oneOf([200, 201]);

      // The rollout flag alone cannot authorize sharing without published qualification.
      const create = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'Wants An Active Brand Site', region: ['US'], status: 'pending',
      });
      expect(create.status).to.equal(201);
      const { id: brandId } = create.body;

      const res = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`, {
        baseSiteId: SITE_1_ID,
      });
      expect(res.status).to.equal(503);
      expect(res.body.code).to.equal('shared_site_qualification_unavailable');

      // No partial write — the brand keeps its (absent) anchor.
      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${brandId}`);
      expect(getRes.body.baseSiteId == null).to.equal(true);
    });

    it('rejects occupied-site draft creation with shared_sites_not_enabled while the gate is off', async () => {
      const http = getHttpClient();
      const name = 'Unprovisioned Shared Draft';
      const res = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name, status: 'pending', baseSiteId: SITE_1_ID,
      });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal('shared_sites_not_enabled');
      const listed = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands`);
      expect(listed.body.brands.some((brand) => brand.name === name)).to.equal(false);
      const sibling = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${BRAND_1_ID}`);
      expect(sibling.body.baseSiteId).to.equal(SITE_1_ID);
    });
  });

  // LLMO-7284 (AC13): a real end-to-end DB-backed check that promoting a pending brand
  // to active is refused when its name normalizes to an already-active brand's name in
  // the same org — over real HTTP against real PostgreSQL, not the mocked-postgrest
  // unit tests in test/support/brands-storage.test.js. Deliberately scoped to the three
  // promotion endpoints that do NOT provision a Semrush sub-workspace (update, status
  // transition, activate) — the create endpoint's own active-status duplicate check
  // ALSO exists (see brands-storage.test.js), but exercising it here in ORG_1 (a
  // serenity-active org, per createBrandForOrg's Semrush-mode gate) would additionally
  // provision a real Semrush workspace via the vendor mock, which is a materially
  // different, unverified path this change does not attempt to cover.
  //
  // The block turns ORG_1's serenity flag off first: a pending brand of a
  // serenity-active org is promoted only through /serenity/activate, so the status
  // transition and activate endpoints refuse it with 409 serenityActivationRequired
  // before the duplicate-name guard runs. The flag cache is in-process, so it is
  // cleared on the way in and out, and the next block's resetData() reseeds the flag.
  //
  // The colliding brand is created at RUNTIME (not static seed data): a static seed
  // row permanently changes ORG_1's total site/brand counts, which broke this file's
  // OWN and sites.js's fixed-count assertions the first time this was tried (every
  // resetData() call reseeds from the static baseline, so a static addition is visible
  // to every OTHER describe block too). A dynamic create/patch, scoped to this describe
  // block's own before(resetData()), is invisible to every other block by the time it
  // runs — each one calls resetData() itself first, truncating back to the same static
  // baseline this block also started from. SITE_2 is safe to claim here for the same
  // reason: any other describe (e.g. the LLMO-5870 primary-URL reuse block earlier in
  // this file) starts from its own fresh reset and never observes what this block did.
  describe('Brands v2 duplicate-active-brand guard on promotion (LLMO-7284 AC13)', () => {
    let dupBrandId;

    before(async () => {
      await resetData();
      const http = getHttpClient();
      const serenityOff = await http.admin.delete(`/organizations/${ORG_1_ID}/feature-flags/llmo/serenity`);
      expect(serenityOff.status).to.equal(200);
      clearSerenityFlagCache();
      const create = await http.admin.post(`/v2/orgs/${ORG_1_ID}/brands`, {
        name: 'test  brand', region: ['US'], status: 'pending',
      });
      expect(create.status).to.equal(201);
      dupBrandId = create.body.id;
      const anchor = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}`, {
        baseSiteId: SITE_2_ID,
      });
      expect(anchor.status).to.equal(200);
    });

    after(() => clearSerenityFlagCache());

    it('PATCH /brands/:id/status refuses to promote a normalized-twin name to active', async () => {
      const http = getHttpClient();

      const res = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}/status`, {
        status: 'active',
      });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal('brand_duplicate_active_name');

      // No partial write — the brand stays pending against the already-active BRAND_1.
      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}`);
      expect(getRes.body.status).to.equal('pending');
    });

    it('PATCH /brands/:id refuses to promote a normalized-twin name to active', async () => {
      const http = getHttpClient();

      const res = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}`, {
        status: 'active',
      });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal('brand_duplicate_active_name');

      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}`);
      expect(getRes.body.status).to.equal('pending');
    });

    it('POST /brands/:id/activate refuses to promote a normalized-twin name to active', async () => {
      const http = getHttpClient();

      const res = await http.admin.post(
        `/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}/activate`,
        { generatePrompts: false },
      );
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal('brand_duplicate_active_name');

      const getRes = await http.admin.get(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}`);
      expect(getRes.body.status).to.equal('pending');
    });

    it('PATCH /brands/:id/status allows promotion once renamed to a unique name', async () => {
      const http = getHttpClient();

      // Rename first (still pending — a rename alone never triggers the promotion
      // guard, only an ACTIVE rename or a status change does), then promote: the
      // guard must not false-positive on a genuinely unique name.
      const rename = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}`, {
        name: 'Genuinely Unique Brand Name',
      });
      expect(rename.status).to.equal(200);
      expect(rename.body.status).to.equal('pending');

      const activate = await http.admin.patch(`/v2/orgs/${ORG_1_ID}/brands/${dupBrandId}/status`, {
        status: 'active',
      });
      expect(activate.status).to.equal(200);
      expect(activate.body.status).to.equal('active');
    });
  });
}
