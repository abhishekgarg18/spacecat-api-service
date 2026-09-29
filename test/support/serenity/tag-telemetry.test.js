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
  logCustomTagCreatedEvent,
  logTagSearchEvent,
} from '../../../src/support/serenity/tag-telemetry.js';

function eventPayload(log, label) {
  expect(log.info).to.have.been.calledOnce;
  const [line] = log.info.firstCall.args;
  expect(line).to.match(new RegExp(`^${label} `));
  return JSON.parse(line.slice(label.length + 1));
}

describe('serenity tag telemetry', () => {
  describe('logCustomTagCreatedEvent', () => {
    ['category', 'tag'].forEach((dimension) => {
      it(`emits the allowlisted payload for customer-authored ${dimension} values`, () => {
        const log = { info: sinon.stub() };

        logCustomTagCreatedEvent(log, {
          organizationId: 'org-1',
          brandId: 'brand-1',
          siteId: null,
          workspaceMode: 'subworkspace',
          geoTargetId: 2840,
          languageCode: 'en',
          dimension,
          name: 'private-name',
          query: 'private-query',
        });

        expect(eventPayload(log, 'Serenity custom tag created')).to.deep.equal({
          event: 'serenity.custom_tag.created',
          organizationId: 'org-1',
          brandId: 'brand-1',
          siteId: null,
          workspaceMode: 'subworkspace',
          geoTargetId: 2840,
          languageCode: 'en',
          dimension,
        });
      });
    });

    ['intent', 'origin', 'type', 'source', 'unknown'].forEach((dimension) => {
      it(`does not emit for non-customer-authored ${dimension} values`, () => {
        const log = { info: sinon.stub() };

        logCustomTagCreatedEvent(log, {
          organizationId: 'org-1',
          brandId: 'brand-1',
          siteId: 'site-1',
          workspaceMode: 'flat',
          geoTargetId: 2840,
          languageCode: 'en',
          dimension,
        });

        expect(log.info).to.not.have.been.called;
      });
    });
  });

  describe('logTagSearchEvent', () => {
    [
      { status: 200, outcome: 'success' },
      { status: 404, outcome: 'client_error' },
      { status: 500, outcome: 'server_error' },
    ].forEach(({ status, outcome }) => {
      it(`maps HTTP ${status} to ${outcome}`, () => {
        const log = { info: sinon.stub() };

        logTagSearchEvent(log, {
          organizationId: 'org-1',
          brandId: 'brand-1',
          siteId: 'site-1',
          workspaceMode: 'flat',
          page: 'first',
          httpStatus: status,
          durationMs: 17,
        });

        expect(eventPayload(log, 'Serenity tag search')).to.deep.equal({
          event: 'serenity.tag_search.completed',
          organizationId: 'org-1',
          brandId: 'brand-1',
          siteId: 'site-1',
          workspaceMode: 'flat',
          outcome,
          page: 'first',
          httpStatus: status,
          durationMs: 17,
        });
      });
    });

    [
      { value: 0, bucket: '0' },
      { value: 1, bucket: '1' },
      { value: 2, bucket: '2-10' },
      { value: 10, bucket: '2-10' },
      { value: 11, bucket: '11-100' },
      { value: 100, bucket: '11-100' },
      { value: 101, bucket: '101-1000' },
      { value: 1000, bucket: '101-1000' },
      { value: 1001, bucket: '1001-10000' },
      { value: 10000, bucket: '1001-10000' },
      { value: 10001, bucket: '10001+' },
    ].forEach(({ value, bucket }) => {
      it(`buckets count ${value} as ${bucket}`, () => {
        const log = { info: sinon.stub() };

        logTagSearchEvent(log, {
          organizationId: null,
          brandId: null,
          siteId: null,
          workspaceMode: 'unknown',
          page: 'subsequent',
          httpStatus: 200,
          durationMs: 3,
          treeNodeCount: value,
        });

        const payload = eventPayload(log, 'Serenity tag search');
        expect(payload.treeNodeBucket).to.equal(bucket);
      });
    });

    [
      { label: 'negative', value: -1 },
      { label: 'NaN', value: Number.NaN },
      { label: 'undefined', value: undefined },
    ].forEach(({ label, value }) => {
      it(`omits ${label} counts`, () => {
        const log = { info: sinon.stub() };

        logTagSearchEvent(log, {
          organizationId: null,
          brandId: null,
          siteId: null,
          workspaceMode: 'unknown',
          page: 'first',
          httpStatus: 500,
          durationMs: 5,
          treeNodeCount: value,
          query: 'private-query',
          name: 'private-name',
        });

        const payload = eventPayload(log, 'Serenity tag search');
        expect(payload).to.not.have.property('treeNodeBucket');
        expect(JSON.stringify(payload)).to.not.include('private-query');
        expect(JSON.stringify(payload)).to.not.include('private-name');
      });
    });
  });
});
