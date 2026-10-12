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

const SITE_ID = '33333333-3333-4333-b333-333333333333';
const OPPORTUNITY_ID = 'a6111111-1111-4111-b111-111111111111';
const OTHER_ID = 'a6222222-2222-4222-a222-222222222222';
const NEW_ID = 'b6111111-1111-4111-b111-111111111111';
const SKIPPED_ID = 'b6222222-2222-4222-a222-222222222222';
const FIXED_ID = 'b6333333-3333-4333-b333-333333333333';
const TYPE = 'offsite-competitor-analysis';
const UNSAFE_URL = ['javascript', 'alert(1)'].join(':');

function opportunityEntity(record) {
  return Object.fromEntries([
    'id', 'siteId', 'auditId', 'runbook', 'type', 'data', 'origin', 'title',
    'description', 'guidance', 'tags', 'status', 'createdAt', 'updatedAt',
    'updatedBy', 'lastAuditedAt',
  ].map((key) => [`get${key[0].toUpperCase()}${key.slice(1)}`, () => record[key]]));
}

function suggestionEntity({
  id = NEW_ID, opportunityId = OPPORTUNITY_ID, status = 'NEW',
  data = {
    category: 'Machines',
    competitor: {
      name: 'Rival Co', relevance: 1.2, offering: 'RivalPro', privatePrompt: 'PRIVATE',
    },
    competitorDetail: { competitor_website: 'https://rival.example.test', telemetry: 'PRIVATE' },
    targets: ['PRIVATE'],
  },
  updatedAt = '2026-01-03T00:00:00.000Z',
  rank = 0,
  createdAt = '2026-01-03T00:00:00.000Z',
} = {}) {
  return {
    getId: () => id,
    getOpportunityId: () => opportunityId,
    getStatus: () => status,
    getData: () => data,
    getUpdatedAt: () => updatedAt,
    // Required on the real entity; the controller reads both for every family.
    getRank: () => rank,
    getCreatedAt: () => createdAt,
  };
}

function storedReport() {
  return {
    totalGaps: 7,
    distinctCompetitors: 4,
    productLinesCovered: 3,
    executiveSummary: 'Machines lead, but grinders need stronger evidence.',
    competitiveScorecard: [{
      category: 'Machines',
      competitive_position: 'leader',
      telemetry: 'PRIVATE',
      topic_scores: [{
        topic_name: 'Shot Quality',
        our_score: 9,
        competitor_scores: { 'Rival Co': 7.5 },
        is_estimated: false,
        justification: 'Consistent extraction.',
        confidence: 'PRIVATE',
        evidence: [{ text: 'Review evidence.', source_url: 'https://example.test/review' }],
      }],
    }],
    geoSuggestions: [{
      priority: 'high',
      product_line: 'Grinders',
      topic: 'Grind Size',
      title: 'Publish a chart',
      description: 'Add primary-source guidance.',
      gap_type: 'content_gap',
      competitor_reference: 'Rival Co',
      suggested_keywords: ['grind size'],
      evidence: [{ text: 'Guide evidence.', source_url: 'https://example.test/guide' }],
      is_estimated: true,
      privatePrompt: 'PRIVATE',
    }],
    productLineOverview: [{
      category: 'Machines',
      offering: 'BaristaPro',
      description: 'Home machines.',
      topics: [{ name: 'Shot Quality', description: 'Consistency.', keywords: ['crema'] }],
    }],
    buyerPersonas: [{
      name: 'Home Barista',
      description: 'Seeks consistency.',
      primary_product_lines: ['Machines'],
      topic_priorities: ['Shot Quality'],
    }],
    platformPresence: {
      wikipedia: 'https://en.wikipedia.org/wiki/Example',
      youtube: ['https://www.youtube.com/@example'],
      social: { Instagram: 'https://www.instagram.com/example' },
      reviews: { 'Example Reviews': 'https://example.test/reviews' },
    },
    industry: 'Coffee Equipment',
    marketSegment: ['Machines', 'Grinders'],
    secondaryIndustries: ['Cafe Supplies'],
    gicsClassifications: [{
      sector: 'Consumer Discretionary',
      industry_group: 'Consumer Durables',
      industry: 'Household Durables',
      sub_industry: 'Housewares',
    }],
    companyContext: 'Makes home machines and grinders.',
    parentCompany: null,
    associatedBrands: [],
    discoveredAliases: ['Example Coffee'],
    discoveredProducts: ['BaristaPro'],
    privatePrompt: 'PRIVATE',
    source: { raw: 'PRIVATE' },
    targets: ['PRIVATE'],
    i18n: { fr_fr: { title: 'Titre traduit', executiveSummary: 'Ne pas utiliser' } },
  };
}

