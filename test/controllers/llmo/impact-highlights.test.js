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

import { gzipSync } from 'zlib';
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';
import { GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';

use(sinonChai);

const SITE_ID = '9ae8877a-bbf3-407d-9adb-d6a72ce3c5e3';
const BRAND_ID = '0f8c2b1e-3c4d-4e5f-8a9b-1c2d3e4f5a6b';
const IMS_ORG = '0123456789ABCDEF01234567@AdobeOrg';
const BUCKET = 'drs-v2-main-results';
const PREFIX = `impact-highlights/v1/${IMS_ORG}/${BRAND_ID}/${SITE_ID}/`;
// 2026-10-14 is in ISO week 2026-W42.
const NOW = new Date('2026-10-14T12:00:00Z');

const CARD = {
  basis: 'observed',
  title: 'Title',
  summary: 'Summary',
  deployment_date: '2026-10-01',
  opportunity_ids: ['o1'],
  measured_opportunity_ids: ['o1'],
  measured_paths: ['/a'],
  page_reads: [{ route: 'r', params: { urlPathSearch: '/a' } }],
};
const EVALUATED = [
  { deployment_date: '2026-10-01', outcome: 'claimed' },
  { deployment_date: '2026-10-03', outcome: 'declined_weak_evidence' },
];

const manifest = (overrides = {}) => ({
  schema_version: 1,
  run_week: '2026-W42',
  generated_at: '2026-10-13T09:12:00Z',
  brand_id: BRAND_ID,
  status: 'ok',
  card_count: 1,
  locales_written: ['en_us', 'ja_jp'],
  locales_failed: [],
  notes: [],
  ...overrides,
});

const artifact = (overrides = {}) => ({
  schema_version: 1,
  generated_at: '2026-10-13T09:12:00Z',
  site_id: SITE_ID,
  brand_id: BRAND_ID,
  locale: 'en_us',
  evaluated_dates: EVALUATED,
  cards: [CARD],
  ...overrides,
});

// Card B (LLMO-8438), as DRS writes it from schema version 2; siblings differ only in
// `result.summary`.
const externalEvent = (summary = 'GPT 6 became the default model in ChatGPT.') => ({
  identity: `idv1:${'a'.repeat(64)}`,
  identity_version: 1,
  event_key: 'point-release-event|2026-10-09|GPT 6 default in ChatGPT',
  event: {
    source: 'release-event',
    site_id: 'all',
    org_id: 'all',
    section: 'referral-traffic-chart',
    start: '2026-10-09',
    end: 'none',
    message: 'GPT 6 default in ChatGPT',
  },
  weeks: { before_week: '2026-09-28' },
  result: {
    eventKey: 'point-release-event|2026-10-09|GPT 6 default in ChatGPT',
    assessment: 'uncertain',
    summary,
    confoundsChecked: true,
    evidence: [],
  },
  prompt_sha256: 'b'.repeat(64),
  prompt_upstream_sha: '384f6190',
  model: 'gpt-5.4',
});

// What the route serves of it: the fields the UI reads, without the producer's diagnostics.
const servedExternalEvent = (summary) => {
  const served = externalEvent(summary);
  ['weeks', 'prompt_sha256', 'prompt_upstream_sha', 'model'].forEach((key) => delete served[key]);
  return served;
};

const body = (bytes) => ({
  ContentLength: bytes.length, Body: { transformToByteArray: async () => bytes },
});
const notFoundError = () => Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
// What the cross-account grant really answers for a missing key: its s3:ListBucket is
// conditioned on s3:prefix, which a GetObject does not carry, so S3 says 403, not 404.
const accessDenied = () => Object.assign(new Error('Access Denied'), {
  name: 'AccessDenied', $metadata: { httpStatusCode: 403 },
});

describe('handleImpactHighlights', () => {
  let handleImpactHighlights;
  let authorizeExplicitBrand;
  let emitMetric;
  let objects;
  let folders;
  let send;
  let listFake;
  let context;
  let site;
  let sandbox;

  const metrics = (name) => emitMetric.getCalls().map((c) => c.args[0])
    .filter((m) => m.name === name).map((m) => m.dimensions);
  const outcome = () => {
    const recorded = metrics('ImpactHighlightsRequest');
    expect(recorded).to.have.length(1);
    return recorded[0].Outcome;
  };
  const freshness = () => metrics('ImpactHighlightsServed').map((d) => d.Freshness);

  before(async () => {
    // The mocks forward to whatever stubs the current test's sandbox created.
    ({ handleImpactHighlights } = await esmock('../../../src/controllers/llmo/impact-highlights.js', {
      '../../../src/controllers/llmo/brand-claims.js': {
        authorizeExplicitBrand: (...args) => authorizeExplicitBrand(...args),
      },
      '../../../src/support/metrics-emf.js': {
        emitMetric: (...args) => emitMetric(...args),
        resolveEnvironment: () => 'dev',
      },
    }));
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    authorizeExplicitBrand = sandbox.stub().resolves({ denied: null, brand: { id: BRAND_ID } });
    emitMetric = sandbox.stub();
    objects = {};
    folders = [];
    listFake = async ({ input: { Prefix } }) => {
      if (Prefix === PREFIX) {
        return { CommonPrefixes: folders.map((w) => ({ Prefix: `${PREFIX}${w}/` })) };
      }
      const keys = Object.keys(objects)
        .filter((k) => k.startsWith(Prefix) && !k.slice(Prefix.length).includes('/'));
      return { Contents: keys.map((Key) => ({ Key })) };
    };
    send = sandbox.stub().callsFake(async (cmd) => {
      if (cmd instanceof ListObjectsV2Command) {
        return listFake(cmd);
      }
      if (cmd instanceof GetObjectCommand) {
        if (cmd.input.Key in objects) {
          return body(objects[cmd.input.Key]);
        }
        throw accessDenied();
      }
      throw new Error('unexpected command');
    });
    site = { getId: () => SITE_ID, getOrganizationId: () => 'org-1' };
    context = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: { DRS_RESULTS_BUCKET: BUCKET },
      s3: { s3Client: { send } },
      dataAccess: {
        Organization: { findById: sandbox.stub().resolves({ getImsOrgId: () => IMS_ORG }) },
      },
      data: { brandId: BRAND_ID },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  const putWeek = (week, {
    man = manifest({ run_week: week }), en = artifact(), siblings = {},
  } = {}) => {
    folders.push(week);
    if (man) {
      objects[`${PREFIX}${week}/manifest.json`] = Buffer.from(JSON.stringify(man));
    }
    if (en) {
      objects[`${PREFIX}${week}/highlights.json.gz`] = gzipSync(JSON.stringify(en));
    }
    for (const [locale, value] of Object.entries(siblings)) {
      objects[`${PREFIX}${week}/highlights.${locale}.json.gz`] = gzipSync(JSON.stringify(value));
    }
  };

  const call = async () => {
    const res = await handleImpactHighlights(context, site, NOW);
    return { res, json: await res.json() };
  };

  describe('input validation', () => {
    [
      ['missing brandId', {}, 'brandId is required'],
      ['non-UUID brandId', { brandId: '../x' }, 'brandId is required'],
      ['malformed locale', { brandId: BRAND_ID, locale: 'ja-JP' }, 'Invalid locale'],
      ['traversal locale', { brandId: BRAND_ID, locale: '../a' }, 'Invalid locale'],
      ['malformed week', { brandId: BRAND_ID, week: '2026-W9' }, 'Invalid week'],
      ['non-string week', { brandId: BRAND_ID, week: ['2026-W42'] }, 'Invalid week'],
      ['week 00', { brandId: BRAND_ID, week: '2026-W00' }, 'Invalid week'],
      ['week 54', { brandId: BRAND_ID, week: '2026-W54' }, 'Invalid week'],
      ['week 53 of a 52-week year', { brandId: BRAND_ID, week: '2025-W53' }, 'Invalid week'],
      ['non-string locale', { brandId: BRAND_ID, locale: ['ja_jp', 'fr_fr'] }, 'Invalid locale'],
      ['upper-case locale', { brandId: BRAND_ID, locale: 'JA_JP' }, 'Invalid locale'],
      ['upper-case redirected locale', { brandId: BRAND_ID, locale: 'FR_CA' }, 'Invalid locale'],
    ].forEach(([name, data, message]) => {
      it(`rejects ${name} before any S3 or brand lookup`, async () => {
        context.data = data;
        const { res, json } = await call();
        expect(res.status).to.equal(400);
        expect(json.message).to.include(message);
        expect(send).not.to.have.been.called;
        expect(authorizeExplicitBrand).not.to.have.been.called;
      });
    });
  });

  it('returns 503 when DRS_RESULTS_BUCKET is not configured, after authorizing', async () => {
    context.env = {};
    const { res } = await call();
    expect(res.status).to.equal(503);
    expect(authorizeExplicitBrand).to.have.been.calledOnce;
    expect(send).not.to.have.been.called;
    expect(context.log.warn).to.have.been.calledWithMatch(/not configured/);
    expect(outcome()).to.equal('unconfigured');
  });

  it('does not reveal the storage configuration to an unauthorized caller', async () => {
    context.env = {};
    const denied = { status: 404, json: async () => ({ message: 'Brand not found' }) };
    authorizeExplicitBrand.resolves({ denied, brand: null });
    const res = await handleImpactHighlights(context, site, NOW);
    expect(res).to.equal(denied);
  });

  it('returns the brand authorizer response (404/403/503) unchanged', async () => {
    const denied = { status: 403, json: async () => ({ message: 'nope' }) };
    authorizeExplicitBrand.resolves({ denied, brand: null });
    const res = await handleImpactHighlights(context, site, NOW);
    expect(res).to.equal(denied);
    expect(authorizeExplicitBrand).to.have.been.calledWith(context, site, BRAND_ID, 'Impact highlights');
    expect(send).not.to.have.been.called;
  });

  it('lowercases the brandId before authorizing and keying', async () => {
    putWeek('2026-W42');
    context.data = { brandId: BRAND_ID.toUpperCase() };
    const { res, json } = await call();
    expect(res.status).to.equal(200);
    expect(json.brand_id).to.equal(BRAND_ID);
    expect(authorizeExplicitBrand.firstCall.args[2]).to.equal(BRAND_ID);
  });

  it('reads an empty locale as English', async () => {
    putWeek('2026-W42');
    context.data = { brandId: BRAND_ID, locale: '' };
    const { res, json } = await call();
    expect(res.status).to.equal(200);
    expect([json.requested_locale, json.served_locale]).to.deep.equal(['en_us', 'en_us']);
  });

  it('returns 500 when the organization lookup throws', async () => {
    context.dataAccess.Organization.findById.rejects(new Error('db down'));
    const { res, json } = await call();
    expect(res.status).to.equal(500);
    expect(json.message).to.equal('Failed to load impact highlights');
    expect(send).not.to.have.been.called;
    expect(outcome()).to.equal('error');
  });

  it('returns 500 when the site organization has no IMS org', async () => {
    context.dataAccess.Organization.findById.resolves(null);
    const { res } = await call();
    expect(res.status).to.equal(500);
    expect(outcome()).to.equal('error');
  });

  it('serves the newest week that has a manifest, skipping an interrupted run', async () => {
    putWeek('2026-W41');
    putWeek('2026-W42', { man: null }); // English written, manifest never landed
    const { res, json } = await call();
    expect(res.status).to.equal(200);
    expect(res.headers.get('cache-control')).to.equal('private, max-age=7200');
    expect(json).to.deep.equal({
      schema_version: 1,
      status: 'ok',
      run_week: '2026-W41',
      generated_at: '2026-10-13T09:12:00Z',
      weeks_behind: 1,
      brand_id: BRAND_ID,
      requested_locale: 'en_us',
      served_locale: 'en_us',
      evaluated_dates: EVALUATED,
      cards: [CARD],
    });
    const listCmd = send.getCalls().map((c) => c.args[0])
      .find((c) => c instanceof ListObjectsV2Command);
    expect(listCmd.input).to.include({ Bucket: BUCKET, Prefix: PREFIX, Delimiter: '/' });
    expect(outcome()).to.equal('served');
    expect(freshness()).to.deep.equal(['fresh']);
  });

  it('follows ListObjectsV2 pagination and ignores non-week folders', async () => {
    putWeek('2026-W40');
    objects[`${PREFIX}2026-W42/manifest.json`] = Buffer.from(JSON.stringify(manifest()));
    objects[`${PREFIX}2026-W42/highlights.json.gz`] = gzipSync(JSON.stringify(artifact()));
    send.withArgs(sinon.match.instanceOf(ListObjectsV2Command)).callsFake(async (cmd) => {
      if (cmd.input.Prefix !== PREFIX) {
        return listFake(cmd);
      }
      return cmd.input.ContinuationToken
        ? { CommonPrefixes: [{ Prefix: `${PREFIX}2026-W42/` }, { Prefix: `${PREFIX}junk/` }] }
        : {
          CommonPrefixes: [{ Prefix: `${PREFIX}2026-W40/` }],
          IsTruncated: true,
          NextContinuationToken: 't',
        };
    });
    const { json } = await call();
    expect(json.run_week).to.equal('2026-W42');
    expect(json.weeks_behind).to.equal(0);
  });

  it('returns 400 when the request has no query at all', async () => {
    context.data = undefined;
    const { res } = await call();
    expect(res.status).to.equal(400);
  });

  it('returns 404 when the brand has no week folders', async () => {
    send.withArgs(sinon.match.instanceOf(ListObjectsV2Command)).resolves({});
    const { res } = await call();
    expect(res.status).to.equal(404);
  });

  it('returns 404 when no week of this brand has a manifest', async () => {
    putWeek('2026-W42', { man: null });
    const { res } = await call();
    expect(res.status).to.equal(404);
    expect(outcome()).to.equal('not_found');
  });

  it('serves a manifest found in the 4th-newest folder and never probes the 5th', async () => {
    putWeek('2026-W38');
    putWeek('2026-W39');
    ['2026-W40', '2026-W41', '2026-W42'].forEach((w) => putWeek(w, { man: null }));
    const { json } = await call();
    expect(json.run_week).to.equal('2026-W39');
    const listed = send.getCalls().map((c) => c.args[0])
      .filter((c) => c instanceof ListObjectsV2Command).map((c) => c.input.Prefix);
    expect(listed).not.to.include(`${PREFIX}2026-W38/`);
  });

  it('ignores week folders that name no ISO week', async () => {
    putWeek('2026-W41');
    putWeek('2026-W99', { man: manifest({ run_week: '2026-W99' }) });
    putWeek('2026-W00', { man: manifest({ run_week: '2026-W00' }) });
    const { res, json } = await call();
    expect(res.status).to.equal(200);
    expect(json.run_week).to.equal('2026-W41');
  });

  [
    ['unparseable', Buffer.from('{not json')],
    ['null', Buffer.from('null')],
    ['an array', Buffer.from('[]')],
  ].forEach(([name, bytes]) => {
    it(`skips a week whose manifest is ${name}`, async () => {
      putWeek('2026-W41');
      putWeek('2026-W42');
      objects[`${PREFIX}2026-W42/manifest.json`] = bytes;
      const { res, json } = await call();
      expect(res.status).to.equal(200);
      expect(json.run_week).to.equal('2026-W41');
      expect(context.log.warn).to.have.been.calledWithMatch(/skipping .*2026-W42/);
    });
  });

  it('bounds how many manifest-less week folders it probes', async () => {
    ['2026-W39', '2026-W40', '2026-W41', '2026-W42'].forEach((w) => putWeek(w, { man: null }));
    putWeek('2026-W38'); // the 5th-newest folder: one more probe would serve it
    const { res } = await call();
    expect(res.status).to.equal(404);
  });

  it('accepts week 53 of a 53-week year', async () => {
    context.data = { brandId: BRAND_ID, week: '2026-W53' };
    const { res } = await call();
    expect(res.status).to.equal(404);
  });

  it('serves an explicit week without listing weeks, and 404s when it has no manifest', async () => {
    putWeek('2026-W40');
    putWeek('2026-W42');
    context.data = { brandId: BRAND_ID, week: '2026-W40' };
    const { json } = await call();
    expect(json.run_week).to.equal('2026-W40');
    expect(json.weeks_behind).to.equal(2);
    context.data = { brandId: BRAND_ID, week: '2026-W39' };
    const { res } = await call();
    expect(res.status).to.equal(404);
    expect(send.getCalls().some((c) => c.args[0] instanceof ListObjectsV2Command
      && c.args[0].input.Prefix === PREFIX)).to.equal(false);
  });

  it('serves the localized sibling when it exists', async () => {
    const ja = artifact({ locale: 'ja_jp', cards: [{ ...CARD, title: 'タイトル' }] });
    putWeek('2026-W42', { siblings: { ja_jp: ja } });
    context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
    const { json } = await call();
    expect(json.requested_locale).to.equal('ja_jp');
    expect(json.served_locale).to.equal('ja_jp');
    expect(json.cards[0].title).to.equal('タイトル');
    expect(outcome()).to.equal('served');
  });

  it("applies the UI's locale redirects at the serve boundary", async () => {
    putWeek('2026-W42', {
      man: manifest({ locales_written: ['en_us', 'fr_fr', 'es_es'] }),
      siblings: { fr_fr: artifact({ locale: 'fr_fr' }), es_es: artifact({ locale: 'es_es' }) },
    });
    context.data = { brandId: BRAND_ID, locale: 'fr_ca' };
    const { json } = await call();
    expect(json.requested_locale).to.equal('fr_fr');
    expect(json.served_locale).to.equal('fr_fr');
    // es_419 fails the locale shape check, so the redirect must be applied before it.
    context.data = { brandId: BRAND_ID, locale: 'es_419' };
    const { json: es } = await call();
    expect([es.requested_locale, es.served_locale]).to.deep.equal(['es_es', 'es_es']);
  });

  it('does not treat inherited object keys as locale redirects', async () => {
    context.data = { brandId: BRAND_ID, locale: '__proto__' };
    const { res } = await call();
    expect(res.status).to.equal(400);
  });

  it('serves a sibling only if the manifest lists it as written by this run', async () => {
    // A leftover ja_jp file from an earlier run of the week; this run failed ja_jp.
    putWeek('2026-W42', {
      man: manifest({ status: 'partial', locales_written: ['en_us'], locales_failed: ['ja_jp'] }),
      siblings: { ja_jp: artifact({ locale: 'ja_jp' }) },
    });
    context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
    const { json } = await call();
    expect(json.served_locale).to.equal('en_us');
    expect(outcome()).to.equal('locale_fallback');
  });

  it('skips a week whose manifest has an unsupported schema_version', async () => {
    putWeek('2026-W41');
    putWeek('2026-W42', { man: manifest({ schema_version: 3 }) });
    const { json } = await call();
    expect(json.run_week).to.equal('2026-W41');
    expect(json.schema_version).to.equal(1);
    expect(context.log.warn).to.have.been.calledWithMatch(/unsupported schema_version 3/);
  });

  describe('schema version 2 (Card B)', () => {
    const v2 = (overrides = {}) => manifest({ schema_version: 2, ...overrides });
    const artifactV2 = (overrides = {}) => artifact({ schema_version: 2, ...overrides });

    it('serves a schema_version 2 run without external_event like a version 1 one', async () => {
      putWeek('2026-W41');
      putWeek('2026-W42', { man: v2(), en: artifactV2() });
      const { json } = await call();
      expect(json.run_week).to.equal('2026-W42');
      expect(json.schema_version).to.equal(2);
      expect(json.cards).to.deep.equal([CARD]);
      expect(json).not.to.have.property('external_event');
      expect(context.log.info).to.have.been.calledWithMatch(/, card B no$/);
    });

    it('serves Card A when Card B was declined (deployment in the manifest, no external_event)', async () => {
      putWeek('2026-W42', {
        man: v2({ external_event_deployment: 'gpt-5.4-2026-08-01', notes: ['external_event: declined'] }),
        en: artifactV2(),
      });
      const { res, json } = await call();
      expect(res.status).to.equal(200);
      expect(json.status).to.equal('ok');
      expect(json.cards).to.deep.equal([CARD]);
      expect(json).not.to.have.property('external_event');
      expect(json).not.to.have.property('notes');
    });

    it('serves external_event without the producer diagnostics', async () => {
      putWeek('2026-W42', { man: v2(), en: artifactV2({ external_event: externalEvent() }) });
      const { json } = await call();
      expect(json.external_event).to.deep.equal(servedExternalEvent());
      expect(json.external_event).to.have.all.keys('identity', 'identity_version', 'event_key', 'event', 'result');
      expect(json.cards).to.deep.equal([CARD]);
      expect(context.log.info).to.have.been.calledWithMatch(/, card B yes$/);
    });

    it('serves only the external_event fields the UI reads, and result whole', async () => {
      const stored = externalEvent();
      stored.unknown = 'x';
      stored.event = { ...stored.event, tooltip: 'Rolled out to all users', unknown: 'x' };
      stored.result = { ...stored.result, unknown: 'kept' };
      putWeek('2026-W42', { man: v2(), en: artifactV2({ external_event: stored }) });
      const { json } = await call();
      const expected = servedExternalEvent();
      expect(json.external_event).to.deep.equal({
        ...expected,
        event: { ...expected.event, tooltip: 'Rolled out to all users' },
        result: { ...expected.result, unknown: 'kept' },
      });
    });

    it('ignores external_event in a schema_version 1 run', async () => {
      putWeek('2026-W42', { en: artifact({ external_event: externalEvent() }) });
      const { json } = await call();
      expect(json.schema_version).to.equal(1);
      expect(json).not.to.have.property('external_event');
    });

    it("serves the sibling's localized external_event", async () => {
      putWeek('2026-W42', {
        man: v2(),
        en: artifactV2({ external_event: externalEvent() }),
        siblings: { ja_jp: artifactV2({ locale: 'ja_jp', external_event: externalEvent('要約') }) },
      });
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.served_locale).to.equal('ja_jp');
      expect(json.external_event).to.deep.equal(servedExternalEvent('要約'));
    });

    it("applies the locale redirects to a sibling's external_event", async () => {
      putWeek('2026-W42', {
        man: v2({ locales_written: ['en_us', 'fr_fr'] }),
        en: artifactV2({ external_event: externalEvent() }),
        siblings: { fr_fr: artifactV2({ locale: 'fr_fr', external_event: externalEvent('Résumé') }) },
      });
      context.data = { brandId: BRAND_ID, locale: 'fr_ca' };
      const { json } = await call();
      expect([json.requested_locale, json.served_locale]).to.deep.equal(['fr_fr', 'fr_fr']);
      expect(json.external_event.result.summary).to.equal('Résumé');
    });

    it('serves English Card B as a fallback for a leftover sibling not in locales_written', async () => {
      putWeek('2026-W42', {
        man: v2({ locales_written: ['en_us'] }),
        en: artifactV2({ external_event: externalEvent() }),
        siblings: { ja_jp: artifactV2({ locale: 'ja_jp', external_event: externalEvent('古い要約') }) },
      });
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.served_locale).to.equal('en_us');
      expect(json.external_event).to.deep.equal(servedExternalEvent());
      expect(outcome()).to.equal('locale_fallback');
    });

    it('serves Card B of a stale run, flagged stale', async () => {
      putWeek('2026-W39', {
        man: v2({ run_week: '2026-W39' }),
        en: artifactV2({ external_event: externalEvent() }),
      });
      const { json } = await call();
      expect(json.weeks_behind).to.equal(3);
      expect(json.external_event).to.deep.equal(servedExternalEvent());
      expect(outcome()).to.equal('stale');
    });

    it('returns 500 for a mis-filed artifact even when it carries Card B', async () => {
      putWeek('2026-W42', {
        man: v2(),
        en: artifactV2({ site_id: '11111111-1111-4111-8111-111111111111', external_event: externalEvent() }),
      });
      const { res, json } = await call();
      expect(res.status).to.equal(500);
      expect(json).not.to.have.property('external_event');
    });

    [
      ['external_event_locales_failed', { external_event_locales_failed: ['ja_jp'] }],
      ['an empty external_event_locales_failed', { external_event_locales_failed: [] }],
      ['external_event_deployment', { external_event_deployment: 'gpt-5.4-2026-08-01' }],
    ].forEach(([name, extra]) => {
      it(`tolerates a manifest with ${name}`, async () => {
        putWeek('2026-W41');
        putWeek('2026-W42', {
          man: v2(extra),
          en: artifactV2({ external_event: externalEvent() }),
          siblings: { ja_jp: artifactV2({ locale: 'ja_jp' }) },
        });
        context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
        const { res, json } = await call();
        expect(res.status).to.equal(200);
        expect(json.run_week).to.equal('2026-W42');
        expect(json.served_locale).to.equal('ja_jp');
        Object.keys(extra).forEach((key) => expect(json).not.to.have.property(key));
        expect(json).not.to.have.property('external_event');
      });
    });

    it('serves a written sibling as-is when only its Card B summary failed to translate', async () => {
      // English carries Card B; ja_jp shipped Card A without it (external_event_locales_failed).
      putWeek('2026-W42', {
        man: v2({ external_event_locales_failed: ['ja_jp'] }),
        en: artifactV2({ external_event: externalEvent() }),
        siblings: { ja_jp: artifactV2({ locale: 'ja_jp', cards: [{ ...CARD, title: 'タイトル' }] }) },
      });
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.served_locale).to.equal('ja_jp');
      expect(json.cards[0].title).to.equal('タイトル');
      expect(json).not.to.have.property('external_event');
      expect(outcome()).to.equal('served');
    });

    it('serves a zero-card sibling without Card B when only its summary failed to translate', async () => {
      putWeek('2026-W42', {
        man: v2({ status: 'empty', card_count: 0, external_event_locales_failed: ['ja_jp'] }),
        en: artifactV2({ cards: [], external_event: externalEvent() }),
        siblings: { ja_jp: artifactV2({ locale: 'ja_jp', cards: [] }) },
      });
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.served_locale).to.equal('ja_jp');
      expect(json.cards).to.deep.equal([]);
      expect(json).not.to.have.property('external_event');
    });

    [
      ['a string', 'x'],
      ['null', null],
      ['an array', []],
      ['an empty object', {}],
      ['an empty identity', { ...externalEvent(), identity: '' }],
      ['an event that is not an object', { ...externalEvent(), event: 'x' }],
      ['a missing result', { ...externalEvent(), result: undefined }],
      ['a result that is an array', { ...externalEvent(), result: [] }],
    ].forEach(([name, value]) => {
      it(`ignores an external_event that is ${name}`, async () => {
        putWeek('2026-W42', { man: v2(), en: artifactV2({ external_event: value }) });
        const { res, json } = await call();
        expect(res.status).to.equal(200);
        expect(json).not.to.have.property('external_event');
      });
    });

    // DRS writes every sibling of a zero-card run, so English is served for another
    // locale only when a listed sibling cannot be read.
    it('serves the requested locale without Card B when a zero-card run has no readable sibling', async () => {
      putWeek('2026-W42', {
        man: v2({ status: 'empty', card_count: 0 }),
        en: artifactV2({ cards: [], external_event: externalEvent() }),
      });
      objects[`${PREFIX}2026-W42/highlights.ja_jp.json.gz`] = Buffer.from('not gzip');
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.cards).to.deep.equal([]);
      expect([json.requested_locale, json.served_locale]).to.deep.equal(['ja_jp', 'ja_jp']);
      expect(json).not.to.have.property('external_event');
      expect(outcome()).to.equal('served');
    });

    it('serves English with Card B as a fallback when a run with cards has no readable sibling', async () => {
      putWeek('2026-W42', {
        man: v2(),
        en: artifactV2({ external_event: externalEvent() }),
      });
      objects[`${PREFIX}2026-W42/highlights.ja_jp.json.gz`] = Buffer.from('not gzip');
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.served_locale).to.equal('en_us');
      expect(json.external_event).to.deep.equal(servedExternalEvent());
      expect(outcome()).to.equal('locale_fallback');
    });

    it('serves Card B of a zero-card run to an English request', async () => {
      putWeek('2026-W42', {
        man: v2({ status: 'empty', card_count: 0 }),
        en: artifactV2({ cards: [], external_event: externalEvent() }),
      });
      const { json } = await call();
      expect(json.served_locale).to.equal('en_us');
      expect(json.external_event).to.deep.equal(servedExternalEvent());
      expect(outcome()).to.equal('served');
    });

    it('serves the sibling of a run with no cards but an external_event', async () => {
      putWeek('2026-W42', {
        man: v2({ status: 'empty', card_count: 0 }),
        en: artifactV2({ cards: [], external_event: externalEvent() }),
        siblings: {
          ja_jp: artifactV2({ locale: 'ja_jp', cards: [], external_event: externalEvent('要約') }),
        },
      });
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.served_locale).to.equal('ja_jp');
      expect(json.external_event.result.summary).to.equal('要約');
      expect(outcome()).to.equal('served');
    });
  });

  it('follows pagination of a week folder listing', async () => {
    putWeek('2026-W42', { siblings: { ja_jp: artifact({ locale: 'ja_jp' }) } });
    const folder = `${PREFIX}2026-W42/`;
    send.withArgs(sinon.match.instanceOf(ListObjectsV2Command)).callsFake(async (cmd) => {
      if (cmd.input.Prefix !== folder) {
        return listFake(cmd);
      }
      const { Contents } = await listFake(cmd);
      return cmd.input.ContinuationToken
        ? { Contents: Contents.slice(1) }
        : { Contents: Contents.slice(0, 1), IsTruncated: true, NextContinuationToken: 't' };
    });
    context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
    const { json } = await call();
    expect(json.served_locale).to.equal('ja_jp');
  });

  it('treats a folder listing without Contents or a manifest without locales_written as empty', async () => {
    putWeek('2026-W41', {
      man: manifest({ run_week: '2026-W41', locales_written: undefined }),
      siblings: { ja_jp: artifact({ locale: 'ja_jp' }) },
    });
    folders.push('2026-W42');
    send.withArgs(sinon.match.instanceOf(ListObjectsV2Command)).callsFake(async (cmd) => (
      cmd.input.Prefix === `${PREFIX}2026-W42/` ? {} : listFake(cmd)
    ));
    context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
    const { json } = await call();
    expect([json.run_week, json.served_locale]).to.deep.equal(['2026-W41', 'en_us']);
  });

  it('never GETs a key the listing did not show, since the grant answers it with 403', async () => {
    putWeek('2026-W41');
    putWeek('2026-W42', { man: null });
    context.data = { brandId: BRAND_ID, locale: 'ko_kr' };
    const { res } = await call();
    expect(res.status).to.equal(200);
    const gets = send.getCalls().map((c) => c.args[0])
      .filter((c) => c instanceof GetObjectCommand).map((c) => c.input.Key);
    expect(gets).to.deep.equal([
      `${PREFIX}2026-W41/manifest.json`,
      `${PREFIX}2026-W41/highlights.json.gz`,
    ]);
  });

  it('serves English with a differing served_locale when the sibling is missing', async () => {
    putWeek('2026-W42');
    context.data = { brandId: BRAND_ID, locale: 'ko_kr' };
    const { res, json } = await call();
    expect(res.status).to.equal(200);
    expect(json.requested_locale).to.equal('ko_kr');
    expect(json.served_locale).to.equal('en_us');
    expect(outcome()).to.equal('locale_fallback');
  });

  it('answers an empty run with 200 and the requested locale, since there is no prose', async () => {
    putWeek('2026-W42', {
      man: manifest({ status: 'empty', card_count: 0 }),
      en: artifact({ cards: [], evaluated_dates: [EVALUATED[1]] }),
    });
    context.data = { brandId: BRAND_ID, locale: 'ko_kr' };
    const { res, json } = await call();
    expect(res.status).to.equal(200);
    expect(json.status).to.equal('empty');
    expect(json.cards).to.deep.equal([]);
    expect(json.evaluated_dates).to.deep.equal([EVALUATED[1]]);
    expect(json.served_locale).to.equal('ko_kr');
  });

  [
    ['English', {}, 'en_us'],
    ['sibling', { locale: 'ja_jp' }, 'ja_jp'],
  ].forEach(([name, data, locale]) => {
    it(`skips a week whose ${name} artifact is from another run than its manifest`, async () => {
      putWeek('2026-W41', { siblings: { ja_jp: artifact({ locale: 'ja_jp' }) } });
      // A re-run overwrote the artifacts after this request read the old manifest.
      const rewritten = artifact({ generated_at: '2026-10-14T09:00:00Z', locale });
      putWeek('2026-W42', { en: locale === 'en_us' ? rewritten : artifact(), siblings: { ja_jp: rewritten } });
      context.data = { brandId: BRAND_ID, ...data };
      const { res, json } = await call();
      expect(res.status).to.equal(200);
      expect([json.run_week, json.served_locale]).to.deep.equal(['2026-W41', locale]);
      expect(context.log.warn).to.have.been.calledWithMatch(/skipping .*2026-W42\/, artifact generated_at "2026-10-14T09:00:00Z" is not the manifest's "2026-10-13T09:12:00Z"/);
    });
  });

  it('answers 404 for an explicit week whose artifact is mid-rewrite', async () => {
    putWeek('2026-W42', { en: artifact({ generated_at: undefined }) });
    context.data = { brandId: BRAND_ID, week: '2026-W42' };
    const { res } = await call();
    expect(res.status).to.equal(404);
    expect(outcome()).to.equal('not_found');
  });

  it('defaults a missing evaluated_dates to an empty array', async () => {
    putWeek('2026-W42', { en: artifact({ evaluated_dates: undefined }) });
    const { json } = await call();
    expect(json.evaluated_dates).to.deep.equal([]);
  });

  [
    ['has no cards', artifact({ cards: undefined })],
    ['has a non-array cards', artifact({ cards: { 0: CARD } })],
    ['has a non-array evaluated_dates', artifact({ evaluated_dates: { 0: EVALUATED[0] } })],
  ].forEach(([name, en]) => {
    it(`returns 500, never an empty run, when the English artifact ${name}`, async () => {
      putWeek('2026-W42', { en });
      context.data = { brandId: BRAND_ID, locale: 'ko_kr' };
      const { res, json } = await call();
      expect(res.status).to.equal(500);
      expect(json.message).to.equal('Impact highlights artifact is incomplete');
      expect(context.log.warn).to.have.been.calledWithMatch(/no cards array or a malformed evaluated_dates/);
    });

    it(`serves English when the sibling ${name}`, async () => {
      putWeek('2026-W42', { siblings: { ja_jp: { ...en, locale: 'ja_jp' } } });
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { json } = await call();
      expect(json.served_locale).to.equal('en_us');
      expect(json.cards).to.deep.equal([CARD]);
    });
  });

  it('skips a week whose manifest has an unknown status', async () => {
    putWeek('2026-W41');
    putWeek('2026-W42', { man: manifest({ status: 'failed' }) });
    const { json } = await call();
    expect(json.run_week).to.equal('2026-W41');
    expect(context.log.warn).to.have.been.calledWithMatch(/skipping .*2026-W42\/, unknown status "failed"/);
  });

  it('flags artifacts more than two weeks behind as stale', async () => {
    putWeek('2026-W39');
    const { json } = await call();
    expect(json.weeks_behind).to.equal(3);
    expect(outcome()).to.equal('stale');
    expect(freshness()).to.deep.equal(['stale']);
  });

  it('counts a stale run served as an English fallback as stale', async () => {
    putWeek('2026-W39');
    context.data = { brandId: BRAND_ID, locale: 'ko_kr' };
    await call();
    expect(outcome()).to.equal('locale_fallback');
    expect(freshness()).to.deep.equal(['stale']);
  });

  for (const [name, opts] of [
    ['manifest brand', { man: manifest({ brand_id: '7a1b2c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d' }) }],
    ['manifest week', { man: manifest({ run_week: '2026-W41' }) }],
    ['artifact brand', { en: artifact({ brand_id: '7a1b2c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d' }) }],
    ['artifact site', { en: artifact({ site_id: '11111111-1111-4111-8111-111111111111' }) }],
    ['English artifact locale', { en: artifact({ locale: 'ja_jp' }) }],
  ]) {
    it(`returns 500 and never serves a mis-filed artifact (${name})`, async () => {
      putWeek('2026-W42', opts);
      const { res, json } = await call();
      expect(res.status).to.equal(500);
      expect(json).not.to.have.property('cards');
      expect(outcome()).to.equal('error');
    });
  }

  it('returns 500 when a served sibling carries another locale', async () => {
    putWeek('2026-W42', { siblings: { ja_jp: artifact({ locale: 'ko_kr' }) } });
    context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
    const { res } = await call();
    expect(res.status).to.equal(500);
    expect(context.log.error).to.have.been.calledWithMatch(/locale "ko_kr"\)/);
  });

  it('logs producer-supplied fields of a mis-filed artifact JSON-encoded and capped', async () => {
    putWeek('2026-W42', { man: manifest({ brand_id: `x\n${'y'.repeat(500)}` }), en: artifact({ site_id: undefined }) });
    const { res } = await call();
    expect(res.status).to.equal(500);
    const line = context.log.error.lastCall.args[0];
    expect(line).to.include(`manifest brand "x\\n${'y'.repeat(96)}, manifest week`);
    expect(line).not.to.include('y'.repeat(97));
    expect(line).to.include('manifest week "2026-W42"');
    expect(line).to.include('site undefined, locale "en_us")');
  });

  it('returns 500 when a manifest exists without its English artifact', async () => {
    putWeek('2026-W42', { en: null });
    const { res } = await call();
    expect(res.status).to.equal(500);
    expect(outcome()).to.equal('error');
  });

  it('returns 500 on an S3 fault other than not-found', async () => {
    send.rejects(Object.assign(new Error('boom'), { name: 'InternalError' }));
    const { res } = await call();
    expect(res.status).to.equal(500);
    expect(outcome()).to.equal('error');
  });

  it('bounds every S3 call with its own timeout signal', async () => {
    putWeek('2026-W42');
    await call();
    const signals = send.getCalls().map((c) => c.args[1]?.abortSignal);
    expect(signals).to.have.length(4);
    signals.forEach((signal) => expect(signal).to.be.instanceOf(AbortSignal));
    expect(new Set(signals).size).to.equal(signals.length);
  });

  it('returns 500 when an S3 call hangs past its timeout', async () => {
    putWeek('2026-W42');
    const clock = sinon.useFakeTimers({ now: NOW, toFake: ['setTimeout', 'clearTimeout'] });
    try {
      send.withArgs(sinon.match.instanceOf(GetObjectCommand)).callsFake((cmd, { abortSignal }) => (
        new Promise((resolve, reject) => {
          abortSignal.addEventListener('abort', () => reject(abortSignal.reason));
        })
      ));
      const pending = call();
      await clock.tickAsync(1500);
      const { res } = await pending;
      expect(res.status).to.equal(500);
      expect(outcome()).to.equal('error');
      expect(context.log.error).to.have.been.calledWithMatch(/TimeoutError/);
    } finally {
      clock.restore();
    }
  });

  it('returns 500, not 404, when listing the weeks is denied', async () => {
    putWeek('2026-W42');
    send.withArgs(sinon.match.instanceOf(ListObjectsV2Command)).rejects(accessDenied());
    const { res } = await call();
    expect(res.status).to.equal(500);
    expect(outcome()).to.equal('error');
  });

  it('returns 500 rather than falling back when a GetObject fails with a server fault', async () => {
    putWeek('2026-W42');
    send.withArgs(sinon.match.instanceOf(GetObjectCommand))
      .rejects(Object.assign(new Error('boom'), { name: 'InternalError', $metadata: { httpStatusCode: 500 } }));
    const { res } = await call();
    expect(res.status).to.equal(500);
    expect(outcome()).to.equal('error');
  });

  [
    ['NoSuchKey', notFoundError()],
    ['a bare 404 status', Object.assign(new Error('x'), { name: 'Other', $metadata: { httpStatusCode: 404 } })],
    ['AccessDenied', accessDenied()],
    ['a bare 403 status', Object.assign(new Error('x'), { name: 'Other', $metadata: { httpStatusCode: 403 } })],
  ].forEach(([name, error]) => {
    it(`treats ${name} on a listed manifest (deleted by a re-run since) as not found`, async () => {
      putWeek('2026-W42');
      send.withArgs(sinon.match.instanceOf(GetObjectCommand)).callsFake(async (cmd) => {
        delete objects[cmd.input.Key]; // the re-run's delete, seen by any later listing
        throw error;
      });
      const { res } = await call();
      expect(res.status).to.equal(404);
      expect(context.log.warn).to.have.been.calledWithMatch(`listed key ${PREFIX}2026-W42/manifest.json vanished before its GET (${error.name})`);
      expect(metrics('ImpactHighlightsObjectRead')).to.deep.equal([{ Outcome: 'vanished' }]);
      expect(outcome()).to.equal('not_found');
    });
  });

  it('skips to an older week when a listed manifest GET answers 403', async () => {
    putWeek('2026-W41');
    putWeek('2026-W42');
    delete objects[`${PREFIX}2026-W42/manifest.json`]; // deleted after the first listing...
    let folderListings = 0;
    send.withArgs(sinon.match.instanceOf(ListObjectsV2Command)).callsFake(async (cmd) => {
      const page = await listFake(cmd);
      if (cmd.input.Prefix === `${PREFIX}2026-W42/`) {
        folderListings += 1;
        if (folderListings === 1) {
          return { Contents: [...page.Contents, { Key: `${PREFIX}2026-W42/manifest.json` }] };
        }
      }
      return page;
    });
    const { json } = await call(); // ...so the GET hits the grant's 403
    expect(json.run_week).to.equal('2026-W41');
  });

  [
    ['AccessDenied', accessDenied()],
    ['a bare 403 status', Object.assign(new Error('x'), { name: 'Other', $metadata: { httpStatusCode: 403 } })],
  ].forEach(([name, error]) => {
    it(`returns 500, not 404, when a GET answers ${name} for a key that is still listed`, async () => {
      putWeek('2026-W42');
      send.withArgs(sinon.match.instanceOf(GetObjectCommand)).rejects(error);
      const { res } = await call();
      expect(res.status).to.equal(500);
      expect(outcome()).to.equal('error');
      expect(metrics('ImpactHighlightsObjectRead')).to.deep.equal([]);
      const relisted = send.getCalls().map((c) => c.args[0])
        .filter((c) => c instanceof ListObjectsV2Command && c.input.Prefix === `${PREFIX}2026-W42/`);
      expect(relisted).to.have.length(2);
    });
  });

  it('serves English when a listed sibling GET answers 403', async () => {
    putWeek('2026-W42', { siblings: { ja_jp: artifact({ locale: 'ja_jp' }) } });
    send.withArgs(sinon.match.instanceOf(GetObjectCommand)).callsFake(async (cmd) => {
      if (cmd.input.Key.endsWith('highlights.ja_jp.json.gz')) {
        delete objects[cmd.input.Key];
        throw accessDenied();
      }
      return body(objects[cmd.input.Key]);
    });
    context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
    const { res, json } = await call();
    expect(res.status).to.equal(200);
    expect(json.served_locale).to.equal('en_us');
    expect(outcome()).to.equal('locale_fallback');
  });

  // Whitespace-padded JSON stays valid, so only the inflate cap can reject it.
  const oversized = (value) => gzipSync(`${' '.repeat(512 * 1024)}${JSON.stringify(value)}`);

  [
    ['oversized', oversized(artifact({ locale: 'ja_jp' }))],
    ['corrupt', Buffer.from('not gzip')],
  ].forEach(([name, bytes]) => {
    it(`serves English when the sibling is ${name}`, async () => {
      putWeek('2026-W42');
      objects[`${PREFIX}2026-W42/highlights.ja_jp.json.gz`] = bytes;
      context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
      const { res, json } = await call();
      expect(res.status).to.equal(200);
      expect(json.served_locale).to.equal('en_us');
      expect(context.log.warn).to.have.been.calledWithMatch(/unreadable artifact/);
    });
  });

  [
    ['oversized', oversized(artifact())],
    ['not a JSON object', gzipSync('null')],
  ].forEach(([name, bytes]) => {
    it(`returns 500 when the English artifact is ${name}`, async () => {
      putWeek('2026-W42');
      objects[`${PREFIX}2026-W42/highlights.json.gz`] = bytes;
      const { res, json } = await call();
      expect(res.status).to.equal(500);
      expect(json.message).to.equal('Impact highlights artifact is incomplete');
      expect(context.log.warn).to.have.been.called;
    });
  });

  it('skips a week whose manifest declares a ContentLength over the cap, without reading it', async () => {
    putWeek('2026-W41');
    putWeek('2026-W42');
    const destroy = sandbox.stub();
    const transformToByteArray = sandbox.stub();
    send.withArgs(sinon.match.instanceOf(GetObjectCommand)).callsFake(async (cmd) => (
      cmd.input.Key === `${PREFIX}2026-W42/manifest.json`
        ? { ContentLength: 256 * 1024 + 1, Body: { destroy, transformToByteArray } }
        : body(objects[cmd.input.Key])
    ));
    const { json } = await call();
    expect(json.run_week).to.equal('2026-W41');
    expect(destroy).to.have.been.calledOnce;
    expect(transformToByteArray).not.to.have.been.called;
    expect(context.log.warn).to.have.been.calledWithMatch(/skipping .*2026-W42\/manifest.json, 262145 bytes exceeds/);
  });

  it('skips a week whose manifest is over the cap when ContentLength is absent', async () => {
    putWeek('2026-W41');
    putWeek('2026-W42');
    objects[`${PREFIX}2026-W42/manifest.json`] = Buffer.from(`${' '.repeat(256 * 1024)}${JSON.stringify(manifest())}`);
    send.withArgs(sinon.match.instanceOf(GetObjectCommand)).callsFake(async (cmd) => (
      { Body: { transformToByteArray: async () => objects[cmd.input.Key] } }
    ));
    const { json } = await call();
    expect(json.run_week).to.equal('2026-W41');
    expect(context.log.warn).to.have.been.calledWithMatch(/2026-W42\/manifest.json, \d+ bytes exceeds the 262144-byte cap/);
  });

  it('treats an artifact whose ContentLength is over the cap like an oversized one', async () => {
    putWeek('2026-W42', { siblings: { ja_jp: artifact({ locale: 'ja_jp' }) } });
    send.withArgs(sinon.match.instanceOf(GetObjectCommand)).callsFake(async (cmd) => (
      cmd.input.Key.endsWith('.gz')
        ? { ContentLength: 512 * 1024 + 1, Body: {} }
        : body(objects[cmd.input.Key])
    ));
    context.data = { brandId: BRAND_ID, locale: 'ja_jp' };
    const { res, json } = await call();
    expect(res.status).to.equal(500);
    expect(json.message).to.equal('Impact highlights artifact is incomplete');
    expect(context.log.warn).to.have.been.calledWithMatch(/highlights.ja_jp.json.gz, 524289 bytes exceeds the 524288-byte cap/);
    expect(context.log.warn).to.have.been.calledWithMatch(/highlights.json.gz, 524289 bytes exceeds the 524288-byte cap/);
  });

  describe('weeks_behind across a year boundary', () => {
    // 2027-01-05 is in 2027-W01, and 2026 has 53 ISO weeks.
    const NEW_YEAR = new Date('2027-01-05T12:00:00Z');
    [
      ['2026-W53', 1],
      ['2026-W52', 2],
      ['2026-W51', 3],
      ['2027-W02', 0], // a future run never counts as negative
    ].forEach(([runWeek, behind]) => {
      it(`counts ${runWeek} as ${behind} week(s) behind 2027-W01`, async () => {
        putWeek(runWeek);
        context.data = { brandId: BRAND_ID, week: runWeek };
        const res = await handleImpactHighlights(context, site, NEW_YEAR);
        expect((await res.json()).weeks_behind).to.equal(behind);
      });
    });
  });

  it('uses the current time when no clock is injected', async () => {
    putWeek('2026-W40');
    sandbox.useFakeTimers({ now: NOW, toFake: ['Date'] });
    const res = await handleImpactHighlights(context, site);
    expect(res.status).to.equal(200);
    expect((await res.json()).weeks_behind).to.equal(2);
  });
});
