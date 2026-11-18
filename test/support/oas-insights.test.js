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
import {
  buildPageImpactPages,
  isImeDemoSite,
  loadOasInsights,
  readOasInsights,
  resolveOasDeployedUrls,
  suggestionPageUrl,
} from '../../src/support/oas-insights.js';

const SITE_ID = '11111111-1111-4111-8111-111111111111';

describe('oas-insights', () => {
  let sandbox;
  let log;
  let sendStub;
  let context;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    log = { info: sandbox.stub(), warn: sandbox.stub() };
    sendStub = sandbox.stub().resolves({});
    context = {
      log,
      s3: {
        s3Client: { send: sendStub },
        s3Bucket: 'services-bucket',
        PutObjectCommand: function PutObjectCommand(input) { this.input = input; },
        GetObjectCommand: function GetObjectCommand(input) { this.input = input; },
      },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('isImeDemoSite', () => {
    it('matches a site id in a JSON-array IME_DEMO_SITES', () => {
      expect(isImeDemoSite({ IME_DEMO_SITES: JSON.stringify([SITE_ID, 'other']) }, SITE_ID)).to.be.true;
    });
    it('matches a site id in a comma-separated IME_DEMO_SITES (case/space-insensitive)', () => {
      const env = { IME_DEMO_SITES: ` other , ${SITE_ID.toUpperCase()} ` };
      expect(isImeDemoSite(env, SITE_ID)).to.be.true;
    });
    it('is false for a site not listed', () => {
      expect(isImeDemoSite({ IME_DEMO_SITES: JSON.stringify(['other']) }, SITE_ID)).to.be.false;
    });
    it('is false when the env var is missing, blank, or the site id is blank', () => {
      expect(isImeDemoSite({}, SITE_ID)).to.be.false;
      expect(isImeDemoSite({ IME_DEMO_SITES: '' }, SITE_ID)).to.be.false;
      expect(isImeDemoSite(undefined, SITE_ID)).to.be.false;
      expect(isImeDemoSite({ IME_DEMO_SITES: JSON.stringify([SITE_ID]) }, '')).to.be.false;
    });
    it('ignores non-string entries in the array', () => {
      const env = { IME_DEMO_SITES: JSON.stringify([123, null, SITE_ID]) };
      expect(isImeDemoSite(env, SITE_ID)).to.be.true;
    });
  });

  describe('buildPageImpactPages', () => {
    it('builds one page entry per URL, each carrying the opportunity', () => {
      const pages = buildPageImpactPages({
        suggestionIdsByUrl: new Map([['https://a/x', ['s1', 's2']], ['https://a/y', ['s3']]]),
        opportunityId: 'opp-1',
        opportunityType: 'meta-tags',
      });
      expect(pages.map((page) => page.url)).to.deep.equal(['https://a/x', 'https://a/y']);
      expect(pages[0]).to.include({ phase: 'initiated', startedAt: null });
      expect(pages[1].opportunities[0].suggestionIds).to.deep.equal(['s3']);
      expect(pages[0].opportunities).to.deep.equal([{
        opportunityId: 'opp-1',
        opportunityType: 'meta-tags',
        surface: 'source',
        suggestionIds: ['s1', 's2'],
        liveAt: null,
        deployedAt: null,
        dropped: false,
        reason: null,
      }]);
    });
  });

  describe('suggestionPageUrl', () => {
    it('uses url, falling back to pageUrl', () => {
      expect(suggestionPageUrl({ url: 'https://a/x', pageUrl: 'https://b/y' })).to.equal('https://a/x');
      expect(suggestionPageUrl({ pageUrl: 'https://b/y' })).to.equal('https://b/y');
      expect(suggestionPageUrl({ targetUrl: 'https://c/z' })).to.equal('https://c/z');
    });

    it('is undefined when neither is set', () => {
      expect(suggestionPageUrl({})).to.be.undefined;
      expect(suggestionPageUrl({ url: '' })).to.be.undefined;
      expect(suggestionPageUrl(undefined)).to.be.undefined;
    });
  });

  describe('resolveOasDeployedUrls', () => {
    const OPP_ID = '33333333-3333-4333-8333-333333333333';
    const suggestion = (id, data) => ({ getId: () => id, getData: () => data });
    let models;

    beforeEach(() => {
      models = {
        Opportunity: {
          findById: sandbox.stub().resolves({ getSiteId: () => SITE_ID, getType: () => 'headings' }),
        },
        Suggestion: {
          allByOpportunityId: sandbox.stub().resolves([
            suggestion('s1', { url: 'https://x/a', pageUrl: 'https://x/a' }),
            suggestion('s2', { pageUrl: 'https://x/a' }),
            suggestion('s3', { url: 'https://x/b' }),
            suggestion('s4', { selector: 'h1' }),
          ]),
        },
      };
    });

    it('derives the de-duplicated page urls from the requested suggestions', async () => {
      const result = await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, ['s1', 's2', 's3']);
      expect(result).to.deep.equal({
        urls: ['https://x/a', 'https://x/b'],
        suggestionIdsByUrl: new Map([['https://x/a', ['s1', 's2']], ['https://x/b', ['s3']]]),
        opportunityType: 'headings',
      });
      expect(models.Opportunity.findById.calledOnceWith(OPP_ID)).to.be.true;
    });

    it('only reads the requested suggestions (others on the opportunity are ignored)', async () => {
      const result = await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, ['s3']);
      expect(result).to.deep.equal({
        urls: ['https://x/b'],
        suggestionIdsByUrl: new Map([['https://x/b', ['s3']]]),
        opportunityType: 'headings',
      });
    });

    it('requires an opportunityId and a non-empty suggestionIds array', async () => {
      const results = [
        await resolveOasDeployedUrls(models, SITE_ID, undefined, ['s1']),
        await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, []),
        await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, undefined),
      ];
      results.forEach((result) => expect(result.error.status).to.equal(400));
      expect(models.Opportunity.findById.called).to.be.false;
    });

    it('returns 404 when the opportunity does not exist', async () => {
      models.Opportunity.findById.resolves(null);
      const result = await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, ['s1']);
      expect(result.error.status).to.equal(404);
      expect(models.Suggestion.allByOpportunityId.called).to.be.false;
    });

    it('returns 404 — and reads no suggestions — for another site\'s opportunity', async () => {
      models.Opportunity.findById.resolves({ getSiteId: () => 'some-other-site' });
      const result = await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, ['s1']);
      expect(result.error.status).to.equal(404);
      expect(models.Suggestion.allByOpportunityId.called).to.be.false;
    });

    it('returns 400 naming suggestions that are not on the opportunity', async () => {
      const result = await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, ['s1', 'nope']);
      expect(result.error.status).to.equal(400);
      expect(result.error.message).to.include('nope');
    });

    it('returns 400 when none of the suggestions has a page url', async () => {
      const result = await resolveOasDeployedUrls(models, SITE_ID, OPP_ID, ['s4']);
      expect(result.error.status).to.equal(400);
      expect(result.error.message).to.include('page URL');
    });
  });

  describe('loadOasInsights', () => {
    const docFor = (day) => ({ type: day === 0 ? 'baseline' : 'post', day, metrics: {} });
    const respond = (doc) => ({ Body: { transformToString: async () => JSON.stringify(doc) } });
    const experimentWith = (entries) => ({
      getSiteId: () => SITE_ID,
      getInsightsList: () => entries,
      getInsightsLocation: () => null,
    });
    const entry = (window) => ({
      window,
      type: window === 0 ? 'baseline' : 'post_analysis',
      location: `geo-experiments/${SITE_ID}/e-insights/${window}.json`,
    });

    it('returns [] when S3 is not available', async () => {
      context.s3 = {};
      expect(await loadOasInsights(context, experimentWith([entry(0)]))).to.deep.equal([]);
    });

    it('returns every document in day order (baseline first)', async () => {
      sendStub.callsFake(async ({ input }) => respond(docFor(Number(input.Key.match(/(\d+)\.json/)[1]))));
      // Entries are unordered in the list; the helper orders them by window.
      const docs = await loadOasInsights(
        context,
        experimentWith([entry(5), entry(0), entry(1)]),
      );
      expect(docs.map((d) => d.day)).to.deep.equal([0, 1, 5]);
      expect(sendStub.firstCall.args[0].input.Bucket).to.equal('services-bucket');
    });

    it('skips documents that cannot be read', async () => {
      sendStub.callsFake(async ({ input }) => {
        if (input.Key.endsWith('/1.json')) {
          throw Object.assign(new Error('gone'), { name: 'NoSuchKey' });
        }
        return respond(docFor(0));
      });
      const docs = await loadOasInsights(context, experimentWith([entry(0), entry(1)]));
      expect(docs).to.have.length(1);
      expect(log.info.calledOnce).to.be.true;
      expect(log.info.firstCall.args[0]).to.include('/1.json');
      expect(log.warn.called).to.be.false;
    });

    it('tells a missing document apart from a failed read', async () => {
      sendStub.callsFake(async ({ input }) => {
        if (input.Key.endsWith('/1.json')) {
          throw Object.assign(new Error('gone'), { name: 'NoSuchKey' });
        }
        return respond(docFor(0));
      });
      expect(await readOasInsights(context, experimentWith([entry(0), entry(1)])))
        .to.deep.equal({ docs: [docFor(0)], failed: false });
      sendStub.callsFake(async ({ input }) => {
        if (input.Key.endsWith('/1.json')) {
          throw Object.assign(new Error('throttled'), { name: 'SlowDown' });
        }
        return respond(docFor(0));
      });
      expect(await readOasInsights(context, experimentWith([entry(0), entry(1)])))
        .to.deep.equal({ docs: [docFor(0)], failed: true });
      expect(log.warn.calledWithMatch(/Could not read insights .*\/1\.json: throttled/)).to.be.true;
      context.s3 = {};
      expect(await readOasInsights(context, experimentWith([entry(0)])))
        .to.deep.equal({ docs: [], failed: true });
    });

    it('never reads a location outside the site\'s own prefix (or a missing one)', async () => {
      sendStub.callsFake(async () => respond(docFor(0)));
      const docs = await loadOasInsights(context, experimentWith([
        entry(0),
        { window: 1, type: 'post_analysis', location: 'geo-experiments/another-site/e/secret.json' },
        { window: 2, type: 'post_analysis', location: undefined },
      ]));
      expect(docs).to.have.length(1);
      expect(sendStub.callCount).to.equal(1);
      expect(sendStub.firstCall.args[0].input.Key).to.include(`geo-experiments/${SITE_ID}/`);
    });

    it('returns [] for an experiment with no insights yet', async () => {
      expect(await loadOasInsights(context, experimentWith(undefined))).to.deep.equal([]);
      expect(sendStub.called).to.be.false;
    });
  });
});
