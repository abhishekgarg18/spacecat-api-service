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

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const BRAND_ID = 'abcde222-2222-4222-8222-222222222222';
const SITE_ID = '33333333-3333-4333-8333-333333333333';
const owned = 'https://www.example.com/Guide';

describe('Flagged HLX owned URL citations', () => {
  let readHlxOwnedUrls;
  let sandbox;
  let flags;
  let binding;
  let serenity;
  let access;
  let fetch;
  let context;
  let filters;
  let files;

  const sheet = (data) => ({
    ':type': 'sheet', total: data.length, offset: 0, data,
  });
  const row = (date, overrides = {}) => ({
    Prompt: 'How to make coffee?',
    Region: 'US',
    Category: 'Coffee',
    'Execution Date': date,
    Sources: `${owned};${owned}?utm_source=test;${owned}#faq;https://competitor.example/coffee`,
    ...overrides,
  });
  const run = (pagination = { page: 0, pageSize: 50 }) => (
    readHlxOwnedUrls(context, {}, filters, pagination)
  );
  const fails = async (status, message) => {
    let caught;
    try {
      await run();
    } catch (error) {
      caught = error;
    }
    expect(caught?.status).to.equal(status);
    expect(caught?.message).to.include(message);
  };

  before(async () => {
    ({ readHlxOwnedUrls } = await esmock('../../src/support/hlx-url-citations.js', {
      '../../src/controllers/llmo/llmo-source.js': {
        fetchLlmoSource: (...args) => fetch(...args),
      },
      '../../src/support/feature-flags-storage.js': {
        readFeatureFlagScopes: (...args) => flags(...args),
      },
      '../../src/support/brands-storage.js': {
        readPrimarySiteExecutionBinding: (...args) => binding(...args),
      },
      '../../src/support/serenity/serenity-active.js': {
        isSerenityActiveForBrand: (...args) => serenity(...args),
      },
      '../../src/support/access-control-util.js': {
        default: { fromContext: () => ({ hasAccess: (...args) => access(...args) }) },
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    flags = sandbox.stub().resolves({ orgRow: { flag_value: true } });
    binding = sandbox.stub().resolves({
      count: 1, brand: { id: BRAND_ID, status: 'active' },
    });
    serenity = sandbox.stub().resolves(false);
    access = sandbox.stub().resolves(true);
    const site = {
      getOrganizationId: () => ORG_ID,
      getBaseURL: () => 'https://example.com',
      getConfig: () => ({ getLlmoConfig: () => ({ dataFolder: 'test-coffee' }) }),
    };
    context = {
      params: { spaceCatId: ORG_ID, brandId: BRAND_ID },
      data: {},
      log: { error: sandbox.stub(), info: sandbox.stub(), warn: sandbox.stub() },
      dataAccess: { Site: { findById: sandbox.stub().resolves(site) } },
    };
    filters = {
      siteId: SITE_ID,
      model: null,
      startDate: '2026-10-12',
      endDate: '2026-10-25',
      categoryUuidIds: [],
      categoryNames: [],
      regionCodesList: [],
    };
    files = {
      '/test-coffee/query-index.json': sheet([
        { path: '/test-coffee/brand-presence/brandpresence-chatgpt-w42-2026.json' },
        { path: '/test-coffee/brand-presence/brandpresence-all-w43-2026.json' },
      ]),
      '/test-coffee/brand-presence/brandpresence-chatgpt-w42-2026.json': {
        ':type': 'multi-sheet', all: sheet([row('2026-10-12'), row('2026-10-18')]),
      },
      '/test-coffee/brand-presence/brandpresence-all-w43-2026.json': {
        ':type': 'multi-sheet', all: sheet([row('2026-10-19')]),
      },
    };
    fetch = sandbox.stub().callsFake(async (ctx, url) => {
      const { pathname, searchParams, origin } = new URL(url);
      expect(origin).to.equal('https://main--project-elmo-ui-data--adobe.aem.live');
      expect(searchParams.get('offset')).to.equal('0');
      expect(ctx).to.equal(context);
      if (!files[pathname]) {
        throw new Error(`Unexpected source ${pathname}`);
      }
      return { data: files[pathname] };
    });
  });

  afterEach(() => sandbox.restore());

  it('refuses disabled enrollment even when a brand override is enabled', async () => {
    flags.resolves({ orgRow: null, brandRows: new Map([[BRAND_ID, { flag_value: true }]]) });
    await fails(404, 'not enabled');
    expect(binding.called).to.equal(false);
    expect(fetch.called).to.equal(false);
  });

  it('returns unavailable and logs a warning if enrollment cannot be read', async () => {
    flags.rejects(new Error('flag lookup unavailable'));
    await fails(503, 'enrollment is unavailable');
    expect(context.log.warn.calledOnce).to.equal(true);
    expect(binding.called).to.equal(false);
    expect(fetch.called).to.equal(false);
  });

  it('counts source occurrences per response and distinct prompts, across all platforms and weeks', async () => {
    const workbook = files['/test-coffee/brand-presence/brandpresence-chatgpt-w42-2026.json'];
    workbook.all = sheet([
      ...workbook.all.data,
      row('2026-10-18', { Region: 'DE' }),
      row('2026-10-18', { Prompt: 'Best espresso?' }),
    ]);
    const result = await run();
    expect(result.dataSource).to.equal('hlx');
    expect(result.totalCount).to.equal(1);
    expect(result.urls[0]).to.deep.include({
      url: owned, urlId: '', citations: 5, promptsCited: 3, agenticHits: null, referralHits: null,
    });
    expect(result.urls[0].weeklyCitations).to.deep.equal([
      { week: '2026-W42', value: 4 }, { week: '2026-W43', value: 1 },
    ]);
    expect(result.urls[0].weeklyPromptsCited).to.deep.equal([
      { week: '2026-W42', value: 3 }, { week: '2026-W43', value: 1 },
    ]);
    expect(result.urls[0].regions).to.deep.equal(['DE', 'US']);
    expect(fetch.callCount).to.equal(3);
  });

  it('accepts existing data-folder configurations with surrounding slashes', async () => {
    const site = await context.dataAccess.Site.findById();
    site.getConfig = () => ({ getLlmoConfig: () => ({ dataFolder: '/test-coffee/' }) });
    expect((await run()).urls[0].citations).to.equal(3);
  });

  it('filters exact dates, model, category and region before aggregating and paginating', async () => {
    Object.assign(filters, {
      model: 'chatgpt-free',
      startDate: '2026-10-13',
      endDate: '2026-10-17',
      categoryNames: ['Coffee'],
      regionCodesList: ['US'],
    });
    files['/test-coffee/brand-presence/brandpresence-chatgpt-w42-2026.json'].all = sheet([
      row('2026-10-12'),
      row('2026-10-18'),
      row('2026-10-14'),
      row('2026-10-14', { Region: 'DE' }),
      row('2026-10-14', { Category: 'Tea' }),
      row('2026-10-14', { Sources: 'https://www.example.com/Second' }),
    ]);
    files['/test-coffee/query-index.json'].data.push({
      path: '/test-coffee/brand-presence/brandpresence-all-w42-2026.json',
    });
    files['/test-coffee/query-index.json'].total += 1;
    files['/test-coffee/brand-presence/brandpresence-all-w42-2026.json'] = sheet([
      row('2026-10-14', { Sources: 'https://www.example.com/OtherModel' }),
    ]);
    const filtered = await run();
    expect(filtered.urls.map(({ url, citations }) => ({ url, citations }))).to.deep.equal([
      { url: owned, citations: 1 },
      { url: 'https://www.example.com/Second', citations: 1 },
    ]);
    const result = await run({ page: 1, pageSize: 1 });
    expect(result.totalCount).to.equal(2);
    expect(result.urls).to.have.length(1);
    expect(result.urls[0]).to.include({ url: 'https://www.example.com/Second', citations: 1 });
    expect(fetch.callCount).to.equal(4);
  });

  it('uses the established Topic and lowercase sources aliases before their legacy fields', async () => {
    filters.categoryNames = ['Tea'];
    files['/test-coffee/brand-presence/brandpresence-chatgpt-w42-2026.json'].all = sheet([
      row('2026-10-12', {
        Topic: 'Tea', Category: undefined, sources: owned, Sources: undefined,
      }),
      row('2026-10-12', { Topic: 'Tea', sources: 'https://www.example.com/Second' }),
      row('2026-10-12', { Topic: 'Coffee', Category: 'Tea' }),
    ]);
    expect((await run()).urls.map(({ url, citations }) => ({ url, citations }))).to.deep.equal([
      { url: owned, citations: 1 },
      { url: 'https://www.example.com/Second', citations: 1 },
    ]);
  });

  it('does not interpret the paid-ChatGPT all filename as an all-model aggregate', async () => {
    filters.model = 'chatgpt-paid';
    const result = await run();
    expect(result.urls[0].citations).to.equal(1);
    expect(fetch.callCount).to.equal(2);
    filters.model = 'google-ai-overview';
    files['/test-coffee/query-index.json'] = sheet([
      { path: '/test-coffee/brand-presence/brandpresence-google-ai-overviews-w42-2026.json' },
    ]);
    files['/test-coffee/brand-presence/brandpresence-google-ai-overviews-w42-2026.json'] = {
      ':type': 'multi-sheet', all: sheet([row('2026-10-12')]),
    };
    expect((await run()).urls[0].citations).to.equal(1);
  });

  it('refuses mismatched and shared primary brands before any HLX I/O', async () => {
    context.params.brandId = '44444444-4444-4444-8444-444444444444';
    await fails(403, 'sole active primary brand');
    expect(fetch.called).to.equal(false);
    context.params.brandId = BRAND_ID.toUpperCase();
    expect((await run()).dataSource).to.equal('hlx');
    fetch.resetHistory();
    binding.resolves({ count: 2, brand: null });
    await fails(403, 'sole active primary brand');
    expect(fetch.called).to.equal(false);
  });

  it('never sends a PG-migrated site or Serenity brand into HLX', async () => {
    filters.siteId = '9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3';
    await fails(400, 'PostgreSQL-migrated');
    filters.siteId = SITE_ID;
    serenity.resolves(true);
    await fails(400, 'Serenity brands');
    expect(serenity.lastCall.args[4]).to.include({ failClosed: true, bypassCache: true });
    expect(fetch.called).to.equal(false);
  });

  it('rejects all-brand selectors instead of inferring a primary brand', async () => {
    context.params.brandId = 'all';
    await fails(400, 'concrete brand UUID');
    expect(binding.called).to.equal(false);
    expect(fetch.called).to.equal(false);
  });

  it('enforces native site authorization before fetching a workbook', async () => {
    access.resolves(false);
    await fails(403, 'forbidden');
    expect(flags.called).to.equal(false);
    expect(binding.called).to.equal(false);
    const site = await context.dataAccess.Site.findById();
    expect(access.firstCall.args).to.deep.equal([site, '', 'LLMO']);
    access.rejects(Object.assign(new Error('wrong product'), { name: 'UnauthorizedProductError' }));
    await fails(403, 'forbidden');
    access.rejects(Object.assign(new Error('not entitled'), { name: 'EntitlementDenialError' }));
    await fails(403, 'forbidden');
    expect(fetch.called).to.equal(false);
  });

  it('refuses missing and foreign sites before reading flags or bindings', async () => {
    const site = await context.dataAccess.Site.findById();
    site.getOrganizationId = () => '44444444-4444-4444-8444-444444444444';
    await fails(403, 'forbidden');
    context.dataAccess.Site.findById.resolves(null);
    await fails(403, 'forbidden');
    expect(access.called).to.equal(false);
    expect(flags.called).to.equal(false);
    expect(binding.called).to.equal(false);
    expect(fetch.called).to.equal(false);
  });

  it('rejects root-domain and folder configuration violations before HLX reads', async () => {
    const site = await context.dataAccess.Site.findById();
    site.getBaseURL = () => 'https://example.com/coffee';
    await fails(400, 'root-domain');
    site.getBaseURL = () => 'https://example.com';
    site.getConfig = () => ({ getLlmoConfig: () => ({ dataFolder: '../foreign' }) });
    await fails(503, 'data folder');
    expect(fetch.called).to.equal(false);
  });

  it('retains a zero trend point when a published week has no citations for the URL', async () => {
    files['/test-coffee/brand-presence/brandpresence-all-w43-2026.json'].all = sheet([
      row('2026-10-19', { Sources: 'https://competitor.example/coffee' }),
    ]);
    const result = await run();
    expect(result.urls[0].weeklyCitations).to.deep.equal([
      { week: '2026-W42', value: 2 }, { week: '2026-W43', value: 0 },
    ]);
  });

  it('distinguishes confirmed empty data from missing, malformed and incomplete publications', async () => {
    files['/test-coffee/query-index.json'] = sheet([]);
    expect((await run()).urls).to.deep.equal([]);
    files['/test-coffee/query-index.json'] = {};
    await fails(502, 'malformed');
    files['/test-coffee/query-index.json'] = { ...sheet([]), total: 1 };
    await fails(502, 'Incomplete');
    fetch.resolves({ noData: true });
    await fails(503, 'not published');
  });

  it('rejects native daily publications instead of returning an empty successful result', async () => {
    files['/test-coffee/query-index.json'] = sheet([
      { path: '/test-coffee/brand-presence/w42/brandpresence-chatgpt-w42-2026-121026.json' },
    ]);
    await fails(502, 'Unsupported HLX citation workbook path');
    expect(fetch.callCount).to.equal(1);
  });

  it('ignores historical layouts and unselected or unrelated platforms before validating layout', async () => {
    filters.model = 'chatgpt-free';
    const index = files['/test-coffee/query-index.json'];
    index.data.push(
      { path: '/test-coffee/brand-presence/w1/brandpresence-chatgpt-w1-2026-010126.json' },
      { path: '/test-coffee/brand-presence/w1/brandpresence-chatgpt-2026-01-01.json' },
      { path: '/test-coffee/brand-presence/brandpresence-social-w42-2026.json' },
      { path: '/test-coffee/brand-presence/brandpresence-3rdparty-w42-2026.json' },
      { path: '/test-coffee/brand-presence/brandpresence-new-platform-w42-2026.json' },
      { path: '/test-coffee/brand-presence/w42/brandpresence-all-w42-2026-121026.json' },
    );
    index.total = index.data.length;
    expect((await run()).urls[0].citations).to.equal(2);
    expect(fetch.callCount).to.equal(2);
    filters.model = 'chatgpt-paid';
    await fails(502, 'Unsupported HLX citation workbook path');
  });

  it('rejects malformed source fields under either supported alias', async () => {
    const workbook = files['/test-coffee/brand-presence/brandpresence-chatgpt-w42-2026.json'];
    workbook.all = sheet([row('2026-10-12', { sources: 42 })]);
    await fails(502, 'Malformed HLX citation execution');
    workbook.all = sheet([row('2026-10-12', { Sources: 42 })]);
    await fails(502, 'Malformed HLX citation execution');
  });

  it('maps malformed JSON from the real source parser to a malformed-upstream error', async () => {
    const transport = sandbox.stub().resolves(new Response('not json', { status: 200 }));
    ({ fetchLlmoSource: fetch } = await esmock('../../src/controllers/llmo/llmo-source.js', {
      '@adobe-aem-sites/spacecat-shared-utils': { tracingFetch: transport },
    }));
    context.env = { LLMO_HLX_API_KEY: 'unit-test-key' };
    await fails(502, 'Malformed HLX citation JSON');
    expect(transport.calledOnce).to.equal(true);
  });

  it('requires an initial complete sheet within the row-volume limit', async () => {
    const index = sheet(Array(100000).fill({ path: '/test-coffee/other.json' }));
    files['/test-coffee/query-index.json'] = index;
    expect((await run()).urls).to.deep.equal([]);
    index.offset = 1;
    await fails(502, 'Incomplete');
    index.offset = 0;
    index.data.push({ path: '/test-coffee/other.json' });
    index.total += 1;
    await fails(502, 'Incomplete');
  });

  it('allows 40 selected workbooks and refuses 41 before fetching their contents', async () => {
    filters.endDate = '2026-11-22';
    const platforms = ['chatgpt', 'all', 'perplexity', 'gemini', 'google-ai-overviews', 'copilot', 'ai-mode'];
    const entries = Array.from({ length: 41 }, (_, i) => ({
      path: `/test-coffee/brand-presence/brandpresence-${platforms[i % 7]}-w${42 + Math.floor(i / 7)}-2026.json`,
    }));
    entries.slice(0, 40).forEach(({ path }) => {
      files[path] = sheet([]);
    });
    const index = sheet(entries.slice(0, 40));
    files['/test-coffee/query-index.json'] = index;
    expect((await run()).urls).to.deep.equal([]);
    expect(fetch.callCount).to.equal(41);
    fetch.resetHistory();
    index.data.push(entries[40]);
    index.total += 1;
    await fails(400, '40 workbooks');
    expect(fetch.callCount).to.equal(1);
  });

  it('rejects an in-window execution assigned to the wrong weekly workbook', async () => {
    files['/test-coffee/brand-presence/brandpresence-chatgpt-w42-2026.json'].all = sheet([
      row('2026-10-19'),
    ]);
    await fails(502, 'does not match its weekly workbook');
  });

  it('allows 56 inclusive days and rejects 57 before fetching HLX', async () => {
    filters.endDate = '2026-12-06';
    expect((await run()).urls[0].citations).to.equal(3);
    fetch.resetHistory();
    filters.endDate = '2026-12-07';
    await fails(400, 'at most 56 days');
    expect(fetch.called).to.equal(false);
  });

  it('does not return partial aggregates when a selected weekly file fails', async () => {
    fetch.onThirdCall().rejects(new Error('upstream unavailable'));
    let caught;
    try {
      await run();
    } catch (error) {
      caught = error;
    }
    expect(caught?.message).to.equal('upstream unavailable');
  });

  it('rejects unsupported filters and invalid dates rather than silently ignoring them', async () => {
    filters.categoryUuidIds = [BRAND_ID];
    await fails(400, 'category UUIDs');
    filters.categoryUuidIds = [];
    context.data.agentTypes = 'Chatbots';
    await fails(400, 'traffic or subpath');
    context.data = {};
    filters.model = 'mistral';
    await fails(400, 'no supported HLX');
    filters.model = null;
    filters.startDate = '2026-02-01';
    filters.endDate = '2026-02-30';
    await fails(400, 'valid date range');
    expect(fetch.called).to.equal(false);
  });
});
