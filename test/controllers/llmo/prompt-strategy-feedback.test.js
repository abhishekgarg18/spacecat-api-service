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

import { createHmac } from 'node:crypto';
import { internalServerError } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

describe('handlePromptStrategyFeedback', () => {
  const EVENT_ID = '11111111-1111-4111-8111-111111111111';
  const BRAND_ID = '22222222-2222-4222-8222-222222222222';
  const ORG_ID = '33333333-3333-4333-8333-333333333333';
  const SITE_ID = '44444444-4444-4444-8444-444444444444';
  const ABV_ID = `abv_${createHmac('sha256', 'shared-secret')
    .update('user-123@AdobeID')
    .digest('hex')
    .slice(0, 12)}`;

  let handlePromptStrategyFeedback;
  let sandbox;
  let s3Send;
  let context;
  let site;
  let brand;

  const httpUtils = {
    accepted: (body) => ({ status: 202, json: async () => body }),
    badRequest: (message) => ({ status: 400, json: async () => ({ message }) }),
    notFound: (message) => ({ status: 404, json: async () => ({ message }) }),
    internalServerError,
    createResponse: (body, status) => ({ status, json: async () => body }),
  };

  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    s3Send = sandbox.stub().resolves({});
    brand = {
      id: BRAND_ID,
      name: 'Sample Brand',
      baseSiteId: SITE_ID,
    };

    const mod = await esmock('../../../src/controllers/llmo/prompt-strategy-feedback.js', {
      '@adobe-aem-sites/spacecat-shared-http-utils': httpUtils,
    });
    handlePromptStrategyFeedback = (requestContext, requestSite) => (
      mod.handlePromptStrategyFeedback(requestContext, requestSite, brand)
    );

    site = {
      getId: () => SITE_ID,
      getOrganizationId: () => ORG_ID,
    };
    context = {
      data: {
        eventId: EVENT_ID,
        action: 'dismiss',
        source: 'semrush',
        cardId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        promptCount: 12,
        reason: 'already_covered',
        note: 'We already track these topics in our library.',
        cardTitle: 'Own the trail-running conversation',
        priority: 0,
        group: 'Trail running topics',
      },
      dataAccess: {
        Organization: {
          findById: sandbox.stub().resolves({
            getName: () => 'Sample Customer',
            getImsOrgId: () => 'ABC@AdobeOrg',
          }),
        },
        Entitlement: {
          findByOrganizationIdAndProductCode: sandbox.stub().resolves({
            getTier: () => 'PAID',
          }),
        },
      },
      attributes: {
        authInfo: {
          getProfile: () => ({
            user_id: 'user-123@AdobeID',
            email: 'user-123@AdobeID',
            sub: 'user-123@AdobeID',
          }),
        },
      },
      env: {
        ABV_LEARNING_DATA_BUCKET: 'learning-bucket',
        ABV_ID_HASH_SALT: 'shared-secret',
      },
      log: {
        info: sandbox.stub(),
        warn: sandbox.stub(),
        error: sandbox.stub(),
      },
      s3: {
        s3Client: { send: s3Send },
        PutObjectCommand: function PutObjectCommand(input) {
          this.input = input;
          this.type = 'put';
        },
        GetObjectCommand: function GetObjectCommand(input) {
          this.input = input;
          this.type = 'get';
        },
      },
    };
  });

  afterEach(() => sandbox.restore());

  it('writes an encrypted, contextual dismissal record per card', async () => {
    const result = await handlePromptStrategyFeedback(context, site);

    expect(result.status).to.equal(202);
    expect(s3Send).to.have.been.calledTwice;
    expect(s3Send.firstCall.args[0].input.Key).to.equal(
      `product_feedback/prompt_strategy/idempotency/${EVENT_ID}.json`,
    );
    const command = s3Send.secondCall.args[0];
    expect(command.input).to.include({
      Bucket: 'learning-bucket',
      ContentType: 'application/json',
      ServerSideEncryption: 'AES256',
      IfNoneMatch: '*',
    });
    expect(command.input.Key).to.match(
      new RegExp(`^product_feedback/prompt_strategy/semrush/paid/\\d{4}-\\d{2}-\\d{2}/\\d{17}_${EVENT_ID}\\.json$`),
    );
    const record = JSON.parse(command.input.Body);
    expect(record).to.deep.include({
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'prompt_strategy',
      feedbackScope: 'recommendation_dismissal',
      action: 'dismiss',
      source: 'semrush',
      cardId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      promptCount: 12,
      reason: 'already_covered',
      note: 'We already track these topics in our library.',
      cardTitle: 'Own the trail-running conversation',
      priority: 0,
      group: 'Trail running topics',
      organizationId: ORG_ID,
      customerName: 'Sample Customer',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Sample Brand',
      tier: 'paid',
    });
    expect(record.abv_id).to.equal(ABV_ID);
  });

  it('stores the card prompt texts, redacted like the note', async () => {
    const result = await handlePromptStrategyFeedback({
      ...context,
      data: {
        ...context.data,
        prompts: [
          { text: 'best espresso machine for beginners' },
          { text: 'Credential AKIAABCDEFGHIJKLMNOP worth tracking' },
        ],
      },
    }, site);

    expect(result.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    expect(record.prompts).to.have.lengthOf(2);
    expect(record.prompts[0]).to.deep.equal({ text: 'best espresso machine for beginners' });
    expect(record.prompts[1].text).to.contain('[[REDACTED:aws_access_key]]');
  });

  it('rejects malformed prompt lists, one assertion per case', async () => {
    const invalid = [
      ['non-array', { ...context.data, prompts: 'not-an-array' }],
      ['empty text', { ...context.data, prompts: [{ text: '' }] }],
      ['blank text', { ...context.data, prompts: [{ text: '   ' }] }],
      ['extra field', { ...context.data, prompts: [{ text: 'ok', extra: true }] }],
      ['missing text', { ...context.data, prompts: [{}] }],
      ['over the cap', { ...context.data, prompts: Array.from({ length: 501 }, () => ({ text: 'p' })) }],
    ];

    for (const [name, data] of invalid) {
      // eslint-disable-next-line no-await-in-loop
      const result = await handlePromptStrategyFeedback({ ...context, data }, site);
      expect(result.status, name).to.equal(400);
    }
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects an oversized prompts payload and logs pre-scrub hits to the metric', async () => {
    const oversized = await handlePromptStrategyFeedback({
      ...context,
      data: {
        ...context.data,
        prompts: Array.from({ length: 500 }, (_, i) => ({ text: `prompt ${i} ${'x'.repeat(2500)}` })),
      },
    }, site);
    expect(oversized.status).to.equal(400);
    expect((await oversized.json()).message).to.match(/total size/);

    s3Send.resetHistory();
    const withSecret = await handlePromptStrategyFeedback({
      ...context,
      data: {
        ...context.data,
        eventId: '44444444-4444-4444-8444-444444444444',
        prompts: [{ text: 'track AKIAABCDEFGHIJKLMNOP please' }],
      },
    }, site);
    expect(withSecret.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    expect(record.prompts[0].text).to.contain('[[REDACTED:aws_access_key]]');
    expect(context.log.info).to.have.been.calledWithMatch(
      'prompt_strategy_feedback.scrub_hit_total',
    );
  });

  it('truncates over-length prompt text instead of rejecting the dismissal', async () => {
    const result = await handlePromptStrategyFeedback({
      ...context,
      data: { ...context.data, prompts: [{ text: 'x'.repeat(1200) }] },
    }, site);

    expect(result.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    expect(record.prompts[0].text).to.have.lengthOf(1000);
  });

  it('trims prompt text and omits the field for an empty prompts array', async () => {
    const padded = await handlePromptStrategyFeedback({
      ...context,
      data: { ...context.data, prompts: [{ text: '  padded  ' }] },
    }, site);
    expect(padded.status).to.equal(202);
    expect(JSON.parse(s3Send.secondCall.args[0].input.Body).prompts[0].text).to.equal('padded');

    s3Send.resetHistory();
    const empty = await handlePromptStrategyFeedback({
      ...context,
      data: {
        ...context.data,
        prompts: [],
        eventId: '55555555-5555-4555-8555-555555555555',
      },
    }, site);
    expect(empty.status).to.equal(202);
    expect(JSON.parse(s3Send.secondCall.args[0].input.Body)).to.not.have.property('prompts');
  });

  describe('internal writer flag', () => {
    let eventCounter = 0;
    const submitWith = async (profile) => {
      eventCounter += 1;
      const ctx = {
        ...context,
        data: {
          ...context.data,
          eventId: `99999999-9999-4999-8999-${String(eventCounter).padStart(12, '0')}`,
        },
        attributes: { authInfo: { getProfile: () => profile } },
      };
      s3Send.resetHistory();
      const result = await handlePromptStrategyFeedback(ctx, site);
      expect(result.status).to.equal(202);
      return JSON.parse(s3Send.secondCall.args[0].input.Body);
    };

    it('is false for an alias-shaped profile (real token shape: email carries the id)', async () => {
      const record = await submitWith({
        user_id: 'employee@AdobeID', sub: 'employee@AdobeID', email: 'employee@AdobeID',
      });
      expect(record.internal).to.equal(false);
    });

    it('is true when preferred_username carries an adobe.com address', async () => {
      const record = await submitWith({
        user_id: 'employee@AdobeID',
        sub: 'employee@AdobeID',
        email: 'employee@AdobeID',
        preferred_username: 'employee@adobe.com',
      });
      expect(record.internal).to.equal(true);
      // The writer's email is stored in `submitter` by design (identifiable
      // feedback, per the 2026-10-21 management decision); the internal flag
      // is what readers use for filtering, not a privacy boundary.
      expect(record.submitter).to.deep.include({ email: 'employee@adobe.com' });
    });

    it('is false when the profile has no address at all', async () => {
      const record = await submitWith({ user_id: 'employee@AdobeID' });
      expect(record.internal).to.equal(false);
    });

    it('matches the adobe.com domain exactly, case-insensitively', async () => {
      const cases = [
        ['EMPLOYEE@ADOBE.COM', true],
        ['a@notadobe.com', false],
        ['a@adobe.com.au', false],
        ['a@sub.adobe.com', false],
      ];
      for (const [address, expected] of cases) {
        // eslint-disable-next-line no-await-in-loop
        const record = await submitWith({ user_id: 'employee@AdobeID', preferred_username: address });
        expect(record.internal, address).to.equal(expected);
      }
    });
  });

  describe('tierDetail', () => {
    let eventCounter = 100;
    const submitWithTier = async (tier) => {
      eventCounter += 1;
      context.dataAccess.Entitlement.findByOrganizationIdAndProductCode.resolves(
        tier === null ? null : { getTier: () => tier },
      );
      const ctx = {
        ...context,
        data: {
          ...context.data,
          eventId: `88888888-8888-4888-8888-${String(eventCounter).padStart(12, '0')}`,
        },
      };
      s3Send.resetHistory();
      const result = await handlePromptStrategyFeedback(ctx, site);
      expect(result.status).to.equal(202);
      return JSON.parse(s3Send.secondCall.args[0].input.Body);
    };

    it('keeps the collapsed tier and adds the raw entitlement tier', async () => {
      expect(await submitWithTier('PAID')).to.include({ tier: 'paid', tierDetail: 'paid' });
      expect(await submitWithTier('FREE_TRIAL')).to.include({ tier: 'free', tierDetail: 'free_trial' });
    });

    it('omits tierDetail when the org has no entitlement', async () => {
      const record = await submitWithTier(null);
      expect(record.tier).to.equal('free');
      expect(record).to.not.have.property('tierDetail');
    });
  });

  it('records the writer identity: user id always, email when resolvable', async () => {
    const result = await handlePromptStrategyFeedback(context, site);
    expect(result.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    // The fixture profile has user_id and an alias-shaped email.
    expect(record.submitter).to.deep.equal({ userId: 'user-123@AdobeID' });
  });

  describe('submitter email resolution', () => {
    let counter = 0;
    const submitProfile = async (profile) => {
      counter += 1;
      const ctx = {
        ...context,
        data: {
          ...context.data,
          eventId: `77777777-7777-4777-8777-${String(counter).padStart(12, '0')}`,
        },
        attributes: { authInfo: { getProfile: () => profile } },
      };
      s3Send.resetHistory();
      const result = await handlePromptStrategyFeedback(ctx, site);
      expect(result.status).to.equal(202);
      return JSON.parse(s3Send.secondCall.args[0].input.Body);
    };

    it('prefers trial_email over preferred_username', async () => {
      const record = await submitProfile({
        user_id: 'employee@AdobeID',
        trial_email: 'trial@example.com',
        preferred_username: 'user@example.com',
        email: 'employee@AdobeID',
      });
      expect(record.submitter).to.deep.equal({ userId: 'employee@AdobeID', email: 'trial@example.com' });
    });

    it('stores no email when the only address-like value is the IMS alias in email', async () => {
      const record = await submitProfile({ user_id: 'employee@AdobeID', email: 'employee@AdobeID' });
      expect(record.submitter).to.deep.equal({ userId: 'employee@AdobeID' });
    });

    it('never stores a real-looking address that is only in the email field', async () => {
      const record = await submitProfile({ user_id: 'employee@AdobeID', email: 'someone@example.com' });
      expect(record.submitter).to.deep.equal({ userId: 'employee@AdobeID' });
    });

    it('does not store an Enterprise alias that arrives in email', async () => {
      const record = await submitProfile({
        user_id: 'a1b2c3d4e5f6@1a2b3c4d5e6f7a8b9c0d1e2f.e',
        email: 'a1b2c3d4e5f6@1a2b3c4d5e6f7a8b9c0d1e2f.e',
      });
      expect(record.submitter).to.deep.equal({ userId: 'a1b2c3d4e5f6@1a2b3c4d5e6f7a8b9c0d1e2f.e' });
    });

    it('stores a padded trial_email trimmed', async () => {
      const record = await submitProfile({ user_id: 'employee@AdobeID', trial_email: '  trial@example.com  ' });
      expect(record.submitter.email).to.equal('trial@example.com');
    });

    it('falls through to preferred_username when trial_email is not an address', async () => {
      const record = await submitProfile({
        user_id: 'employee@AdobeID',
        trial_email: 'not an address',
        preferred_username: 'user@example.com',
      });
      expect(record.submitter.email).to.equal('user@example.com');
    });

    it('drops an email longer than 254 characters', async () => {
      const record = await submitProfile({
        user_id: 'employee@AdobeID',
        preferred_username: `${'a'.repeat(250)}@example.com`,
      });
      expect(record.submitter).to.deep.equal({ userId: 'employee@AdobeID' });
    });

    it('marks an Adobe address that appears only in email as internal, without storing it', async () => {
      const record = await submitProfile({ user_id: 'employee@AdobeID', email: 'employee@adobe.com' });
      expect(record.internal).to.equal(true);
      expect(record.submitter).to.deep.equal({ userId: 'employee@AdobeID' });
    });
  });

  it('records the email when the profile carries a real address', async () => {
    const withEmail = {
      ...context,
      data: { ...context.data, eventId: '66666666-6666-4666-8666-666666666666' },
      attributes: {
        authInfo: {
          getProfile: () => ({
            user_id: 'employee@AdobeID',
            preferred_username: 'employee@adobe.com',
          }),
        },
      },
    };
    const result = await handlePromptStrategyFeedback(withEmail, site);
    expect(result.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    expect(record.submitter).to.deep.equal({
      userId: 'employee@AdobeID',
      email: 'employee@adobe.com',
    });
  });

  it('accepts a dismissal with neither reason, note, nor card extras', async () => {
    const result = await handlePromptStrategyFeedback({
      ...context,
      data: {
        eventId: EVENT_ID,
        action: 'dismiss',
        source: 'gsc',
        cardId: 'gsc-brand_awareness',
        promptCount: 3,
      },
    }, site);

    expect(result.status).to.equal(202);
    const command = s3Send.secondCall.args[0];
    expect(command.input.Key).to.match(
      /^product_feedback\/prompt_strategy\/gsc\/paid\//,
    );
    const record = JSON.parse(command.input.Body);
    expect(record).not.to.have.property('reason');
    expect(record).not.to.have.property('note');
    expect(record).not.to.have.property('cardTitle');
    expect(record).not.to.have.property('priority');
    expect(record).not.to.have.property('group');
  });

  it('redacts secrets from the note and the card fields', async () => {
    const result = await handlePromptStrategyFeedback({
      ...context,
      data: {
        ...context.data,
        note: `Bearer ${'a'.repeat(20)}`,
        cardTitle: 'Credential AKIAABCDEFGHIJKLMNOP',
      },
    }, site);

    expect(result.status).to.equal(202);
    const record = JSON.parse(s3Send.secondCall.args[0].input.Body);
    expect(record.note).to.contain('[[REDACTED:bearer_token]]');
    expect(record.cardTitle).to.contain('[[REDACTED:aws_access_key]]');
    expect(context.log.info).to.have.been.calledWithMatch('prompt_strategy_feedback.scrub_hit_total');
  });

  it('rejects unsupported or invalid request-level fields before writing', async () => {
    const invalidRequests = [
      { ...context.data, eventId: 'bad' },
      { ...context.data, eventId: 42 },
      { ...context.data, action: 'hide' },
      { ...context.data, source: 'other' },
      { ...context.data, cardId: '' },
      { ...context.data, cardId: '   ' },
      { ...context.data, cardId: 42 },
      { ...context.data, cardId: 'x'.repeat(257) },
      { ...context.data, promptCount: 0 },
      { ...context.data, promptCount: 1.5 },
      { ...context.data, promptCount: 'twelve' },
      { ...context.data, promptCount: 10001 },
      { ...context.data, reason: 'no_reason' },
      { ...context.data, priority: -1 },
      { ...context.data, priority: 1.5 },
      { ...context.data, priority: 100001 },
      { ...context.data, note: 42 },
      { ...context.data, cardTitle: 42 },
      { ...context.data, group: 42 },
      { ...context.data, unexpected: true },
    ];

    const results = await Promise.all(invalidRequests.map((data) => (
      handlePromptStrategyFeedback({ ...context, data }, site)
    )));

    expect(results.every((result) => result.status === 400)).to.be.true;
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects a non-object body', async () => {
    const result = await handlePromptStrategyFeedback({ ...context, data: 'nope' }, site);

    expect(result.status).to.equal(400);
    expect(s3Send).not.to.have.been.called;
  });

  it('rejects overlong free-text fields with 413', async () => {
    const overlong = [
      { ...context.data, note: 'x'.repeat(501) },
      { ...context.data, cardTitle: 'x'.repeat(1001) },
      { ...context.data, group: 'x'.repeat(2049) },
    ];

    const results = await Promise.all(overlong.map((data) => (
      handlePromptStrategyFeedback({ ...context, data }, site)
    )));

    expect(results.map((result) => result.status)).to.deep.equal([413, 413, 413]);
    expect(s3Send).not.to.have.been.called;
  });

  it('fails closed when shared storage configuration is missing', async () => {
    const result = await handlePromptStrategyFeedback({
      ...context,
      env: { ...context.env, ABV_ID_HASH_SALT: undefined },
    }, site);

    expect(result.status).to.equal(500);
    expect(s3Send).not.to.have.been.called;
  });

  it('returns a generic error when the S3 write fails', async () => {
    s3Send.rejects(new Error('secret bucket detail'));

    const result = await handlePromptStrategyFeedback(context, site);

    expect(result.status).to.equal(500);
    expect((await result.json()).message).to.equal('Unable to submit feedback');
  });

  it('treats a matching stored marker as an idempotent retry', async () => {
    const storedRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'prompt_strategy',
      feedbackScope: 'recommendation_dismissal',
      action: 'dismiss',
      source: 'semrush',
      cardId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      promptCount: 12,
      reason: 'already_covered',
      note: 'We already track these topics in our library.',
      id: EVENT_ID,
      timestamp: '2026-10-06T12:00:00.000Z',
      abv_id: ABV_ID,
      organizationId: ORG_ID,
      customerName: 'Sample Customer',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Sample Brand',
      tier: 'paid',
    };
    s3Send.callsFake((command) => {
      if (command.type === 'put' && command.input.IfNoneMatch === '*') {
        const error = new Error('already exists');
        error.name = 'PreconditionFailed';
        return Promise.reject(error);
      }
      if (command.type === 'get') {
        return Promise.resolve({
          Body: { transformToString: async () => JSON.stringify(storedRecord) },
        });
      }
      return Promise.resolve({});
    });

    const result = await handlePromptStrategyFeedback(context, site);

    expect(result.status).to.equal(202);
    // Marker put (412), marker get, record put from the stored record's timestamp.
    expect(s3Send).to.have.been.calledThrice;
    const command = s3Send.thirdCall.args[0];
    expect(command.input.Key).to.match(
      new RegExp(`^product_feedback/prompt_strategy/semrush/paid/2026-10-06/\\d{17}_${EVENT_ID}\\.json$`),
    );
  });

  it('rejects a retry whose eventId was used for a different dismissal', async () => {
    const storedRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'prompt_strategy',
      feedbackScope: 'recommendation_dismissal',
      action: 'dismiss',
      source: 'semrush',
      cardId: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
      promptCount: 5,
      reason: 'already_covered',
      note: 'We already track these topics in our library.',
      id: EVENT_ID,
      timestamp: '2026-10-06T12:00:00.000Z',
      abv_id: ABV_ID,
      organizationId: ORG_ID,
      customerName: 'Sample Customer',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Sample Brand',
      tier: 'paid',
    };
    s3Send.callsFake((command) => {
      if (command.type === 'put' && command.input.IfNoneMatch === '*') {
        const error = new Error('already exists');
        error.name = 'PreconditionFailed';
        return Promise.reject(error);
      }
      if (command.type === 'get') {
        return Promise.resolve({
          Body: { transformToString: async () => JSON.stringify(storedRecord) },
        });
      }
      return Promise.resolve({});
    });

    const result = await handlePromptStrategyFeedback(context, site);

    expect(result.status).to.equal(500);
    expect((await result.json()).message).to.equal('Unable to submit feedback');
  });

  it('rejects a retry that keeps the eventId but changes the reason', async () => {
    const storedRecord = {
      schemaVersion: 1,
      recordType: 'product_feedback',
      surface: 'prompt_strategy',
      feedbackScope: 'recommendation_dismissal',
      action: 'dismiss',
      source: 'semrush',
      cardId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      promptCount: 12,
      reason: 'too_generic',
      note: 'We already track these topics in our library.',
      id: EVENT_ID,
      timestamp: '2026-10-06T12:00:00.000Z',
      abv_id: ABV_ID,
      organizationId: ORG_ID,
      customerName: 'Sample Customer',
      imsOrgId: 'ABC@AdobeOrg',
      siteId: SITE_ID,
      brandId: BRAND_ID,
      brand: 'Sample Brand',
      tier: 'paid',
    };
    s3Send.callsFake((command) => {
      if (command.type === 'put' && command.input.IfNoneMatch === '*') {
        const error = new Error('already exists');
        error.name = 'PreconditionFailed';
        return Promise.reject(error);
      }
      if (command.type === 'get') {
        return Promise.resolve({
          Body: { transformToString: async () => JSON.stringify(storedRecord) },
        });
      }
      return Promise.resolve({});
    });

    const result = await handlePromptStrategyFeedback(context, site);

    expect(result.status).to.equal(500);
  });

  it('returns 400 when the request has no body at all', async () => {
    const result = await handlePromptStrategyFeedback({ ...context, data: undefined }, site);

    expect(result.status).to.equal(400);
    expect(s3Send).not.to.have.been.called;
  });
});
