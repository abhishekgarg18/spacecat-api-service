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
import { storeProductFeedback } from '../../src/support/product-feedback.js';

const EVENT_ID = '11111111-1111-4111-8111-111111111111';

describe('storeProductFeedback internal flag', () => {
  let sandbox;
  let puts;
  let site;

  const makeContext = (profile) => {
    puts = [];
    return {
      env: { ABV_LEARNING_DATA_BUCKET: 'bucket', ABV_ID_HASH_SALT: 'salt' },
      s3: {
        s3Client: { send: async (command) => { puts.push(command.input); } },
        PutObjectCommand: function PutObjectCommand(input) { this.input = input; },
        GetObjectCommand: function GetObjectCommand(input) { this.input = input; },
      },
      attributes: { authInfo: { getProfile: () => profile } },
      log: { warn: sandbox.stub(), info: sandbox.stub(), error: sandbox.stub() },
      dataAccess: {
        Organization: { findById: async () => ({ getName: () => 'Org', getImsOrgId: () => 'ims@AdobeOrg' }) },
        Entitlement: { findByOrganizationIdAndProductCode: async () => ({ getTier: () => 'PAID' }) },
      },
    };
  };

  const store = async (profile, extra = {}) => {
    const context = makeContext(profile);
    const response = await storeProductFeedback(context, site, {
      eventId: EVENT_ID,
      brand: { id: 'brand-1', name: 'Brand' },
      prefix: 'product_feedback/test',
      recordFields: { surface: 'test' },
      note: '',
      markerMatches: () => true,
      buildRecordKey: (record) => `product_feedback/test/${record.id}.json`,
      logName: 'Test',
      metricName: 'test_feedback',
      unavailableMessage: 'unavailable',
      failureMessage: 'failed',
      ...extra,
    });
    expect(response.status).to.equal(202);
    return JSON.parse(puts[puts.length - 1].Body);
  };

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    site = { getId: () => 'site-1', getOrganizationId: () => 'org-1' };
  });

  afterEach(() => sandbox.restore());

  it('marks an Adobe address as internal and leaves other writers as customers by default', async () => {
    expect((await store({ user_id: 'a@AdobeID', preferred_username: 'a@adobe.com' })).internal).to.equal(true);
    expect((await store({ user_id: 'b@AdobeID', preferred_username: 'b@example.com' })).internal).to.equal(false);
  });

  it('also marks a writer internal when their user id carries a named staff suffix', async () => {
    const suffixes = { internalUserIdSuffixes: ['@STAFF-DIRECTORY.e'] };
    const staff = await store({ user_id: 'abc123@staff-directory.e' }, suffixes);
    expect(staff.internal).to.equal(true);
    expect(staff.submitter).to.deep.equal({ userId: 'abc123@staff-directory.e' });
    expect((await store({ user_id: 'abc123@other-directory.e' }, suffixes)).internal).to.equal(false);
  });

  it('does not treat a user id suffix as staff unless the surface asks for it', async () => {
    expect((await store({ user_id: 'abc123@staff-directory.e' })).internal).to.equal(false);
  });
});

describe('storeProductFeedback afterPersist result', () => {
  const site = { getId: () => 'site-1', getOrganizationId: () => 'org-1' };
  const context = () => ({
    env: { ABV_LEARNING_DATA_BUCKET: 'bucket', ABV_ID_HASH_SALT: 'salt' },
    s3: {
      s3Client: { send: async () => {} },
      PutObjectCommand: function PutObjectCommand(input) { this.input = input; },
      GetObjectCommand: function GetObjectCommand(input) { this.input = input; },
    },
    attributes: { authInfo: { getProfile: () => ({ user_id: 'a@AdobeID' }) } },
    log: { warn: sinon.stub(), info: sinon.stub(), error: sinon.stub() },
    dataAccess: {
      Organization: { findById: async () => ({ getName: () => 'Org', getImsOrgId: () => 'ims@AdobeOrg' }) },
      Entitlement: { findByOrganizationIdAndProductCode: async () => ({ getTier: () => 'PAID' }) },
    },
  });
  const store = (afterPersist) => storeProductFeedback(context(), site, {
    eventId: EVENT_ID,
    brand: { id: 'brand-1', name: 'Brand' },
    prefix: 'product_feedback/test',
    recordFields: { surface: 'test' },
    note: '',
    markerMatches: () => true,
    buildRecordKey: (record) => `product_feedback/test/${record.id}.json`,
    afterPersist,
    logName: 'Test',
    metricName: 'test_feedback',
    unavailableMessage: 'unavailable',
    failureMessage: 'failed',
  });

  it('merges an object returned by afterPersist into the 202 body, keeping the event id', async () => {
    const response = await store(async (record) => ({ state: { at: record.timestamp }, id: 'ignored' }));
    expect(response.status).to.equal(202);
    const body = await response.json();
    expect(body.id).to.equal(EVENT_ID);
    expect(body.state.at).to.match(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('ignores a non-object afterPersist result', async () => {
    for (const result of [undefined, null, 'x', ['a']]) {
      // eslint-disable-next-line no-await-in-loop
      const body = await (await store(async () => result)).json();
      expect(body).to.deep.equal({ id: EVENT_ID });
    }
  });
});
