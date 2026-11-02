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
import sinon from 'sinon';
import esmock from 'esmock';
import { readFileSync } from 'node:fs';
import yaml from 'js-yaml';
import { VIEW_FAILURES, SOURCE_SKIPPING_TYPES } from '../../src/controllers/opportunity-view.js';
import { hasSourceAccessChecks } from '../../src/support/opportunity-view/sources.js';
import { buildGenericNarrativeView as realNarrativeBuild } from '../../src/support/opportunity-view/generic-narrative.js';

const SITE_ID = '33333333-3333-4333-b333-333333333333';
const OPPORTUNITY_ID = 'a6111111-1111-4111-b111-111111111111';
const OTHER_ID = 'a6222222-2222-4222-a222-222222222222';
const NEW_ID = 'b6111111-1111-4111-b111-111111111111';
const SKIPPED_ID = 'b6222222-2222-4222-a222-222222222222';
const FIXED_ID = 'b6333333-3333-4333-b333-333333333333';

function opportunityEntity(record) {
  return Object.fromEntries([
    'id', 'siteId', 'auditId', 'runbook', 'type', 'data', 'origin', 'title',
    'description', 'guidance', 'tags', 'status', 'createdAt', 'updatedAt',
    'updatedBy', 'lastAuditedAt',
  ].map((key) => [`get${key[0].toUpperCase()}${key.slice(1)}`, () => record[key]]));
}

function suggestionEntity({
  id = NEW_ID, opportunityId = OPPORTUNITY_ID, status = 'NEW',
  data = { suggestionValue: 'Stored card', privatePrompt: 'never expose' },
  updatedAt = '2026-01-03T00:00:00.000Z',
  rank = 7,
  createdAt = '2026-01-02T00:00:00.000Z',
  onRead = () => {},
} = {}) {
  return {
    getId: () => id,
    getOpportunityId: () => opportunityId,
    getStatus: () => status,
    getData: () => data,
    getUpdatedAt: () => updatedAt,
    getRank: () => onRead('rank') ?? rank,
    getCreatedAt: () => onRead('createdAt') ?? createdAt,
  };
}

/*
 * The published header enum and the two values the controller can emit are two copies of one
 * fact, in files nobody edits together. Read the YAML and compare: the drift this catches is a
 * new failure class that the OpenAPI never learns about, or a documented class nothing emits.
 */
describe('Opportunity view 503 failure classes', () => {
  it('match the enum published for x-opportunity-view-failure', () => {
    const spec = yaml.load(readFileSync(new URL('../../docs/openapi/opportunity-view-api.yaml', import.meta.url), 'utf8'));
    const header = spec['site-opportunity-view'].get.responses['503']
      .headers['x-opportunity-view-failure'];
    expect(header.schema.enum.slice().sort()).to.deep.equal(VIEW_FAILURES.slice().sort());
  });
});