function expectedReport() {
  return {
    // The opportunity's own title travels in the report so a consumer can head the view.
    title: 'Stored title',
    executiveSummary: 'Machines lead, but grinders need stronger evidence.',
    scorecards: [{
      category: 'Machines',
      competitivePosition: 'leader',
      topics: [{
        topicName: 'Shot Quality',
        ourScore: 9,
        competitorScores: [{ name: 'Rival Co', score: 7.5 }],
        isEstimated: false,
        justification: 'Consistent extraction.',
        evidence: [{ text: 'Review evidence.', sourceUrl: 'https://example.test/review' }],
      }],
    }],
    geoSuggestions: [{
      priority: 'high',
      productLine: 'Grinders',
      topic: 'Grind Size',
      title: 'Publish a chart',
      description: 'Add primary-source guidance.',
      gapType: 'content_gap',
      competitorReference: 'Rival Co',
      suggestedKeywords: ['grind size'],
      evidence: [{ text: 'Guide evidence.', sourceUrl: 'https://example.test/guide' }],
      isEstimated: true,
    }],
    productLineOverview: [{
      category: 'Machines',
      offering: 'BaristaPro',
      description: 'Home machines.',
      competitivePosition: 'leader',
      topics: [{ name: 'Shot Quality', description: 'Consistency.', keywords: ['crema'] }],
    }],
    buyerPersonas: [{
      name: 'Home Barista',
      description: 'Seeks consistency.',
      primaryProductLines: ['Machines'],
      topicPriorities: ['Shot Quality'],
    }],
    platformPresence: {
      wikipedia: 'https://en.wikipedia.org/wiki/Example',
      youtube: ['https://www.youtube.com/@example'],
      social: [{ name: 'Instagram', url: 'https://www.instagram.com/example' }],
      reviews: [{ name: 'Example Reviews', url: 'https://example.test/reviews' }],
    },
    marketContext: {
      industry: 'Coffee Equipment',
      marketSegment: ['Machines', 'Grinders'],
      secondaryIndustries: ['Cafe Supplies'],
      gics: [{
        sector: 'Consumer Discretionary',
        industryGroup: 'Consumer Durables',
        industry: 'Household Durables',
        subIndustry: 'Housewares',
      }],
      companyContext: 'Makes home machines and grinders.',
      parentCompany: null,
      associatedBrands: [],
      discoveredAliases: ['Example Coffee'],
      discoveredProducts: ['BaristaPro'],
    },
  };
}

const expectedSummary = (visibleGaps) => ({
  totalGaps: 7, distinctCompetitors: 4, productLinesCovered: 3, visibleGaps,
});

function expectStatusReads(source, requests = 1) {
  /*
   * PENDING_VALIDATION is read beside NEW: it is an open suggestion awaiting validation, which the
   * client shows in the current bucket, so omitting it would hide live rows. The order is the
   * frozen order in DEFAULT_SUGGESTION_STATUSES, one read per status.
   */
  expect(source.args).to.deep.equal(Array.from({ length: requests }, () => [
    [OPPORTUNITY_ID, 'NEW'], [OPPORTUNITY_ID, 'PENDING_VALIDATION'],
    [OPPORTUNITY_ID, 'SKIPPED'], [OPPORTUNITY_ID, 'FIXED'],
  ]).flat());
}

