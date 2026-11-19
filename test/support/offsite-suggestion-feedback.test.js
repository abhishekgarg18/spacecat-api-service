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
const OPP_ID = 'f3333333-3333-4333-b333-333333333333';
const SUGGESTION_ID = 'a4444444-4444-4444-b444-444444444444';

describe('offsite-suggestion-feedback', () => {
  let sandbox;
  let mod;
  let storeProductFeedback;
  let resolveBrandExecutionTarget;
  let context;
  let site;

  before(async () => {
    mod = await esmock('../../src/support/offsite-suggestion-feedback.js', {
      '../../src/support/product-feedback.js': {
        storeProductFeedback: (...args) => storeProductFeedback(...args),
      },
      '../../src/support/brand-execution-target.js': {
        resolveBrandExecutionTarget: (...args) => resolveBrandExecutionTarget(...args),
      },
    });
  });

  const makeOpportunity = (overrides = {}) => ({
    getId: () => OPP_ID,
    getType: () => 'reddit-analysis',
    getData: () => ({}),
    ...overrides,
  });

  const makeSuggestion = (overrides = {}) => ({
    getId: () => SUGGESTION_ID,
    getStatus: () => 'SKIPPED',
    getUpdatedAt: () => '2026-10-23T09:00:00.000Z',
    getSkipReason: () => 'ALREADY_IMPLEMENTED',
    getSkipDetail: () => 'We already handle this',
    getType: () => 'CONTENT_UPDATE',
    getData: () => ({ title: 'A thread about the brand' }),
    ...overrides,
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    storeProductFeedback = sandbox.stub().resolves({ status: 202 });
    resolveBrandExecutionTarget = sandbox.stub().resolves({ brandId: BRAND_ID, brand: { id: BRAND_ID, name: 'Acme' } });
    site = { getId: () => SITE_ID, getOrganizationId: () => ORG_ID };
    context = {
      env: { ABV_LEARNING_DATA_BUCKET: 'bucket', ABV_ID_HASH_SALT: 'salt' },
      s3: {
        s3Client: { send: sandbox.stub() },
        PutObjectCommand: sandbox.stub(),
        GetObjectCommand: sandbox.stub(),
      },
      attributes: { authInfo: { getProfile: () => ({ sub: 'user@AdobeID', user_id: 'user@AdobeID' }) } },
      log: { warn: sandbox.stub(), info: sandbox.stub(), error: sandbox.stub() },
    };
  });

  afterEach(() => sandbox.restore());

  const record = (overrides = {}) => mod.recordOffsiteSuggestionFeedback(context, {
    site,
    opportunity: makeOpportunity(),
    suggestion: makeSuggestion(),
    previousStatus: 'NEW',
    ...overrides,
  });

  describe('isOffsiteFeedbackChange', () => {
    it('is true only for the five offsite types and the SKIPPED or FIXED outcomes', () => {
      ['reddit-analysis', 'youtube-analysis', 'cited-analysis', 'wikipedia-analysis', 'offsite-linkedin-analysis'].forEach((type) => {
        expect(mod.isOffsiteFeedbackChange(type, 'SKIPPED'), type).to.equal(true);
        expect(mod.isOffsiteFeedbackChange(type, 'FIXED'), type).to.equal(true);
        expect(mod.isOffsiteFeedbackChange(type, 'IN_PROGRESS'), type).to.equal(false);
        expect(mod.isOffsiteFeedbackChange(type, 'NEW'), type).to.equal(false);
      });
      expect(mod.isOffsiteFeedbackChange('broken-internal-links', 'SKIPPED')).to.equal(false);
      expect(mod.isOffsiteFeedbackChange(undefined, 'SKIPPED')).to.equal(false);
      expect(mod.isOffsiteFeedbackChange('toString', 'SKIPPED')).to.equal(false);
    });
  });

  it('stores one record for a skipped suggestion with its reason, detail and source', async () => {
    expect(await record()).to.equal(true);
    expect(storeProductFeedback).to.have.been.calledOnce;
    const [, passedSite, options] = storeProductFeedback.firstCall.args;
    expect(passedSite).to.equal(site);
    expect(options.prefix).to.equal('product_feedback/offsite_suggestions');
    expect(options.brand).to.deep.equal({ id: BRAND_ID, name: 'Acme' });
    expect(options.recordFields).to.deep.equal({
      surface: 'offsite_suggestion',
      feedbackScope: 'suggestion_status',
      action: 'skipped',
      source: 'reddit',
      opportunityId: OPP_ID,
      suggestionId: SUGGESTION_ID,
      previousStatus: 'NEW',
      suggestionType: 'CONTENT_UPDATE',
      reason: 'ALREADY_IMPLEMENTED',
      suggestionTitle: 'A thread about the brand',
    });
    expect(options.note).to.equal('We already handle this');
    expect(options.redactRecordFields).to.equal(true);
    expect(options.internalUserIdSuffixes).to.deep.equal([mod.ADOBE_IMS_IDENTITY_SUFFIX]);
  });

  it('stores a fixed suggestion without a reason or note', async () => {
    const fixed = makeSuggestion({ getStatus: () => 'FIXED', getSkipReason: () => 'LEFTOVER', getSkipDetail: () => 'leftover' });
    expect(await record({ suggestion: fixed, opportunity: makeOpportunity({ getType: () => 'wikipedia-analysis' }) })).to.equal(true);
    const options = storeProductFeedback.firstCall.args[2];
    expect(options.recordFields).to.include({ action: 'fixed', source: 'wikipedia' });
    expect(options.recordFields).to.not.have.property('reason');
    expect(options.note).to.equal('');
  });

  it('files LinkedIn feedback under the linkedin source', async () => {
    expect(await record({ opportunity: makeOpportunity({ getType: () => 'offsite-linkedin-analysis' }) })).to.equal(true);
    expect(storeProductFeedback.firstCall.args[2].recordFields).to.include({ action: 'skipped', source: 'linkedin' });
  });

  describe('offsiteEventId', () => {
    const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    it('is a UUID v4 and is the same for the same change', () => {
      const id = mod.offsiteEventId(SUGGESTION_ID, 'SKIPPED', '2026-10-23T09:00:00.000Z');
      expect(id).to.match(UUID_V4);
      expect(mod.offsiteEventId(SUGGESTION_ID, 'SKIPPED', '2026-10-23T09:00:00.000Z')).to.equal(id);
    });

    it('differs when the suggestion, the outcome or the update time differs', () => {
      const base = mod.offsiteEventId(SUGGESTION_ID, 'SKIPPED', '2026-10-23T09:00:00.000Z');
      expect(mod.offsiteEventId('other', 'SKIPPED', '2026-10-23T09:00:00.000Z')).to.not.equal(base);
      expect(mod.offsiteEventId(SUGGESTION_ID, 'FIXED', '2026-10-23T09:00:00.000Z')).to.not.equal(base);
      expect(mod.offsiteEventId(SUGGESTION_ID, 'SKIPPED', '2026-10-23T09:00:01.000Z')).to.not.equal(base);
      expect(mod.offsiteEventId(SUGGESTION_ID, 'SKIPPED', undefined)).to.match(UUID_V4);
    });

    it('is what the record is stored under, so a retried request is a no-op', async () => {
      await record();
      await record();
      const ids = storeProductFeedback.getCalls().map((call) => call.args[2].eventId);
      expect(ids[0]).to.equal(ids[1]);
      expect(ids[0]).to.equal(mod.offsiteEventId(SUGGESTION_ID, 'SKIPPED', '2026-10-23T09:00:00.000Z'));
    });
  });

  it('files each source and plan under its own folder', async () => {
    await record();
    const { buildRecordKey } = storeProductFeedback.firstCall.args[2];
    expect(buildRecordKey({
      source: 'youtube', tier: 'paid', timestamp: '2026-10-23T09:08:07.123Z', id: 'evt-1',
    })).to.equal('product_feedback/offsite_suggestions/youtube/paid/2026-10-23/20261023090807123_evt-1.json');
  });

  it('ignores a change that is not offsite feedback', async () => {
    expect(await record({ opportunity: makeOpportunity({ getType: () => 'broken-backlinks' }) })).to.equal(false);
    expect(await record({ suggestion: makeSuggestion({ getStatus: () => 'IN_PROGRESS' }) })).to.equal(false);
    expect(storeProductFeedback).to.not.have.been.called;
  });

  it('uses the brand the opportunity names, and falls back to the site primary brand', async () => {
    await record({ opportunity: makeOpportunity({ getData: () => ({ brandId: ` ${BRAND_ID} ` }) }) });
    expect(resolveBrandExecutionTarget.firstCall.args[2]).to.deep.equal({ operation: 'offsite', brandId: BRAND_ID });
    await record({ opportunity: makeOpportunity({ getData: () => ({ brandId: 'not-a-uuid' }) }) });
    expect(resolveBrandExecutionTarget.secondCall.args[2]).to.deep.equal({ operation: 'offsite' });
  });

  it('still stores the event, with an empty brand, when the brand cannot be resolved', async () => {
    resolveBrandExecutionTarget.rejects(new Error('An explicit brand ID is required'));
    expect(await record()).to.equal(true);
    expect(storeProductFeedback.firstCall.args[2].brand).to.deep.equal({ id: '', name: '' });
    expect(context.log.warn).to.have.been.calledWithMatch('brand not resolved');
  });

  it('redacts and caps the suggestion title', async () => {
    const long = 'x'.repeat(400);
    await record({ suggestion: makeSuggestion({ getData: () => ({ title: long }) }) });
    expect(storeProductFeedback.firstCall.args[2].recordFields.suggestionTitle).to.have.length(300);
    await record({ suggestion: makeSuggestion({ getData: () => ({ title: 'key AKIAABCDEFGHIJKLMNOP here' }) }) });
    const title = storeProductFeedback.secondCall.args[2].recordFields.suggestionTitle;
    expect(title).to.not.include('AKIAABCDEFGHIJKLMNOP');
    expect(title).to.include('[[REDACTED:aws_access_key]]');
    expect(context.log.info).to.have.been.calledWithMatch('scrub_hit_total');
    await record({ suggestion: makeSuggestion({ getData: () => ({}) }) });
    expect(storeProductFeedback.thirdCall.args[2].recordFields).to.not.have.property('suggestionTitle');
  });

  it('skips quietly when the bucket is not configured or the caller has no identity', async () => {
    delete context.env.ABV_LEARNING_DATA_BUCKET;
    expect(await record()).to.equal(false);
    expect(context.log.warn).to.have.been.calledWithMatch('not configured');
    context.env.ABV_LEARNING_DATA_BUCKET = 'bucket';
    context.attributes = { authInfo: { getProfile: () => ({}) } };
    expect(await record()).to.equal(false);
    expect(context.log.info).to.have.been.calledWithMatch('no user identity');
    expect(storeProductFeedback).to.not.have.been.called;
    expect(context.log.error).to.not.have.been.called;
  });

  it('never throws: a failed or crashing store is logged and reported as not stored', async () => {
    storeProductFeedback.resolves({ status: 500 });
    expect(await record()).to.equal(false);
    expect(context.log.warn).to.have.been.calledWithMatch('not stored');
    storeProductFeedback.rejects(new Error('boom'));
    expect(await record()).to.equal(false);
    expect(context.log.warn).to.have.been.calledWithMatch(`suggestion=${SUGGESTION_ID}): boom`);
  });
});