describe('Opportunity View Controller: lean narrative view', function () {
  this.timeout(60000);
  let Controller;
  let sandbox;
  let context;
  let record;
  let acl;
  let suggestionScope;
  let narrativeBuild;
  let controller;

  before(async () => {
    Controller = (await esmock('../../src/controllers/opportunity-view.js', {
      '../../src/support/access-control-util.js': { default: { fromContext: () => acl } },
      '../../src/support/opportunity-view/sources.js': {
        assertSuggestionFeedScope: (...args) => suggestionScope(...args),
      },
      // The real builder by default, swappable so the projection-failure path is reachable.
      '../../src/support/opportunity-view/generic-narrative.js': {
        buildGenericNarrativeView: (...args) => narrativeBuild(...args),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    acl = {
      hasAccess: sandbox.stub().resolves(true), hasAdminAccess: sandbox.stub().returns(false),
    };
    suggestionScope = sandbox.stub().resolves();
    narrativeBuild = realNarrativeBuild;
    record = {
      id: OPPORTUNITY_ID,
      siteId: SITE_ID,
      type: 'generic-opportunity',
      title: 'Stored title',
      description: 'Stored description',
      guidance: { recommendation: 'Original guidance', privatePrompt: 'never expose' },
      tags: ['content'],
      data: {
        projectedTrafficLost: '12.5',
        projectedTrafficValue: 0,
        privatePrompt: 'never expose',
        i18n: { fr_fr: { title: 'Titre stocké', description: 'Description stockée' } },
      },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      updatedBy: 'private-actor',
      runbook: 'https://internal.example/runbook',
      status: 'NEW',
    };
    const opportunity = opportunityEntity(record);
    opportunity.save = sandbox.stub().resolves();
    context = {
      params: { siteId: SITE_ID, opportunityId: OPPORTUNITY_ID },
      data: {},
      pathInfo: {
        method: 'GET',
        suffix: `/sites/${SITE_ID}/opportunity-views/${OPPORTUNITY_ID}`,
        headers: { 'x-product': 'LLMO', 'x-client-type': 'llmo-ui' },
      },
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      dataAccess: {
        Site: { findById: sandbox.stub().resolves({ getOrganizationId: () => 'org-1' }) },
        Opportunity: { findById: sandbox.stub().resolves(opportunity), create: sandbox.stub() },
        Suggestion: {
          allByOpportunityIdAndStatus: sandbox.stub().resolves([]),
          create: sandbox.stub(),
        },
      },
    };
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus
      .withArgs(OPPORTUNITY_ID, 'NEW').resolves([suggestionEntity()]);
    controller = Controller(context);
  });

  afterEach(() => {
    expect(context.dataAccess.Opportunity.create.called).to.equal(false);
    expect(context.dataAccess.Suggestion?.create.called).to.not.equal(true);
    sandbox.restore();
  });

  const get = () => controller.getView(context);

  it('forwards the stored rank and createdAt, which two families project per row', async () => {
    /*
     * These are not observable from a builder test, because those construct their own input and
     * so always supply both. The mapping here is the only place that can drop them, and it did:
     * Cited Platforms projects a row `rank` and `createdAt` and breaks an equal-priority v2 tie
     * on rank, and Prerender falls back to `createdAt` when deduplicating, so for every real
     * caller the field was null and the tie-break unreachable. Checked against prod before
     * fixing: three cited opportunities held ranks [3,1,2], [2,2,2] and [0,1,1].
     */
    const read = [];
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus
      .withArgs(OPPORTUNITY_ID, 'NEW')
      .resolves([suggestionEntity({
        onRead: (field) => {
          read.push(field);
          return undefined;
        },
      })]);
    await get();
    expect([...read].sort()).to.deep.equal(['createdAt', 'rank']);
  });

  it('returns only the curated content report, parsed metrics, and real suggestion identity', async () => {
    const response = await get();
    expect(response.status).to.equal(200);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    expect(await response.json()).to.deep.equal({
      type: 'generic-opportunity',
      variant: 'content-optimization',
      opportunityId: OPPORTUNITY_ID,
      asOf: '2026-01-03T00:00:00.000Z',
      opportunityUpdatedAt: '2026-01-02T00:00:00.000Z',
      opportunityStatus: 'NEW',
      summary: { projectedTrafficLost: 12.5, projectedTrafficValue: 0 },
      report: {
        title: 'Stored title',
        description: 'Stored description',
        tags: ['content'],
        guidance: { recommendation: 'Original guidance' },
      },
      rows: [{
        id: NEW_ID, suggestionId: NEW_ID, status: 'NEW', suggestionValue: 'Stored card',
      }],
    });
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.args).to.deep.equal([
      [OPPORTUNITY_ID, 'NEW'], [OPPORTUNITY_ID, 'PENDING_VALIDATION'],
      [OPPORTUNITY_ID, 'SKIPPED'], [OPPORTUNITY_ID, 'FIXED'],
    ]);
  });

  ['generic-opportunity', 'backlinks-analysis', 'hreflang', 'canonical'].forEach((type) => {
    it(`supports ${type} through the view controller factory`, async () => {
      record.type = type;
      const response = await get();
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.type).to.equal(type);
      expect(body.variant).to.equal(type === 'backlinks-analysis' ? 'earned-content' : 'content-optimization');
      expect(body.rows).to.have.lengthOf(1);
    });
  });

  it('returns unsupported type 404 without reading suggestions', async () => {
    // Deliberately a type no family claims. `cited-analysis` stood here while narrative was the
    // only wired family; it has its own view now, so using it would assert the opposite.
    record.type = 'not-a-view-type';
    const response = await get();
    expect(response.status).to.equal(404);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });

  [
    ['extra parameter', { limit: '25' }],
    ['type parameter', { type: 'generic-opportunity' }],
    ['hyphenated locale', { locale: 'fr-FR' }],
    ['malformed locale', { locale: 'INVALID' }],
    ['empty locale', { locale: '' }],
    ['repeated locale', { locale: ['fr_fr', 'en_us'] }],
    ['non-string locale', { locale: 3 }],
    ['null locale', { locale: null }],
    ['array query', []],
    ['string query', 'locale=fr_fr'],
  ].forEach(([name, query]) => {
    it(`rejects ${name} with 400 before any source read`, async () => {
      context.data = query;
      const response = await get();
      expect(response.status).to.equal(400);
      expect(context.dataAccess.Site.findById.called).to.equal(false);
      expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
    });
  });

  ['siteId', 'opportunityId'].forEach((key) => {
    it(`rejects malformed ${key} before source reads`, async () => {
      context.params[key] = 'not-a-uuid';
      expect((await get()).status).to.equal(400);
      expect(context.dataAccess.Site.findById.called).to.equal(false);
    });
  });

  it('localizes title and description but not stored guidance or suggestion text', async () => {
    context.data = { locale: 'fr_fr' };
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.report).to.deep.equal({
      title: 'Titre stocké',
      description: 'Description stockée',
      tags: ['content'],
      guidance: { recommendation: 'Original guidance' },
    });
    expect(body.rows[0].suggestionValue).to.equal('Stored card');
    expect(record.data.i18n.fr_fr.title).to.equal('Titre stocké');
  });

  it('keeps the stored social title variant when the report title is localized', async () => {
    record.title = 'Social - discussion';
    record.tags = [];
    record.data.i18n.fr_fr.title = 'Discussion française';
    record.data.source = 'Community';
    record.data.observations = 'Stored community observations';
    context.data = { locale: 'fr_fr' };
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.variant).to.equal('social-community');
    expect(body.report.title).to.equal('Discussion française');
    expect(body.report.description).to.equal('Description stockée');
    expect(body.report.tags).to.deep.equal([]);
    expect(body.report.source).to.equal('Community');
    expect(body.report.observations).to.equal('Stored community observations');
    expect(Object.keys(body).sort()).to.deep.equal([
      'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
      'summary', 'type', 'variant',
    ]);
  });

  it('returns 404 for a missing site', async () => {
    context.dataAccess.Site.findById.resolves(null);
    expect((await get()).status).to.equal(404);
    expect(context.dataAccess.Opportunity.findById.called).to.equal(false);
  });

  it('returns 403 for site-access denial before reading the opportunity', async () => {
    acl.hasAccess.resolves(false);
    expect((await get()).status).to.equal(403);
    expect(context.dataAccess.Opportunity.findById.called).to.equal(false);
  });

  it('returns 404 for a missing opportunity', async () => {
    context.dataAccess.Opportunity.findById.resolves(null);
    expect((await get()).status).to.equal(404);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });

  it('returns 404 for an opportunity owned by another site', async () => {
    record.siteId = OTHER_ID;
    expect((await get()).status).to.equal(404);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });

  it('deduplicates IDs and excludes foreign-owner and off-status suggestions', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'NEW').resolves([
      suggestionEntity(),
      suggestionEntity({ id: SKIPPED_ID, opportunityId: OTHER_ID, updatedAt: '2099-01-01T00:00:00.000Z' }),
      suggestionEntity({ id: FIXED_ID, status: 'APPROVED', updatedAt: '2099-01-02T00:00:00.000Z' }),
    ]);
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([
      suggestionEntity({ id: NEW_ID, status: 'SKIPPED', updatedAt: '2099-01-03T00:00:00.000Z' }),
    ]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows).to.deep.equal([
      {
        id: NEW_ID, suggestionId: NEW_ID, status: 'NEW', suggestionValue: 'Stored card',
      },
    ]);
    expect(body.asOf).to.equal('2026-01-03T00:00:00.000Z');
  });

  it('keeps all rows beyond 25 and preserves NEW, SKIPPED, FIXED order without rank sorting', async () => {
    const newer = Array.from({ length: 28 }, (_, i) => suggestionEntity({
      id: `persisted-${i}`, data: { suggestionValue: `Card ${i}`, rank: 28 - i },
    }));
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'NEW').resolves(newer);
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([
      suggestionEntity({ id: SKIPPED_ID, status: 'SKIPPED', data: { suggestionValue: '' } }),
    ]);
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'FIXED').resolves([
      suggestionEntity({ id: FIXED_ID, status: 'FIXED', data: {} }),
    ]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows).to.have.lengthOf(30);
    // Status tier first, then id inside the tier: the NEW ids come back sorted rather than in
    // the order the feed happened to return them.
    expect(body.rows.map((row) => row.id)).to.deep.equal([
      ...Array.from({ length: 28 }, (_, i) => `persisted-${i}`).sort(), SKIPPED_ID, FIXED_ID,
    ]);
    expect(body.rows[28]).to.deep.equal({
      id: SKIPPED_ID, suggestionId: SKIPPED_ID, status: 'SKIPPED', suggestionValue: '',
    });
    expect(body.rows[29]).to.deep.equal({
      id: FIXED_ID, suggestionId: FIXED_ID, status: 'FIXED', suggestionValue: null,
    });
    expect(Object.keys(body).sort()).to.deep.equal([
      'asOf', 'opportunityId', 'opportunityStatus', 'opportunityUpdatedAt', 'report', 'rows',
      'summary', 'type', 'variant',
    ]);
  });

  it('records the latest authorized row timestamp alongside the stored report', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([
      suggestionEntity({ id: SKIPPED_ID, status: 'SKIPPED', updatedAt: '2099-01-01T00:00:00.000Z' }),
    ]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.report.title).to.equal('Stored title');
    expect(body.summary).to.deep.equal({ projectedTrafficLost: 12.5, projectedTrafficValue: 0 });
    expect(body.rows.map((row) => row.id)).to.deep.equal([NEW_ID, SKIPPED_ID]);
    expect(body.asOf).to.equal('2099-01-01T00:00:00.000Z');
  });

  it('keeps the opportunity header date apart from asOf, which a newer suggestion advances', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([
      suggestionEntity({ id: SKIPPED_ID, status: 'SKIPPED', updatedAt: '2099-01-01T00:00:00.000Z' }),
    ]);
    const body = await (await get()).json();
    expect(body.asOf).to.equal('2099-01-01T00:00:00.000Z');
    expect(body.opportunityUpdatedAt).to.equal('2026-01-02T00:00:00.000Z');
  });

  it('falls back to createdAt for the header date, and to null when no valid timestamp exists', async () => {
    record.updatedAt = 'invalid';
    expect((await (await get()).json()).opportunityUpdatedAt).to.equal('2026-01-01T00:00:00.000Z');
    record.createdAt = undefined;
    expect((await (await get()).json()).opportunityUpdatedAt).to.equal(null);
  });

  it('emits the stored status of an inactive opportunity and still returns its rows', async () => {
    record.status = 'RESOLVED';
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.opportunityStatus).to.equal('RESOLVED');
    expect(body.rows.map((row) => row.id)).to.deep.equal([NEW_ID]);
  });

  it('returns a healthy empty 200 with the recorded opportunity timestamp', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'NEW').resolves([]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows).to.deep.equal([]);
    expect(body.asOf).to.equal('2026-01-02T00:00:00.000Z');
    expect(body.summary).to.deep.equal({ projectedTrafficLost: 12.5, projectedTrafficValue: 0 });
  });

  it('returns null asOf when no valid authorized recorded timestamp exists', async () => {
    record.createdAt = undefined;
    record.updatedAt = 'invalid';
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'NEW').resolves([
      suggestionEntity({ updatedAt: 'invalid' }),
    ]);
    const response = await get();
    expect(response.status).to.equal(200);
    expect((await response.json()).asOf).to.equal(null);
  });

  /*
   * CONTRACT.md: "No product-tier filtering." The removed Summit PLG filter ran only for callers
   * sending `x-client-type: sites-optimizer-ui`, so that header is the one input that could bring
   * it back unnoticed. Pin that the rows are identical with and without it.
   */
  it('serves the same rows to a sites-optimizer-ui caller, applying no tier filtering', async () => {
    const plain = await (await get()).json();
    // Everything the removed filter needed in order to bite, present and hostile: the client type
    // it keyed on, a PLG-tier ASO entitlement, the trial header that forces it on, and a grant
    // store that grants nothing. Reintroduce the filter and this returns an empty feed; without
    // these stubs it would merely 503 on the missing Entitlement collection, which proves less.
    context.pathInfo.headers['x-client-type'] = 'sites-optimizer-ui';
    context.pathInfo.headers['x-view-as-trial'] = 'true';
    context.dataAccess.Entitlement = {
      findByOrganizationIdAndProductCode: sandbox.stub().resolves({ getTier: () => 'PLG' }),
    };
    context.dataAccess.SuggestionGrant = {
      splitSuggestionsByGrantStatus: sandbox.stub().resolves({
        grantedIds: [], notGrantedIds: [NEW_ID], grantIds: [],
      }),
    };
    const response = await get();
    expect(response.status).to.equal(200);
    expect(await response.json()).to.deep.equal(plain);
    expect(plain.rows).to.have.lengthOf(1);
  });

  describe('construction', () => {
    it('refuses a context, data access or opportunity collection it cannot use', () => {
      expect(() => Controller(undefined)).to.throw('Context required');
      expect(() => Controller({})).to.throw('Context required');
      expect(() => Controller({ log: {} })).to.throw('Data access required');
      expect(() => Controller({ dataAccess: {} })).to.throw('Data access required');
      expect(() => Controller({ dataAccess: { Site: {} } }))
        .to.throw('Opportunity Collection not available');
      expect(() => Controller({ dataAccess: { Opportunity: {} } }))
        .to.throw('Site Collection not available');
    });
  });

  const unavailableCases = [
    ['site read failure', (ctx) => ctx.dataAccess.Site.findById.rejects(new Error('private source failure'))],
    ['opportunity read failure', (ctx) => ctx.dataAccess.Opportunity.findById.rejects(new Error('private source failure'))],
    ['suggestion read failure', (ctx) => ctx.dataAccess.Suggestion.allByOpportunityIdAndStatus
      .withArgs(OPPORTUNITY_ID, 'FIXED').rejects(new Error('private source failure'))],
    ['missing suggestion collection', (ctx) => { delete ctx.dataAccess.Suggestion; }],
    ['malformed suggestion group', (ctx) => ctx.dataAccess.Suggestion.allByOpportunityIdAndStatus
      .withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves({ data: [] })],
    ['malformed suggestion entity', (ctx) => ctx.dataAccess.Suggestion.allByOpportunityIdAndStatus
      .withArgs(OPPORTUNITY_ID, 'FIXED').resolves([null])],
  ];
  unavailableCases.forEach(([name, arrange]) => {
    it(`returns bodyless 503 for ${name}, never a partial view`, async () => {
      arrange(context);
      const response = await get();
      expect(response.status).to.equal(503);
      expect(await response.text()).to.equal('');
      // Every one of these is an input read, so they all report the retryable default rather
      // than the scope class, which only `scopedBy` produces.
      expect(response.headers.get('x-opportunity-view-failure')).to.equal('input-unavailable');
      expect(context.log.error.calledOnce).to.equal(true);
      // The response stays bodyless; the context a responder needs goes to the log instead of
      // the bare sentence that used to be the only record of the failure.
      const [logged, detail] = context.log.error.firstCall.args;
      expect(logged).to.equal('Unable to load opportunity view');
      expect(detail.siteId).to.equal(SITE_ID);
      expect(detail.opportunityId).to.equal(OPPORTUNITY_ID);
      expect(detail.name).to.be.a('string');
      expect(detail.message).to.be.a('string');
      // `status` is the first thing a responder reads, and nothing else asserts it carries
      // through. These producers set none, so null is the honest answer: asserting only that the
      // key EXISTS could never fail, because logSafe always returns it.
      expect(detail.status).to.equal(null);
    });
  });

  /*
   * The projection is pure, so a throw from it is a bug on an unexpected producer shape rather
   * than an outage. Reporting that as a retryable 503 invited a retry loop against a
   * deterministic failure, so it answers 500 while every input failure above stays 503.
   */
  it('falls back to the retryable class when a failure value is not a published one', async () => {
    // The allowlist exists so the header can only carry a documented class. Nothing exercised the
    // rejection path, so a bug that put an internal string on `viewFailure` would have been
    // invisible: the header would have been wrong and no test would have noticed.
    const rogue = new Error('Opportunity view input failed');
    rogue.viewFailure = 'internal-detail-leak';
    context.dataAccess.Site.findById.rejects(rogue);
    const response = await get();
    expect(response.status).to.equal(503);
    expect(response.headers.get('x-opportunity-view-failure')).to.equal('input-unavailable');
    expect(await response.text()).to.equal('');
    // The rejected value is what makes this diagnosable: the response says the retryable default,
    // so without the log there would be nothing anywhere naming the value that was refused.
    expect(context.log.error.firstCall.args[1].viewFailure).to.equal('internal-detail-leak');
  });

  it('answers 500, not a retryable 503, when the projection itself throws', async () => {
    narrativeBuild = () => {
      throw new TypeError('private projection failure');
    };
    const response = await get();
    expect(response.status).to.equal(500);
    expect(await response.text()).to.equal('');
    const [logged, detail] = context.log.error.firstCall.args;
    expect(logged).to.equal('Opportunity view projection failed');
    expect(detail.name).to.equal('TypeError');
    expect(detail.type).to.equal('generic-opportunity');
    expect(detail.siteId).to.equal(SITE_ID);
  });

  /*
   * The row feed is a suggestion read. The route itself is mapped to `opportunity:read`, so
   * without re-asserting the native suggestions route an S2S consumer holding `opportunity:read`
   * and deliberately NOT `suggestion:read` would read rows here that `GET .../suggestions`
   * denies it. The scope check runs before the feed is touched, so a denial reads nothing.
   */
  it('denies the view when the suggestion feed scope is denied, before reading the feed', async () => {
    const denied = new Error('Source capability denied');
    denied.sourceState = 'not-authorized';
    suggestionScope.rejects(denied);
    const response = await get();
    expect(response.status).to.equal(403);
    expect((await response.json()).message).to.equal('Opportunity view suggestion access denied');
    expect(suggestionScope.calledOnceWithExactly(context, {
      siteId: SITE_ID, opportunityId: OPPORTUNITY_ID,
    })).to.equal(true);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });

  it('allows the view when the suggestion feed scope resolves', async () => {
    const response = await get();
    expect(response.status).to.equal(200);
    expect(suggestionScope.calledOnce).to.equal(true);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(true);
  });

  it('fails closed when the suggestion feed scope cannot be evaluated', async () => {
    const outage = new Error('Source authorization failed');
    outage.sourceState = 'unavailable';
    suggestionScope.rejects(outage);
    const response = await get();
    expect(response.status).to.equal(503);
    expect(await response.text()).to.equal('');
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });
});

describe('Opportunity view: modes that skip the stored sources (LLMO-8464)', () => {
  it('have an access check for every stored source of their types', () => {
    expect(SOURCE_SKIPPING_TYPES).to.include('prerender');
    SOURCE_SKIPPING_TYPES.forEach((type) => {
      expect(hasSourceAccessChecks(type), type).to.equal(true);
    });
    // The guard is real: a type whose sources have no access check reads false.
    expect(hasSourceAccessChecks('summarization')).to.equal(false);
    expect(hasSourceAccessChecks('generic-opportunity')).to.equal(true);
  });
});