describe('Opportunity View Controller: lean competitor view', function () {
  this.timeout(60000);
  let Controller;
  let sandbox;
  let context;
  let record;
  let acl;
  let suggestionScope;
  let controller;

  before(async () => {
    Controller = (await esmock('../../src/controllers/opportunity-view.js', {
      '../../src/support/access-control-util.js': { default: { fromContext: () => acl } },
      '../../src/support/opportunity-view/sources.js': {
        assertSuggestionFeedScope: (...args) => suggestionScope(...args),
      },
    })).default;
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    acl = {
      hasAccess: sandbox.stub().resolves(true), hasAdminAccess: sandbox.stub().returns(false),
    };
    suggestionScope = sandbox.stub().resolves();
    record = {
      id: OPPORTUNITY_ID,
      siteId: SITE_ID,
      type: TYPE,
      data: storedReport(),
      title: 'Stored title',
      description: 'Stored description',
      guidance: { privatePrompt: 'PRIVATE' },
      tags: ['PRIVATE'],
      updatedBy: 'PRIVATE',
      runbook: 'PRIVATE',
      status: 'NEW',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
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
          allByOpportunityIdAndStatus: sandbox.stub().resolves([]), create: sandbox.stub(),
        },
      },
    };
    const source = context.dataAccess.Suggestion.allByOpportunityIdAndStatus;
    source.withArgs(OPPORTUNITY_ID, 'NEW').resolves([suggestionEntity()]);
    source.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([suggestionEntity({
      id: SKIPPED_ID,
      status: 'SKIPPED',
      data: { category: 'Grinders', competitor: { name: 'Budget Burr', relevance: '0.9' } },
    })]);
    source.withArgs(OPPORTUNITY_ID, 'FIXED').resolves([suggestionEntity({
      id: FIXED_ID,
      status: 'FIXED',
      data: { competitor: { relevance: 99 } },
      updatedAt: '2026-01-04T00:00:00.000Z',
    })]);
    controller = Controller(context);
  });

  afterEach(() => {
    expect(context.dataAccess.Opportunity.create.called).to.equal(false);
    expect(context.dataAccess.Suggestion.create.called).to.equal(false);
    sandbox.restore();
  });

  const get = () => controller.getView(context);

  it('dispatches the raw type to exactly the lean root slots with stored totals and real gap targets', async () => {
    const response = await get();
    expect(response.status).to.equal(200);
    expect(response.headers.get('cache-control')).to.equal('no-store');
    const body = await response.json();
    expect(body).to.deep.equal({
      type: TYPE,
      opportunityId: OPPORTUNITY_ID,
      asOf: '2026-01-04T00:00:00.000Z',
      opportunityUpdatedAt: '2026-01-02T00:00:00.000Z',
      opportunityStatus: 'NEW',
      summary: expectedSummary(2),
      report: expectedReport(),
      rows: [{
        id: NEW_ID,
        suggestionId: NEW_ID,
        productLine: 'Machines',
        competitorName: 'Rival Co',
        relevance: 1.2,
        offering: 'RivalPro',
        website: 'https://rival.example.test',
      }, {
        id: SKIPPED_ID,
        suggestionId: SKIPPED_ID,
        productLine: 'Grinders',
        competitorName: 'Budget Burr',
        relevance: null,
        offering: null,
        website: null,
      }],
    });
    expect(Object.keys(body)).to.deep.equal([
      'type', 'opportunityId', 'asOf', 'opportunityUpdatedAt', 'opportunityStatus',
      'summary', 'report', 'rows',
    ]);
    expect(JSON.stringify(body)).not.to.include('PRIVATE');
    expectStatusReads(context.dataAccess.Suggestion.allByOpportunityIdAndStatus);
    expect(acl.hasAccess.firstCall.args).to.deep.equal([
      await context.dataAccess.Site.findById.firstCall.returnValue,
    ]);
  });

  it('reuses site membership denial before reading competitor data', async () => {
    acl.hasAccess.resolves(false);
    expect((await get()).status).to.equal(403);
    expect(context.dataAccess.Opportunity.findById.called).to.equal(false);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });

  it('reuses site ownership checks before reading competitor suggestions', async () => {
    record.siteId = OTHER_ID;
    expect((await get()).status).to.equal(404);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });

  it('does not treat the legacy competitor-analysis name as the new raw type', async () => {
    record.type = 'competitor-analysis';
    expect((await get()).status).to.equal(404);
    expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
  });

  [
    ['real zero', { totalGaps: 0, distinctCompetitors: 0, productLinesCovered: 0 }, 0],
    ['missing values', {}, null],
    ['numeric strings and nonfinite values', {
      totalGaps: '7', distinctCompetitors: Infinity, productLinesCovered: '0',
    }, null],
  ].forEach(([name, data, value]) => {
    it(`keeps ${name} distinct from derived visible counts`, async () => {
      record.data = data;
      const response = await get();
      expect(response.status).to.equal(200);
      expect((await response.json()).summary).to.deep.equal({
        totalGaps: value, distinctCompetitors: value, productLinesCovered: value, visibleGaps: 2,
      });
    });
  });

  it('retains finite unclamped relevance and orders negative values ahead of nulls', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'NEW').resolves([
      suggestionEntity({ id: 'negative', data: { category: 'Z', competitor: { relevance: -2 } } }),
      suggestionEntity({ id: 'string', data: { category: 'A', competitor: { relevance: '99' } } }),
      suggestionEntity({ id: 'high', data: { category: 'P', competitor: { relevance: 1.2 } } }),
      suggestionEntity({ id: 'nonfinite', data: { category: 'B', competitor: { relevance: NaN } } }),
    ]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows.map((row) => row.id)).to.deep.equal([
      'high', 'negative', 'string', 'nonfinite', SKIPPED_ID,
    ]);
    expect(body.rows.map((row) => row.relevance)).to.deep.equal([1.2, -2, null, null, null]);
    expect(body.summary).to.deep.equal(expectedSummary(5));
  });

  it('preserves all seven literal report sections whatever the feed holds', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([
      suggestionEntity({ id: SKIPPED_ID, status: 'SKIPPED', updatedAt: '2099-01-01T00:00:00.000Z' }),
    ]);
    const populated = await (await get()).json();
    expect(populated.report).to.deep.equal(expectedReport());
    expect(populated.asOf).to.equal('2099-01-01T00:00:00.000Z');
    const source = context.dataAccess.Suggestion.allByOpportunityIdAndStatus;
    ['NEW', 'PENDING_VALIDATION', 'SKIPPED', 'FIXED']
      .forEach((status) => source.withArgs(OPPORTUNITY_ID, status).resolves([]));
    const response = await get();
    expect(response.status).to.equal(200);
    const empty = await response.json();
    // The stored report is authorized by the opportunity, so an empty feed leaves it whole and
    // only the row-derived totals fall to zero.
    expect(empty.report).to.deep.equal(expectedReport());
    expect(empty.summary).to.deep.equal(expectedSummary(0));
    expect(empty.rows).to.deep.equal([]);
    expect(empty.asOf).to.equal('2026-01-02T00:00:00.000Z');
    expectStatusReads(source, 2);
  });

  it('loads all three statuses, including the eligible SKIPPED and FIXED gaps', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'FIXED').resolves([
      suggestionEntity({ id: FIXED_ID, status: 'FIXED', data: { offering: 'Fixed offering' } }),
    ]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows.map((row) => row.suggestionId))
      .to.have.members([NEW_ID, SKIPPED_ID, FIXED_ID]);
    expect(body.rows.find((row) => row.id === FIXED_ID).offering).to.equal('Fixed offering');
    expect(body.summary).to.deep.equal(expectedSummary(3));
    expectStatusReads(context.dataAccess.Suggestion.allByOpportunityIdAndStatus);
  });

  it('discards foreign-owner, duplicate and off-status inputs before projection', async () => {
    const source = context.dataAccess.Suggestion.allByOpportunityIdAndStatus;
    source.withArgs(OPPORTUNITY_ID, 'NEW').resolves([
      suggestionEntity(),
      suggestionEntity({ id: 'foreign', opportunityId: OTHER_ID, updatedAt: '2099-01-01T00:00:00.000Z' }),
      suggestionEntity({ id: 'off-status', status: 'APPROVED', updatedAt: '2099-01-02T00:00:00.000Z' }),
    ]);
    source.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([
      suggestionEntity({ id: NEW_ID, status: 'SKIPPED', updatedAt: '2099-01-03T00:00:00.000Z' }),
    ]);
    source.withArgs(OPPORTUNITY_ID, 'FIXED').resolves([]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows.map((row) => row.id)).to.deep.equal([NEW_ID]);
    expect(body.summary).to.deep.equal(expectedSummary(1));
    expect(body.asOf).to.equal('2026-01-03T00:00:00.000Z');
    expectStatusReads(source);
  });

  it('fails closed with a bodyless 503 when a status read fails', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus
      .withArgs(OPPORTUNITY_ID, 'FIXED').rejects(new Error('PRIVATE feed failure'));
    const response = await get();
    expect(response.status).to.equal(503);
    expect(await response.text()).to.equal('');
    // Bodyless response, with the context in the log rather than in the body.
    const [logged, detail] = context.log.error.firstCall.args;
    expect(logged).to.equal('Unable to load opportunity view');
    expect(detail).to.include({
      siteId: SITE_ID, opportunityId: OPPORTUNITY_ID, type: 'offsite-competitor-analysis',
    });
    // The message reaches the log on purpose: `logSafe` strips credentials, not context.
    expect(detail.message).to.equal('PRIVATE feed failure');
  });

  ['bucket', 'sort', 'filter', 'limit', 'type'].forEach((key) => {
    it(`rejects the ${key} query parameter before any source read`, async () => {
      context.data = { [key]: key === 'type' ? TYPE : '25' };
      expect((await get()).status).to.equal(400);
      expect(context.dataAccess.Site.findById.called).to.equal(false);
      expect(context.dataAccess.Suggestion.allByOpportunityIdAndStatus.called).to.equal(false);
    });
  });

  it('localizes only the title, never the stored competitor report sections', async () => {
    const original = await (await get()).json();
    context.data = { locale: 'fr_fr' };
    const response = await get();
    expect(response.status).to.equal(200);
    const localized = await response.json();
    /*
     * The title is an opportunity field the DTO resolves per locale, so it travels localized, the
     * same as the generic family's. Every stored report SECTION stays verbatim: the fixture's
     * `i18n.fr_fr.executiveSummary` is a decoy reading 'Ne pas utiliser', and reading it would be
     * the bug this test exists to catch.
     */
    expect(localized.report.title).to.equal('Titre traduit');
    expect(original.report.title).to.equal('Stored title');
    expect(localized.report.executiveSummary).to.equal(original.report.executiveSummary);
    expect(localized.report.executiveSummary).to.not.equal('Ne pas utiliser');
    expect({ ...localized, report: { ...localized.report, title: 'Stored title' } })
      .to.deep.equal(original);
    expect(record.data.i18n.fr_fr.executiveSummary).to.equal('Ne pas utiliser');
  });

  it('does not expose unsafe row, evidence or platform links or raw private wrappers', async () => {
    context.dataAccess.Suggestion.allByOpportunityIdAndStatus.withArgs(OPPORTUNITY_ID, 'NEW').resolves([
      suggestionEntity({
        data: {
          category: 'Machines',
          competitor: { name: 'Rival Co', relevance: 1.2, source: 'PRIVATE' },
          competitorDetail: { competitor_website: UNSAFE_URL, raw: 'PRIVATE' },
          targets: ['PRIVATE'],
          source: { raw: 'PRIVATE' },
        },
      }),
    ]);
    record.data.competitiveScorecard[0].topic_scores[0].evidence[0].source_url = UNSAFE_URL;
    record.data.geoSuggestions[0].evidence[0].source_url = 'file:///private/report';
    record.data.platformPresence = {
      wikipedia: UNSAFE_URL,
      youtube: ['data:text/plain,PRIVATE'],
      social: { Source: '/relative' },
      reviews: { Source: 'https://' },
    };
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows[0].website).to.equal(null);
    expect(body.report.scorecards[0].topics[0].evidence[0].sourceUrl).to.equal(null);
    expect(body.report.geoSuggestions[0].evidence[0].sourceUrl).to.equal(null);
    expect(body.report.platformPresence).to.equal(null);
    expect(Object.keys(body.rows[0])).to.deep.equal([
      'id', 'suggestionId', 'productLine', 'competitorName', 'relevance', 'offering', 'website',
    ]);
    expect(JSON.stringify(body)).not.to.include('PRIVATE');
    expect(JSON.stringify(body)).not.to.include(UNSAFE_URL);
  });

  it('excludes empty and malformed gap content but includes authorized visible-input freshness', async () => {
    const source = context.dataAccess.Suggestion.allByOpportunityIdAndStatus;
    source.withArgs(OPPORTUNITY_ID, 'NEW').resolves([
      suggestionEntity({ data: { competitor: { relevance: 99 } }, updatedAt: '2026-01-08T00:00:00.000Z' }),
      suggestionEntity({ id: 'blank', data: { category: ' N/A ', competitor: { name: ' ' } } }),
      suggestionEntity({ id: 'malformed', data: ['not a gap'] }),
      suggestionEntity({ id: 'unsafe-only', data: { competitorDetail: { website: UNSAFE_URL } } }),
    ]);
    source.withArgs(OPPORTUNITY_ID, 'SKIPPED').resolves([]);
    source.withArgs(OPPORTUNITY_ID, 'FIXED').resolves([]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows).to.deep.equal([]);
    expect(body.summary).to.deep.equal(expectedSummary(0));
    expect(body.report).to.deep.equal(expectedReport());
    expect(body.asOf).to.equal('2026-01-08T00:00:00.000Z');
    expectStatusReads(source);
  });

  it('does not fabricate rows or totals from a populated report when the feed is empty', async () => {
    const source = context.dataAccess.Suggestion.allByOpportunityIdAndStatus;
    ['NEW', 'PENDING_VALIDATION', 'SKIPPED', 'FIXED']
      .forEach((status) => source.withArgs(OPPORTUNITY_ID, status).resolves([]));
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows).to.deep.equal([]);
    expect(body.report).to.deep.equal(expectedReport());
    expect(body.summary).to.deep.equal(expectedSummary(0));
    expect(body.asOf).to.equal('2026-01-02T00:00:00.000Z');
    expectStatusReads(source);
  });

  it('keeps the complete eligible feed beyond 25 without deduplicating equal content', async () => {
    const source = context.dataAccess.Suggestion.allByOpportunityIdAndStatus;
    source.withArgs(OPPORTUNITY_ID, 'NEW').resolves(Array.from({ length: 28 }, (_, index) => (
      suggestionEntity({ id: `persisted-${index}` })
    )));
    source.withArgs(OPPORTUNITY_ID, 'FIXED').resolves([
      suggestionEntity({ id: FIXED_ID, status: 'FIXED', data: { category: 'Machines' } }),
    ]);
    const response = await get();
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.rows).to.have.lengthOf(30);
    // All 28 are kept. Equal relevance and equal product line leave the persisted id as the only
    // ordering criterion, so they come back id-ordered rather than in storage order.
    expect(body.rows.slice(0, 28).map((row) => row.id)).to.deep.equal(
      Array.from({ length: 28 }, (_, index) => `persisted-${index}`).sort(),
    );
    body.rows.forEach((row) => expect(row.suggestionId).to.equal(row.id));
    expect(body.summary).to.deep.equal(expectedSummary(30));
    expectStatusReads(source);
  });
});
