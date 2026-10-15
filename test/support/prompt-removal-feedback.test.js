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
import esmock from 'esmock';

use(sinonChai);

const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
const BRAND_ID = 'd1111111-1111-4111-b111-111111111111';
const SITE_ID = 'e2222222-2222-4222-b222-222222222222';

describe('prompt-removal-feedback', () => {
  let sandbox;
  let mod;
  let storeProductFeedback;
  let getBrandById;
  let context;
  let site;

  before(async () => {
    mod = await esmock('../../src/support/prompt-removal-feedback.js', {
      '../../src/support/product-feedback.js': {
        storeProductFeedback: (...args) => storeProductFeedback(...args),
      },
      '../../src/support/brands-storage.js': {
        getBrandById: (...args) => getBrandById(...args),
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    storeProductFeedback = sandbox.stub().resolves({ status: 202 });
    getBrandById = sandbox.stub().resolves({ id: BRAND_ID, name: 'Acme', baseSiteId: SITE_ID });
    site = { getId: () => SITE_ID, getOrganizationId: () => ORG_ID };
    context = {
      env: { ABV_LEARNING_DATA_BUCKET: 'bucket', ABV_ID_HASH_SALT: 'salt' },
      s3: {
        s3Client: { send: sandbox.stub() },
        PutObjectCommand: sandbox.stub(),
        GetObjectCommand: sandbox.stub(),
      },
      attributes: { authInfo: { getProfile: () => ({ sub: 'user@AdobeID' }) } },
      log: { warn: sandbox.stub(), info: sandbox.stub(), error: sandbox.stub() },
      dataAccess: {
        services: { postgrestClient: { from: sandbox.stub() } },
        Site: { findById: sandbox.stub().resolves(site) },
      },
    };
  });

  afterEach(() => sandbox.restore());

  const record = (overrides = {}) => mod.recordPromptRemovalFeedback(context, {
    organizationId: ORG_ID,
    brandId: BRAND_ID,
    store: mod.PROMPT_REMOVAL_STORES.SERENITY,
    prompts: [
      { promptId: 'sem-1', geoTargetId: 2840, languageCode: 'en' },
      { promptId: 'sem-1', geoTargetId: 2826, languageCode: 'en' },
      { promptId: 42 },
    ],
    reason: 'OFF_FOCUS',
    note: 'Not our focus',
    ...overrides,
  });

  it('stores one product-feedback record for the removed prompts on the brand base site', async () => {
    expect(await record()).to.equal(true);

    const { postgrestClient } = context.dataAccess.services;
    expect(getBrandById).to.have.been.calledOnceWith(ORG_ID, BRAND_ID, postgrestClient);
    expect(context.dataAccess.Site.findById).to.have.been.calledOnceWith(SITE_ID);
    expect(storeProductFeedback).to.have.been.calledOnce;
    const [ctxArg, siteArg, options] = storeProductFeedback.firstCall.args;
    expect(ctxArg).to.equal(context);
    expect(siteArg).to.equal(site);
    expect(options.eventId).to.match(/^[0-9a-f-]{36}$/);
    expect(options.brand).to.include({ id: BRAND_ID, name: 'Acme' });
    expect(options.prefix).to.equal('product_feedback/prompt_library');
    expect(options.note).to.equal('Not our focus');
    expect(options.recordFields).to.deep.equal({
      surface: 'prompt_library',
      feedbackScope: 'prompt_removal',
      action: 'remove',
      store: 'serenity',
      reason: 'OFF_FOCUS',
      // Same prompt id in two markets stays two entries.
      prompts: [
        { promptId: 'sem-1', geoTargetId: 2840, languageCode: 'en' },
        { promptId: 'sem-1', geoTargetId: 2826, languageCode: 'en' },
        { promptId: '42' },
      ],
    });
    expect(options.markerMatches({ feedbackScope: 'prompt_removal' })).to.equal(true);
    expect(options.markerMatches({ feedbackScope: 'recommendation' })).to.equal(false);
    expect(options.buildRecordKey({
      store: 'serenity', tier: 'paid', timestamp: '2026-10-02T09:30:01.123Z', id: 'evt-1',
    })).to.equal('product_feedback/prompt_library/serenity/paid/2026-10-02/20261002093001123_evt-1.json');
  });

  it('carries the prompt text and redacts record fields when it is present', async () => {
    await record({
      prompts: [
        {
          promptId: 'sem-1', geoTargetId: 2840, languageCode: 'en', text: 'best espresso machine',
        },
        { promptId: 'sem-2', text: '  spaced  ' },
        { promptId: 'sem-3', text: 42 },
        { promptId: 'sem-4', text: '' },
      ],
    });
    const { recordFields, redactRecordFields } = storeProductFeedback.firstCall.args[2];
    expect(redactRecordFields).to.equal(true);
    expect(recordFields.prompts).to.deep.equal([
      {
        promptId: 'sem-1', geoTargetId: 2840, languageCode: 'en', text: 'best espresso machine',
      },
      { promptId: 'sem-2', text: 'spaced' },
      { promptId: 'sem-3' },
      { promptId: 'sem-4' },
    ]);
  });

  it('redacts before it caps, so a credential split by the cut cannot slip through', async () => {
    await record({
      prompts: [
        // The AWS key straddles the 1000-char cut (with word boundaries around
        // it, so the pattern can match): pre-scrubbed, then capped.
        { promptId: 'sem-1', text: `${'x'.repeat(990)} AKIAABCDEFGHIJKLMNOP ${'y'.repeat(300)}` },
        { promptId: 'sem-2', text: 'x'.repeat(1200) },
      ],
    });
    const { recordFields } = storeProductFeedback.firstCall.args[2];
    // The raw key must be gone; the marker may be cut by the cap (redaction
    // markers expand the text), so assert its prefix rather than the full token.
    expect(recordFields.prompts[0].text).to.not.contain('AKIAABCDEFGHIJKLMNOP');
    expect(recordFields.prompts[0].text).to.contain('[[REDACTE');
    expect(recordFields.prompts[1].text).to.have.lengthOf(1000);
  });

  it('stores a note-only removal without a reason field', async () => {
    await record({ reason: null, store: mod.PROMPT_REMOVAL_STORES.POSTGRES });
    const { recordFields, note } = storeProductFeedback.firstCall.args[2];
    expect(recordFields).to.not.have.property('reason');
    expect(recordFields.store).to.equal('postgres');
    expect(note).to.equal('Not our focus');
  });

  it('passes an empty note when only a reason is given', async () => {
    await record({ note: null });
    expect(storeProductFeedback.firstCall.args[2].note).to.equal('');
  });

  it('records nothing without a reason or note, or without removed prompts', async () => {
    expect(await record({ reason: null, note: null })).to.equal(false);
    expect(await record({ prompts: [] })).to.equal(false);
    expect(await record({ prompts: undefined })).to.equal(false);
    expect(storeProductFeedback).to.not.have.been.called;
  });

  it('skips when the brand or its base site cannot be found', async () => {
    getBrandById.resolves(null);
    expect(await record()).to.equal(false);
    getBrandById.resolves({ id: BRAND_ID, name: 'Acme', baseSiteId: null });
    expect(await record()).to.equal(false);
    getBrandById.resolves({ id: BRAND_ID, name: 'Acme', baseSiteId: SITE_ID });
    context.dataAccess.Site.findById.resolves(null);
    expect(await record()).to.equal(false);
    expect(storeProductFeedback).to.not.have.been.called;
    expect(context.log.warn).to.have.been.calledWithMatch(/brand or its base site not found/);
  });

  it('skips a base site that belongs to another organization', async () => {
    site.getOrganizationId = () => 'other-org';
    expect(await record()).to.equal(false);
    expect(storeProductFeedback).to.not.have.been.called;
    expect(context.log.warn).to.have.been.calledWithMatch(/base site not found in the organization/);
  });

  [
    ['no env', () => ({ env: {} })],
    ['no hash salt', (ctx) => ({ env: { ABV_LEARNING_DATA_BUCKET: ctx.env.ABV_LEARNING_DATA_BUCKET } })],
    ['no s3', () => ({ s3: undefined })],
    ['no s3Client', (ctx) => ({ s3: { ...ctx.s3, s3Client: undefined } })],
    ['no PutObjectCommand', (ctx) => ({ s3: { ...ctx.s3, PutObjectCommand: undefined } })],
    ['no GetObjectCommand', (ctx) => ({ s3: { ...ctx.s3, GetObjectCommand: undefined } })],
  ].forEach(([name, override]) => {
    it(`skips with one warning when feedback storage is not configured (${name})`, async () => {
      Object.assign(context, override(context));
      expect(await record()).to.equal(false);
      expect(getBrandById).to.not.have.been.called;
      expect(context.log.warn).to.have.been.calledOnceWith(
        sinon.match(/feedback storage is not configured/),
      );
      expect(context.log.error).to.not.have.been.called;
    });
  });

  it('skips with one warning when the caller has no user identity (e.g. S2S)', async () => {
    context.attributes = {};
    expect(await record()).to.equal(false);
    expect(getBrandById).to.not.have.been.called;
    expect(context.log.warn).to.have.been.calledOnceWith(sinon.match(/caller has no user identity/));
  });

  it('reports a non-202 store response without throwing', async () => {
    storeProductFeedback.resolves({ status: 500 });
    expect(await record()).to.equal(false);
    expect(context.log.warn).to.have.been.calledWithMatch(/not stored .*status 500/);
  });

  it('swallows a thrown error so the delete is never affected', async () => {
    storeProductFeedback.rejects(new Error('s3 down'));
    expect(await record()).to.equal(false);
    expect(context.log.warn).to.have.been.calledWithMatch(/Removal feedback failed .*s3 down/);
  });
});
