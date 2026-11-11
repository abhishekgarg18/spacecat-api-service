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
import { ImsClient } from '@adobe-aem-sites/spacecat-shared-ims-client';
import { SemrushRbacClient } from '@adobe-aem-sites/spacecat-shared-semrush-rbac-client';
import { POSTGREST_WRITER_JWT } from '../postgrest-jwt.js';
import {
  ORG_1_ID,
  ORG_1_IMS_ORG_ID,
  ORG_3_IMS_ORG_ID,
  BRAND_1_ID,
  STATE_ACCESS_MAPPINGS_IMS_ORG_ID,
  STATE_ACCESS_MAPPINGS_BRAND_ID,
  STATE_ACCESS_MAPPINGS_WORKSPACE_ID,
  STATE_ACCESS_MAPPINGS_MANAGED_WORKSPACE_ID,
  STATE_ACCESS_MAPPINGS_NO_WORKSPACE_BRAND_ID,
  SERENITY_MOCK_WORKSPACE_ID,
  MANAGED_BRAND_ID,
  UNMANAGED_BRAND_ID,
  UNMANAGED_MAPPING_ID,
} from '../seed-ids.js';
import { startSemrushRbacMock, trustSemrushRbacMock } from '../helpers/semrush-rbac-mock.js';
import { SQS } from '../../../../src/support/sqs.js';

/**
 * Asserts a value is a parseable ISO 8601 timestamp. Unlike the shared
 * `expectISOTimestamp` helper (which requires a `Z` suffix), this accepts the
 * `+00:00` offset form that PostgREST returns for `timestamptz` columns — the
 * state-access-mapping DTO passes those values through unmodified.
 *
 * @param {*} value - the value to check
 * @param {string} label - field label for assertion messages
 */
function expectIsoTimestamp(value, label = 'timestamp') {
  expect(value, label).to.be.a('string');
  expect(Number.isNaN(Date.parse(value)), `${label} should be a valid ISO 8601 timestamp`)
    .to.equal(false);
}

function sameMillisecondDifferentTimestamp(value) {
  const match = value.match(/^(.*?)(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/);
  expect(match, 'updatedAt should include a supported timezone').to.not.equal(null);
  const fraction = (match[2] ?? '').padEnd(6, '0').slice(0, 6);
  const lastDigit = fraction[5] === '9' ? '8' : '9';
  return `${match[1]}.${fraction.slice(0, 5)}${lastDigit}${match[3]}`;
}

// The wiring seeds real brands and primary sites for synchronized LLMO writes.
const BRAND_RESOURCE_ID = BRAND_1_ID;
const BRAND_RESOURCE_ID_2 = BRAND_1_ID;
const BRAND_RESOURCE_ID_3 = STATE_ACCESS_MAPPINGS_BRAND_ID;
const BRAND_WITHOUT_SUB_WORKSPACE_ID = STATE_ACCESS_MAPPINGS_NO_WORKSPACE_BRAND_ID;
const SITE_RESOURCE_ID = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a';

// A trial customer's org, deliberately DIFFERENT from any test persona's tenant
// so the admin-backend-create tests prove the org is taken from the payload
// (not from the caller's JWT). The state-access-mapping wiring seeds its
// organization and brand with a real Semrush sub-workspace for synchronization.
const TRIAL_CUSTOMER_ORG = STATE_ACCESS_MAPPINGS_IMS_ORG_ID;
const ADMIN_BASE = '/state/access-mappings/admin';

// Canonical IMS user idents (subject_id for subject_type='user').
const USER_SUBJECT = 'grantee123@AdobeID';
const LEGACY_MAPPING_ID = 'aa000004-0000-4000-8000-000000000004';

const LLMO_CAPS = ['llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure'];
const LLMO_CAPS_UPDATED = [...LLMO_CAPS, 'llmo/can_deploy'];
const LLMO_ADMIN_CAPS = [...LLMO_CAPS_UPDATED, 'llmo/can_manage_users'];

const BASE = '/state/access-mappings';
const HISTORY = '/state/access-mappings/history';

/**
 * Asserts that an object has the state-access-mapping DTO shape (camelCase).
 *
 * @param {object} m - the mapping DTO
 */
function expectMappingDto(m) {
  expect(m).to.be.an('object');
  expect(m.id).to.be.a('string');
  expect(m.subjectType).to.be.oneOf(['user', 'org', 'group']);
  expect(m.subjectId).to.be.a('string');
  expect(m.resourceType).to.be.a('string');
  expect(m.resourceId).to.be.a('string');
  expect(m.imsOrgId).to.be.a('string');
  expect(m.product).to.be.a('string');
  expect(m.grantedCapabilities).to.be.an('array');
  expectIsoTimestamp(m.createdAt, 'createdAt');
}

async function seedMapping({
  id,
  subjectId,
  subjectType = 'user',
  resourceId = BRAND_1_ID,
  grantedCapabilities = LLMO_CAPS,
}) {
  const response = await fetch(`${process.env.POSTGREST_URL}/facs_access_mappings`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${POSTGREST_WRITER_JWT}`,
      'content-type': 'application/json',
      prefer: 'return=minimal',
    },
    body: JSON.stringify({
      id,
      subject_type: subjectType,
      subject_id: subjectId,
      resource_type: 'brand',
      resource_id: resourceId,
      ims_org_id: ORG_1_IMS_ORG_ID,
      product: 'LLMO',
      granted_capabilities: grantedCapabilities,
      created_by: 'seed',
    }),
  });
  expect(response.ok, 'legacy mapping fixture should be inserted').to.equal(true);
}

/**
 * Shared StateAccessMappings endpoint tests.
 *
 * Exercises the full PostgREST round-trip for the hybrid-model state layer:
 * create / list / patch (including updatedAt preconditions and empty-to-remove-
 * access) / history, plus validation and create-only duplicate semantics.
 *
 * Persona split: **writes** (POST / PATCH / DELETE) use `facsManager` — a
 * non-admin, org-wide FACS `can_manage_users` holder. Internal admins may
 * CREATE only for resources that belong to their own org (`requireAdminResourceInOrg`),
 * which these tests can't exercise without seeding real brand/site rows; a
 * non-admin manager has no such resource-existence dependency, so it drives the
 * write flow. **Reads** use `admin` (still permitted, and keeps admin-read
 * coverage). Both personas share the same org, so rows written by one are
 * visible to the other. The controller logic and the real `facs_access_mappings`
 * table are what's under test here, not the capability gate (covered by the
 * facsWrapper suite).
 *
 * @param {() => object} getHttpClient - Getter returning the initialized HTTP client
 * @param {() => Promise<void>} resetData - Truncates all data and re-seeds baseline
 */
export default function stateAccessMappingsTests(getHttpClient, resetData) {
  describe('StateAccessMappings', () => {
    let sandbox;
    let membership;
    let profile;
    let semrushRbacMock;
    let notificationPersistence;
    let notificationSyncOrder;

    before(async () => {
      semrushRbacMock = await startSemrushRbacMock();
    });

    after(async () => {
      if (semrushRbacMock) {
        await semrushRbacMock.close();
      }
    });

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      semrushRbacMock.reset();
      notificationPersistence = [];
      notificationSyncOrder = [];
      trustSemrushRbacMock(sandbox);
      // Pin the external IMS boundary; auth, persistence, and auditing use the real stack.
      membership = sandbox.stub(ImsClient.prototype, 'getImsAdminOrganizations').resolves([
        { orgRef: ORG_1_IMS_ORG_ID },
        { orgRef: ORG_3_IMS_ORG_ID },
      ]);
      profile = sandbox.stub(ImsClient.prototype, 'getImsAdminProfile').callsFake(async (userId) => {
        if (userId === process.env.IT_STATE_ACCESS_NOTIFICATION_SUBJECT) {
          const query = new URLSearchParams({
            select: 'id',
            subject_id: `eq.${userId}`,
          });
          const response = await fetch(`${process.env.POSTGREST_URL}/facs_access_mappings?${query}`, {
            headers: { authorization: `Bearer ${POSTGREST_WRITER_JWT}` },
          });
          notificationPersistence.push(response.ok ? await response.json() : null);
          notificationSyncOrder.push(semrushRbacMock.requests.length);
        }
        return {
          email: `${userId.split('@')[0]}@example.com`,
          first_name: 'IT',
          last_name: 'Recipient',
        };
      });
    });

    afterEach(() => sandbox.restore());

    async function withoutSemrushSync(run) {
      const previousQueue = process.env.FULFILLMENT_EVENTS_QUEUE_URL;
      process.env.FULFILLMENT_EVENTS_QUEUE_URL = 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy-fulfillment-events';
      const sendMessage = sandbox.stub(SQS.prototype, 'sendMessage').resolves();
      try {
        await run();
        expect(semrushRbacMock.requests).to.have.lengthOf(0);
        expect(sendMessage.called).to.equal(false);
      } finally {
        if (previousQueue === undefined) {
          delete process.env.FULFILLMENT_EVENTS_QUEUE_URL;
        } else {
          process.env.FULFILLMENT_EVENTS_QUEUE_URL = previousQueue;
        }
      }
    }

    describe('queued Semrush retry after a saved change (LLMO-9009)', () => {
      const QUEUE = 'https://sqs.us-east-1.amazonaws.com/000000000000/dummy-fulfillment-events';
      let previousQueue;
      let sendMessage;

      before(() => resetData());
      after(() => resetData());

      beforeEach(() => {
        previousQueue = process.env.FULFILLMENT_EVENTS_QUEUE_URL;
        process.env.FULFILLMENT_EVENTS_QUEUE_URL = QUEUE;
        // The worker never runs in IT; the queue boundary is the assertion point.
        sendMessage = sandbox.stub(SQS.prototype, 'sendMessage').resolves();
      });

      afterEach(() => {
        if (previousQueue === undefined) {
          delete process.env.FULFILLMENT_EVENTS_QUEUE_URL;
        } else {
          process.env.FULFILLMENT_EVENTS_QUEUE_URL = previousQueue;
        }
      });

      async function createGrant(subjectId, grantedCapabilities) {
        const created = await getHttpClient().facsManager.post(BASE, {
          subjectType: 'user',
          subjectId,
          resourceType: 'brand',
          resourceId: BRAND_1_ID,
          grantedCapabilities,
        });
        expect(created.status).to.equal(201);
        sendMessage.resetHistory();
        return created.body;
      }

      function expectQueued(mapping, cleanup) {
        expect(sendMessage.calledOnce, 'one retry should be queued').to.equal(true);
        const [queueUrl, message] = sendMessage.firstCall.args;
        expect(queueUrl).to.equal(QUEUE);
        expect(message).to.include({
          fulfillment_event_type: 'brand-role-sync',
          owner_id: mapping.imsOrgId,
          ims_org_id: mapping.imsOrgId,
          mapping_id: mapping.id,
          cleanup,
        });
        expect(Object.keys(message)).to.have.members([
          'fulfillment_event_type', 'owner_id', 'ims_org_id', 'mapping_id', 'request_id', 'cleanup',
        ]);
      }

      it('returns 200 and queues a cleanup retry when a saved reduction cannot reach Semrush', async () => {
        const mapping = await createGrant('queuedreduction@AdobeID', LLMO_CAPS);
        semrushRbacMock.failNextMemberOperation(503);
        const response = await getHttpClient().facsManager.patch(`${BASE}/${mapping.id}`, {
          grantedCapabilities: ['llmo/can_view'],
        });

        expect(response.status).to.equal(200);
        expect(response.body.grantedCapabilities).to.deep.equal(['llmo/can_view']);
        expectQueued(mapping, true);
      });

      it('returns 200 and queues a grant retry when a saved upgrade cannot reach Semrush', async () => {
        const mapping = await createGrant('queuedupgrade@AdobeID', ['llmo/can_view']);
        semrushRbacMock.failNextMemberOperation(503);
        const response = await getHttpClient().facsManager.patch(`${BASE}/${mapping.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });

        expect(response.status).to.equal(200);
        expect(response.body.grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        expectQueued(mapping, false);
      });

      it('returns 200 and queues a cleanup retry when a saved revoke cannot reach Semrush', async () => {
        const mapping = await createGrant('queuedrevoke@AdobeID', LLMO_CAPS);
        semrushRbacMock.failNextMemberOperation(503);
        const response = await getHttpClient().facsManager.delete(`${BASE}/${mapping.id}`);

        expect(response.status).to.equal(200);
        expect(response.body.grantedCapabilities).to.deep.equal([]);
        expectQueued(mapping, true);
      });

      it('keeps the 502 and queues nothing when Semrush permanently rejects a saved reduction', async () => {
        const mapping = await createGrant('rejectedreduction@AdobeID', LLMO_CAPS);
        semrushRbacMock.failNextMemberOperation(403);
        const response = await getHttpClient().facsManager.patch(`${BASE}/${mapping.id}`, {
          grantedCapabilities: ['llmo/can_view'],
        });

        expect(response.status).to.equal(502);
        expect(response.body.id).to.equal(mapping.id);
        expect(sendMessage.called).to.equal(false);
      });
    });

    describe('additive brand role synchronization', () => {
      before(() => resetData());
      after(() => resetData());

      it('preserves inherited Semrush Admin while saving a direct Viewer grant and Editor update', async () => {
        const http = getHttpClient();
        semrushRbacMock.seedInheritedAdmin(STATE_ACCESS_MAPPINGS_MANAGED_WORKSPACE_ID, 'inheritedadmin@example.com');
        const offset = semrushRbacMock.requests.length;
        const created = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: 'inheritedadmin@AdobeID',
          resourceType: 'brand',
          resourceId: MANAGED_BRAND_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(created.status).to.equal(201);
        const patched = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS,
          updatedAt: created.body.updatedAt,
        });
        expect(patched.status).to.equal(200);
        expect(patched.body.grantedCapabilities).to.have.members(LLMO_CAPS);
        const requests = semrushRbacMock.requests.slice(offset);
        expect(requests.map(({ method }) => method)).to.deep.equal(['GET', 'GET', 'GET', 'GET']);
        expect(requests.filter(({ pathname }) => pathname.endsWith('/members'))).to.have.lengthOf(2);
      });

      it('upgrades a direct user alongside additive org and group grants without changing them', async () => {
        const http = getHttpClient();
        const inheritedIds = [
          'aa000006-0000-4000-8000-000000000006',
          'aa000007-0000-4000-8000-000000000007',
        ];
        await seedMapping({
          id: inheritedIds[0],
          subjectType: 'group',
          subjectId: '987654321',
          grantedCapabilities: ['llmo/can_view'],
        });
        await seedMapping({
          id: inheritedIds[1],
          subjectType: 'org',
          subjectId: ORG_1_IMS_ORG_ID,
          grantedCapabilities: LLMO_ADMIN_CAPS,
        });
        const subjectId = 'additiveupgrade@AdobeID';
        const created = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId,
          resourceType: 'brand',
          resourceId: BRAND_1_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(created.status).to.equal(201);
        const patched = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS,
          updatedAt: created.body.updatedAt,
        });
        expect(patched.status).to.equal(200);
        expect(patched.body.grantedCapabilities).to.have.members(LLMO_CAPS);
        expect(semrushRbacMock.requests.at(-1).method).to.equal('PATCH');
        expect(semrushRbacMock.requests.at(-1).body).to.deep.equal({
          member: 'additiveupgrade@example.com',
          role: 'role/workspace/editor',
        });
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_1_ID}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items.find(({ id }) => id === inheritedIds[0]).grantedCapabilities)
          .to.deep.equal(['llmo/can_view']);
        expect(listed.body.items.find(({ id }) => id === inheritedIds[1]).grantedCapabilities)
          .to.have.members(LLMO_ADMIN_CAPS);
      });
    });

    describe('best-effort brand-user notification', () => {
      before(() => resetData());

      it('accepts optional role metadata without storing it or blocking writes for invalid roles', async () => {
        const http = getHttpClient();
        const payload = {
          subjectType: 'user',
          subjectId: 'rolemetadata123@AdobeID',
          resourceType: 'brand',
          resourceId: MANAGED_BRAND_ID,
          grantedCapabilities: ['llmo/can_view'],
        };
        const created = await http.facsManager.post(BASE, { ...payload, role: 'owner' });
        expect(created.status).to.equal(201);
        expect(created.body).not.to.have.property('role');
        expect(created.body.grantedCapabilities).to.deep.equal(['llmo/can_view']);

        const patched = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
          role: 'owner',
        });
        expect(patched.status).to.equal(200);
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${MANAGED_BRAND_ID}&subjectType=user&subjectId=${encodeURIComponent(payload.subjectId)}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(1);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        expect(listed.body.items[0]).not.to.have.property('role');

        const updated = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
          role: 'deployer',
        });
        expect(updated.status).to.equal(200);
        expect(updated.body.grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        expect(updated.body).not.to.have.property('role');
      });

      it('persists grants, retries exact POSTs, rejects changed duplicates, and applies PATCH updates', async () => {
        const http = getHttpClient();
        const payload = {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: MANAGED_BRAND_ID,
          grantedCapabilities: LLMO_CAPS,
        };
        const created = await http.facsManager.post(BASE, payload);

        expect(created.status).to.equal(201);
        expectMappingDto(created.body);
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${MANAGED_BRAND_ID}&subjectType=user&subjectId=${encodeURIComponent(USER_SUBJECT)}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(1);
        expect(listed.body.items[0].id).to.equal(created.body.id);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);

        const memberWrite = semrushRbacMock.requests.find(({ method }) => method === 'POST');
        expect(memberWrite).to.include({
          method: 'POST',
          pathname: `/apis/v4/entsol/user-manager/v0/workspaces/${STATE_ACCESS_MAPPINGS_MANAGED_WORKSPACE_ID}/members`,
        });
        expect(memberWrite.body).to.deep.equal({
          members: ['grantee123@example.com'],
          role: 'role/workspace/editor',
        });
        expect(memberWrite.authorization).to.equal('Bearer it-semrush-rbac-token');
        expect(semrushRbacMock.requests.map(({ method }) => method)).to.deep.equal(['GET', 'POST']);

        const retried = await http.facsManager.post(BASE, payload);
        expect(retried.status).to.equal(200);
        expect(retried.body.id).to.equal(created.body.id);
        expect(retried.body.grantedCapabilities).to.have.members(LLMO_CAPS);
        expect(semrushRbacMock.requests.map(({ method }) => method))
          .to.deep.equal(['GET', 'POST', 'GET']);

        const changedPost = await http.facsManager.post(BASE, {
          ...payload,
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(changedPost.status).to.equal(409);
        expect(changedPost.body.id).to.equal(created.body.id);
        const unchanged = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${MANAGED_BRAND_ID}&subjectType=user&subjectId=${encodeURIComponent(USER_SUBJECT)}`,
        );
        expect(unchanged.status).to.equal(200);
        expect(unchanged.body.items).to.have.lengthOf(1);
        expect(unchanged.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);

        const updated = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
          updatedAt: unchanged.body.items[0].updatedAt,
        });
        expect(updated.status).to.equal(200);
        expect(updated.body.id).to.equal(created.body.id);
        expect(updated.body.grantedCapabilities)
          .to.have.members(LLMO_CAPS_UPDATED);
        expect(semrushRbacMock.requests.map(({ method }) => method))
          .to.deep.equal(['GET', 'POST', 'GET', 'GET']);

        const persisted = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${MANAGED_BRAND_ID}&subjectType=user&subjectId=${encodeURIComponent(USER_SUBJECT)}`,
        );
        expect(persisted.status).to.equal(200);
        expect(persisted.body.items).to.have.lengthOf(1);
        expect(persisted.body.items[0].id).to.equal(created.body.id);
        expect(persisted.body.items[0].grantedCapabilities)
          .to.have.members(LLMO_CAPS_UPDATED);
      });

      it('adds a missing Semrush member when ABV updates an existing grant', async () => {
        const http = getHttpClient();
        const created = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: 'missingremote@AdobeID',
          resourceType: 'brand',
          resourceId: MANAGED_BRAND_ID,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(created.status).to.equal(201);
        semrushRbacMock.reset();

        const updated = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(updated.status).to.equal(200);
        expect(updated.body.grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        expect(semrushRbacMock.requests.map(({ method }) => method)).to.deep.equal(['GET', 'POST']);
        expect(semrushRbacMock.requests[1].body).to.deep.equal({
          members: ['missingremote@example.com'],
          role: 'role/workspace/editor',
        });
      });

      it('notifies after persistence and skips notification on an exact POST retry', async () => {
        const http = getHttpClient();
        const subjectId = 'notificationretry@AdobeID';
        const previousTemplate = process.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL;
        const previousSubject = process.env.IT_STATE_ACCESS_NOTIFICATION_SUBJECT;
        process.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL = 'it-template';
        process.env.IT_STATE_ACCESS_NOTIFICATION_SUBJECT = subjectId;
        try {
          const payload = {
            subjectType: 'user',
            subjectId,
            resourceType: 'brand',
            resourceId: BRAND_1_ID,
            grantedCapabilities: LLMO_CAPS,
          };
          const created = await http.facsManager.post(BASE, payload);
          expect(created.status).to.equal(201);
          expect(profile.callCount).to.equal(2);
          expect(notificationPersistence.map((rows) => rows?.length ?? null))
            .to.deep.equal([0, 1]);
          expect(notificationSyncOrder).to.deep.equal([0, 0]);

          const retried = await http.facsManager.post(BASE, payload);
          expect(retried.status).to.equal(200);
          expect(retried.body.id).to.equal(created.body.id);
          expect(profile.callCount).to.equal(3);
          expect(notificationPersistence.map((rows) => rows?.length ?? null))
            .to.deep.equal([0, 1, 1]);
          expect(notificationSyncOrder).to.deep.equal([0, 0, 2]);
        } finally {
          if (previousTemplate === undefined) {
            delete process.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL;
          } else {
            process.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL = previousTemplate;
          }
          if (previousSubject === undefined) {
            delete process.env.IT_STATE_ACCESS_NOTIFICATION_SUBJECT;
          } else {
            process.env.IT_STATE_ACCESS_NOTIFICATION_SUBJECT = previousSubject;
          }
        }
      });

      it('returns 503 without creating a grant when the Semrush RBAC client is not configured', async () => {
        const http = getHttpClient();
        sandbox.stub(SemrushRbacClient, 'createFrom')
          .throws(new TypeError('Synthetic missing Semrush RBAC configuration'));
        const response = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: 'unconfiguredrbac@AdobeID',
          resourceType: 'brand',
          resourceId: BRAND_1_ID,
          grantedCapabilities: LLMO_CAPS,
        });

        expect(response.status).to.equal(503);
        const listed = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=unconfiguredrbac%40AdobeID`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(0);
        expect(semrushRbacMock.requests).to.have.lengthOf(0);
      });

      it('persists and revokes a grant without Semrush sync when the brand has no sub-workspace', async () => {
        const http = getHttpClient();
        await withoutSemrushSync(async () => {
          const response = await http.facsManager.post(BASE, {
            subjectType: 'user',
            subjectId: 'missingworkspace@AdobeID',
            resourceType: 'brand',
            resourceId: BRAND_WITHOUT_SUB_WORKSPACE_ID,
            grantedCapabilities: LLMO_CAPS,
          });
          expect(response.status).to.equal(201);
          const listed = await http.admin.get(
            `${BASE}?subjectType=user&subjectId=missingworkspace%40AdobeID`,
          );
          expect(listed.status).to.equal(200);
          expect(listed.body.items).to.have.lengthOf(1);
          expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);
          const revoked = await http.facsManager.delete(`${BASE}/${response.body.id}`);
          expect(revoked.status).to.equal(200);
          const afterRevoke = await http.admin.get(
            `${BASE}?subjectType=user&subjectId=missingworkspace%40AdobeID`,
          );
          expect(afterRevoke.status).to.equal(200);
          expect(afterRevoke.body.items).to.have.lengthOf(1);
          expect(afterRevoke.body.items[0].grantedCapabilities).to.deep.equal([]);
        });
      });

      it('persists an upgrade without Semrush sync when the brand has no sub-workspace', async () => {
        const http = getHttpClient();
        const mappingId = 'aa000005-0000-4000-8000-000000000005';
        const subjectId = 'upgradepreflight@AdobeID';
        await seedMapping({
          id: mappingId,
          subjectId,
          resourceId: BRAND_WITHOUT_SUB_WORKSPACE_ID,
        });

        await withoutSemrushSync(async () => {
          const response = await http.facsManager.patch(`${BASE}/${mappingId}`, {
            grantedCapabilities: LLMO_CAPS_UPDATED,
          });
          expect(response.status).to.equal(200);
          expect(response.body.id).to.equal(mappingId);
          expect(membership.calledOnce).to.equal(true);
          const listed = await http.admin.get(
            `${BASE}?subjectType=user&subjectId=${encodeURIComponent(subjectId)}`,
          );
          expect(listed.status).to.equal(200);
          expect(listed.body.items).to.have.lengthOf(1);
          expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        });
      });

      it('keeps an upgrade unchanged when its brand cannot be resolved', async () => {
        const http = getHttpClient();
        const mappingId = 'aa000007-0000-4000-8000-000000000007';
        const subjectId = 'missingbrandupgrade@AdobeID';
        await seedMapping({
          id: mappingId,
          subjectId,
          resourceId: 'aa000008-0000-4000-8000-000000000008',
        });
        const response = await http.facsManager.patch(`${BASE}/${mappingId}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(response.status).to.equal(409);
        expect(response.body.id).to.equal(mappingId);
        expect(membership.calledOnce).to.equal(true);
        const listed = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=${encodeURIComponent(subjectId)}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(1);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);
        expect(semrushRbacMock.requests).to.have.lengthOf(0);
      });

      it('returns 502 with the mapping id after persisting a reduced role when Semrush sync fails', async () => {
        const http = getHttpClient();
        const subjectId = 'downgradefailure@AdobeID';
        const created = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId,
          resourceType: 'brand',
          resourceId: BRAND_1_ID,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(created.status).to.equal(201);

        membership.resetHistory();
        semrushRbacMock.failNextMemberOperation(503);
        const response = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: ['llmo/can_view'],
        });

        expect(response.status).to.equal(502);
        expect(response.body.id).to.equal(created.body.id);
        expect(response.body.message)
          .to.equal('Capabilities saved locally; Semrush cleanup failed; reconcile Semrush access manually or use DELETE to remove all access: Synthetic Semrush RBAC failure');
        expect(membership.called).to.equal(false);
        const listed = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=${encodeURIComponent(subjectId)}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(1);
        expect(listed.body.items[0].grantedCapabilities).to.deep.equal(['llmo/can_view']);
      });

      it('retries a saved upgrade through grant synchronization after Semrush sync fails', async () => {
        const http = getHttpClient();
        const subjectId = 'upgraderetry@AdobeID';
        const created = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId,
          resourceType: 'brand',
          resourceId: BRAND_1_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(created.status).to.equal(201);

        semrushRbacMock.failNextMemberOperation(503);
        const failed = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(failed.status).to.equal(502);
        expect(failed.body.id).to.equal(created.body.id);
        expect(failed.body.message).to.contain('Semrush role synchronization failed');

        const retry = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(retry.status).to.equal(200);
        expect(retry.body.grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        expect(semrushRbacMock.requests.at(-1).method).to.equal('PATCH');
        expect(semrushRbacMock.requests.at(-1).body.role).to.equal('role/workspace/editor');
      });

      it('rejects an unconfirmed recipient before inserting a binding', async () => {
        membership.resolves([]);
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_3,
          grantedCapabilities: LLMO_CAPS,
        });

        expect(res.status).to.equal(403);
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID_3}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(0);
      });

      [403, 502].forEach((status) => {
        it(`preserves stored capabilities when an upgrade fails PATCH membership verification (${status})`, async () => {
          const http = getHttpClient();
          const subjectId = `grantee${status}@AdobeID`;
          const created = await http.facsManager.post(BASE, {
            subjectType: 'user',
            subjectId,
            resourceType: 'brand',
            resourceId: MANAGED_BRAND_ID,
            grantedCapabilities: LLMO_CAPS,
          });
          expect(created.status).to.equal(201);
          if (status === 403) {
            membership.resolves([]);
          } else {
            membership.rejects(new Error('IMS unavailable'));
          }
          const patched = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
            grantedCapabilities: LLMO_CAPS_UPDATED,
          });
          expect(patched.status).to.equal(status);
          const listed = await http.admin.get(
            `${BASE}?subjectType=user&subjectId=${encodeURIComponent(subjectId)}`,
          );
          expect(listed.status).to.equal(200);
          expect(listed.body.items).to.have.lengthOf(1);
          expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);
        });
      });

      it('does not insert or update bindings when IMS membership verification times out', async () => {
        const http = getHttpClient();
        const subjectId = 'membershiptimeout@AdobeID';
        const payload = {
          subjectType: 'user',
          subjectId,
          resourceType: 'brand',
          resourceId: MANAGED_BRAND_ID,
          grantedCapabilities: LLMO_CAPS,
        };
        const created = await http.facsManager.post(BASE, payload);
        expect(created.status).to.equal(201);
        membership.returns(new Promise(() => {}));

        const patched = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(patched.status).to.equal(502);
        expect(patched.body.message).to.equal('Unable to verify recipient organization membership');
        const listed = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=${encodeURIComponent(subjectId)}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(1);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);

        const denied = await http.facsManager.post(BASE, {
          ...payload,
          subjectId: 'newmembershiptimeout@AdobeID',
        });
        expect(denied.status).to.equal(502);
        const absent = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=newmembershiptimeout%40AdobeID`,
        );
        expect(absent.status).to.equal(200);
        expect(absent.body.items).to.have.lengthOf(0);
      });

      it('persists reductions and revocation before reporting a non-canonical recipient sync failure', async () => {
        const http = getHttpClient();
        await seedMapping({
          id: LEGACY_MAPPING_ID,
          subjectId: 'legacy-user@AdobeID',
        });
        membership.resetHistory();

        const patched = await http.facsManager.patch(`${BASE}/${LEGACY_MAPPING_ID}`, {
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(patched.status).to.equal(409);
        expect(patched.body.id).to.equal(LEGACY_MAPPING_ID);
        expect(patched.body.message)
          .to.equal('Capabilities saved locally; Semrush cleanup requires manual reconciliation: Recipient has no canonical IMS ID in the required <ident>@<authSrc> form');
        expect(membership.called).to.equal(false);

        const listed = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=${encodeURIComponent('legacy-user@AdobeID')}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items).to.have.lengthOf(1);
        expect(listed.body.items[0].grantedCapabilities).to.deep.equal(['llmo/can_view']);

        const deleted = await http.facsManager.delete(`${BASE}/${LEGACY_MAPPING_ID}`);
        expect(deleted.status).to.equal(409);
        expect(deleted.body.id).to.equal(LEGACY_MAPPING_ID);
        expect(deleted.body.message)
          .to.equal('Capabilities saved locally; Semrush cleanup requires manual reconciliation: Recipient has no canonical IMS ID in the required <ident>@<authSrc> form');
        const revoked = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=${encodeURIComponent('legacy-user@AdobeID')}`,
        );
        expect(revoked.status).to.equal(200);
        expect(revoked.body.items).to.have.lengthOf(1);
        expect(revoked.body.items[0].grantedCapabilities).to.deep.equal([]);
      });
    });

    describe('lifecycle: create → list → patch → empty', () => {
      before(() => resetData());

      let created;
      let updatedAtBeforeDelete;

      it('POST creates a user-scoped binding (201)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(res.status).to.equal(201);
        expectMappingDto(res.body);
        expect(res.body.subjectType).to.equal('user');
        expect(res.body.subjectId).to.equal(USER_SUBJECT);
        expect(res.body.resourceType).to.equal('brand');
        expect(res.body.resourceId).to.equal(BRAND_RESOURCE_ID);
        expect(res.body.product).to.equal('LLMO');
        expect(res.body.grantedCapabilities).to.have.members(LLMO_CAPS);
        expect(res.body.revokedAt).to.equal(null);
        created = res.body;
      });

      it('GET lists the binding filtered by resource', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(res.status).to.equal(200);
        expect(res.body).to.be.an('object');
        expect(res.body.items).to.be.an('array').with.lengthOf(1);
        expect(res.body.items[0].id).to.equal(created.id);
        expect(res.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);
        expectIsoTimestamp(res.body.items[0].updatedAt, 'updatedAt');
        created = { ...created, updatedAt: res.body.items[0].updatedAt };
        expect(res.body).to.have.property('cursor');
      });

      it('GET lists the binding filtered by subject', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${BASE}?subjectType=user&subjectId=${encodeURIComponent(USER_SUBJECT)}`,
        );
        expect(res.status).to.equal(200);
        expect(res.body.items).to.be.an('array').with.lengthOf(1);
        expect(res.body.items[0].id).to.equal(created.id);
      });

      it('POST rejects a duplicate active binding without overwriting capabilities (409)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID,
          // A distinct set from the original create; POST must not replace it.
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(409);
        expect(res.body.id).to.equal(created.id);
        expect(res.body.message).to.contain('already grants capabilities');
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}&subjectType=user&subjectId=${encodeURIComponent(USER_SUBJECT)}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);
      });

      it('PATCH replaces the granted capabilities (200)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.patch(`${BASE}/${created.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
          updatedAt: created.updatedAt,
        });
        expect(res.status).to.equal(200);
        expect(res.body.id).to.equal(created.id);
        expect(res.body.grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        created = res.body;
      });

      it('PATCH rejects a timestamp that differs only below millisecond precision (412)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.patch(`${BASE}/${created.id}`, {
          grantedCapabilities: LLMO_CAPS,
          updatedAt: sameMillisecondDifferentTimestamp(created.updatedAt),
        });
        expect(res.status).to.equal(412);
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
      });

      it('GET reflects the patched capabilities', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(res.status).to.equal(200);
        expect(res.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
      });

      it('PATCH preserves an equivalent complete role with duplicates and reordered capabilities', async () => {
        const http = getHttpClient();
        semrushRbacMock.seedMember(
          SERENITY_MOCK_WORKSPACE_ID,
          'grantee123@example.com',
          'role/workspace/editor',
        );
        const res = await http.facsManager.patch(`${BASE}/${created.id}`, {
          grantedCapabilities: [...LLMO_CAPS_UPDATED].reverse().concat('llmo/can_configure'),
        });

        expect(res.status).to.equal(200);
        expect(res.body.id).to.equal(created.id);
        expect(res.body.grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        expect(res.body.grantedCapabilities).to.have.lengthOf(4);
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
        expect(listed.body.items[0].grantedCapabilities).to.have.lengthOf(4);
        created = { ...created, updatedAt: listed.body.items[0].updatedAt };
      });

      it('PATCH with an empty array is rejected (400) — emptying is done via DELETE', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.patch(`${BASE}/${created.id}`, {
          grantedCapabilities: [],
        });
        expect(res.status).to.equal(400);
      });

      it('DELETE empties the granted capabilities (binding stays active, grants nothing)', async () => {
        const http = getHttpClient();
        const current = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(current.status).to.equal(200);
        updatedAtBeforeDelete = current.body.items[0].updatedAt;
        expectIsoTimestamp(updatedAtBeforeDelete, 'updatedAt before DELETE');
        const res = await http.facsManager.delete(`${BASE}/${created.id}`);
        expect(res.status).to.equal(200);
        expect(res.body.id).to.equal(created.id);
        expect(res.body.grantedCapabilities).to.be.an('array').with.lengthOf(0);
        expect(res.body.revokedAt).to.equal(null);
      });

      it('PATCH rejects the pre-DELETE updatedAt token (412)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.patch(`${BASE}/${created.id}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
          updatedAt: updatedAtBeforeDelete,
        });
        expect(res.status).to.equal(412);
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items[0].grantedCapabilities).to.deep.equal([]);
      });

      it('GET (active) still returns the emptied binding with no capabilities', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(res.status).to.equal(200);
        expect(res.body.items).to.be.an('array').with.lengthOf(1);
        expect(res.body.items[0].id).to.equal(created.id);
        expect(res.body.items[0].grantedCapabilities).to.be.an('array').with.lengthOf(0);
      });

      it('GET history returns the active binding', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${HISTORY}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID}`,
        );
        expect(res.status).to.equal(200);
        const row = res.body.items.find((m) => m.id === created.id);
        expect(row, 'binding present in history').to.be.an('object');
        expect(row.revokedAt).to.equal(null);
      });

      it('POST refills an emptied active binding (200)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(res.status).to.equal(200);
        expect(res.body.id).to.equal(created.id);
        expect(res.body.grantedCapabilities).to.have.members(LLMO_CAPS);
      });
    });

    describe('exact LLMO role validation', () => {
      before(() => resetData());

      it('POST without can_view rejects before persisting a binding', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_2,
          grantedCapabilities: ['llmo/can_configure'],
        });
        expect(res.status).to.equal(400);
        expect(res.body.message).to.contain('exactly match');
      });

      it('GET confirms that invalid-role POST persisted nothing', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID_2}`,
        );
        expect(res.status).to.equal(200);
        expect(res.body.items).to.be.an('array').with.lengthOf(0);
      });

      it('PATCH rejects a partial role and preserves the previous capabilities', async () => {
        const http = getHttpClient();
        const created = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_2,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(created.status).to.equal(201);
        const patched = await http.facsManager.patch(`${BASE}/${created.body.id}`, {
          grantedCapabilities: ['llmo/can_view', 'llmo/can_configure'],
        });
        expect(patched.status).to.equal(400);
        const listed = await http.admin.get(
          `${BASE}?resourceType=brand&resourceId=${BRAND_RESOURCE_ID_2}`,
        );
        expect(listed.status).to.equal(200);
        expect(listed.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS);
      });

      it('GET /product/capabilities exposes the four roles only for LLMO', async () => {
        const http = getHttpClient();
        const llmo = await http.facsManager.get('/product/capabilities', { 'x-product': 'llmo' });
        expect(llmo.status).to.equal(200);
        expect(llmo.body.roles.map(({ id }) => id)).to.deep.equal([
          'brand-admin', 'brand-deployer', 'brand-editor', 'brand-viewer',
        ]);
        const aso = await http.facsManager.get('/product/capabilities', { 'x-product': 'aso' });
        expect(aso.status).to.equal(200);
        expect(aso.body).not.to.have.property('roles');
      });
    });

    describe('org-scoped binding', () => {
      before(() => resetData());

      it('POST org-scoped binding requires subjectId === caller org (403 otherwise)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'org',
          subjectId: 'SOMEOTHERORG@AdobeOrg',
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_2,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(403);
      });

      it('POST org-scoped binding succeeds when subjectId equals the caller org id', async () => {
        const http = getHttpClient();
        // Derive the caller's canonical org id by reading it back off a
        // user-scoped create (robust to the normalizeImsOrgId rule).
        const userRes = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_2,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(userRes.status).to.equal(201);
        const callerOrgId = userRes.body.imsOrgId;

        const res = await http.facsManager.post(BASE, {
          subjectType: 'org',
          subjectId: callerOrgId,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_2,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(201);
        expect(res.body.subjectType).to.equal('org');
        expect(res.body.subjectId).to.equal(callerOrgId);
      });
    });

    describe('validation', () => {
      before(() => resetData());

      it('POST returns 400 when the body is missing', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, undefined);
        expect(res.status).to.equal(400);
      });

      it('POST returns 400 for an invalid subjectType', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'bogus',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(400);
      });

      it("POST returns 400 when a 'user' subjectId is not canonical (<ident>@<authSrc>)", async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: 'no-at-sign',
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(400);
      });

      it('POST returns 400 for a resourceType not valid for the product', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'site', // not an LLMO resource type
          resourceId: BRAND_RESOURCE_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(400);
      });

      it('POST returns 400 for a capability outside the product catalog', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID,
          grantedCapabilities: ['llmo/can_teleport'],
        });
        expect(res.status).to.equal(400);
      });

      it('POST returns 400 for a capability with the wrong product prefix', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID,
          grantedCapabilities: ['aso/can_view'],
        });
        expect(res.status).to.equal(400);
      });

      it('POST returns 400 when x-product is absent / unknown', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(
          BASE,
          {
            subjectType: 'user',
            subjectId: USER_SUBJECT,
            resourceType: 'brand',
            resourceId: BRAND_RESOURCE_ID,
            grantedCapabilities: ['llmo/can_view'],
          },
          { 'x-product': 'not-a-product' },
        );
        expect(res.status).to.equal(400);
      });

      it('GET returns 400 when neither subject nor resource filter is supplied', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(BASE);
        expect(res.status).to.equal(400);
      });

      it('PATCH returns 400 for an invalid UUID', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.patch(`${BASE}/not-a-uuid`, {
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(400);
      });

      it('PATCH returns 404 for an unknown id', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.patch(`${BASE}/${BRAND_RESOURCE_ID}`, {
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(404);
      });
    });

    describe('admin backend create (full payload, cross-org)', () => {
      before(() => resetData());

      it('403s for a non-admin caller (even a FACS manager)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(ADMIN_BASE, {
          imsOrgId: TRIAL_CUSTOMER_ORG,
          product: 'LLMO',
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_3,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(403);
      });

      it('creates a binding scoped to the PAYLOAD org + product (201)', async () => {
        const http = getHttpClient();
        // The admin persona's tenant is ORG_1's IMS org and the default
        // x-product for this route is ASO — both are ignored; the row is stamped
        // with the payload's TRIAL_CUSTOMER_ORG / LLMO.
        const res = await http.admin.post(ADMIN_BASE, {
          imsOrgId: TRIAL_CUSTOMER_ORG,
          product: 'LLMO',
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_3,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(res.status).to.equal(201);
        expectMappingDto(res.body);
        expect(res.body.imsOrgId).to.equal(TRIAL_CUSTOMER_ORG);
        expect(res.body.product).to.equal('LLMO');
        expect(res.body.subjectId).to.equal(USER_SUBJECT);
        expect(res.body.resourceId).to.equal(BRAND_RESOURCE_ID_3);
        expect(res.body.grantedCapabilities)
          .to.have.members(LLMO_CAPS);
        const memberWrite = semrushRbacMock.requests.find(({ method }) => method === 'POST');
        expect(memberWrite.pathname)
          .to.contain(`/workspaces/${STATE_ACCESS_MAPPINGS_WORKSPACE_ID}/members`);
      });

      it('upserts a duplicate for the same payload org/subject/resource (200)', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(ADMIN_BASE, {
          imsOrgId: TRIAL_CUSTOMER_ORG,
          product: 'LLMO',
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_3,
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(res.status).to.equal(200);
        expect(res.body.imsOrgId).to.equal(TRIAL_CUSTOMER_ORG);
        expect(res.body.grantedCapabilities)
          .to.have.members(LLMO_CAPS_UPDATED);
      });

      it('persists an admin role reduction without sync when the brand has no sub-workspace', async () => {
        const http = getHttpClient();
        const mappingId = 'aa000006-0000-4000-8000-000000000006';
        const subjectId = 'admincleanup@AdobeID';
        await seedMapping({
          id: mappingId,
          subjectId,
          resourceId: BRAND_WITHOUT_SUB_WORKSPACE_ID,
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });

        await withoutSemrushSync(async () => {
          const res = await http.admin.post(ADMIN_BASE, {
            imsOrgId: ORG_1_IMS_ORG_ID,
            product: 'LLMO',
            subjectType: 'user',
            subjectId,
            resourceType: 'brand',
            resourceId: BRAND_WITHOUT_SUB_WORKSPACE_ID,
            grantedCapabilities: LLMO_CAPS,
          });
          expect(res.status).to.equal(200);
          expect(res.body.id).to.equal(mappingId);
          const listed = await http.admin.get(
            `${BASE}?subjectType=user&subjectId=${encodeURIComponent(subjectId)}`,
          );
          expect(listed.status).to.equal(200);
          const persisted = listed.body.items.find(({ id }) => id === mappingId);
          expect(persisted).to.be.an('object');
          expect(persisted.grantedCapabilities).to.have.members(LLMO_CAPS);
        });
      });

      it('400s when the payload is missing product', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(ADMIN_BASE, {
          imsOrgId: TRIAL_CUSTOMER_ORG,
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_3,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(400);
      });

      it('400s when the payload is missing imsOrgId', async () => {
        const http = getHttpClient();
        const res = await http.admin.post(ADMIN_BASE, {
          product: 'LLMO',
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: BRAND_RESOURCE_ID_3,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(400);
      });
    });

    describe('audit-trail emit: create / patch write audit events', () => {
      // The api-service IT PostgREST client authenticates as `postgrest_writer`
      // (POSTGREST_API_KEY = POSTGREST_WRITER_JWT), which holds INSERT on the
      // append-only `facs_access_mapping_audit_events` table, so the emit lands.
      // The admin persona's tenant is ORG_1's IMS org, so events are readable
      // through ORG_1's audit-logs endpoint. We filter by the fresh mappingId to
      // isolate from the seeded audit rows.
      const AUDIT_BASE = `/organizations/${ORG_1_ID}/permission/audit-logs`;
      const AUDIT_RESOURCE_ID = BRAND_1_ID;
      let mappingId;

      before(() => resetData());

      it('POST create emits an allow/create audit event', async () => {
        const http = getHttpClient();
        const created = await http.facsManager.post(BASE, {
          subjectType: 'user',
          subjectId: USER_SUBJECT,
          resourceType: 'brand',
          resourceId: AUDIT_RESOURCE_ID,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(created.status).to.equal(201);
        mappingId = created.body.id;

        const res = await http.admin.get(`${AUDIT_BASE}?mappingId=${mappingId}`);
        expect(res.status).to.equal(200);
        expect(res.body.items).to.be.an('array').with.lengthOf(1);
        const e = res.body.items[0];
        expect(e.operation).to.equal('create');
        expect(e.outcome).to.equal('allow');
        expect(e.mappingId).to.equal(mappingId);
        expect(e.resourceId).to.equal(AUDIT_RESOURCE_ID);
        expect(e.product).to.equal('LLMO');
        expect(e.actorId).to.be.a('string');
      });

      it('PATCH emits an allow/update_capabilities audit event', async () => {
        const http = getHttpClient();
        const patched = await http.facsManager.patch(`${BASE}/${mappingId}`, {
          grantedCapabilities: LLMO_CAPS_UPDATED,
        });
        expect(patched.status).to.equal(200);

        const res = await http.admin.get(
          `${AUDIT_BASE}?mappingId=${mappingId}&operation=update_capabilities`,
        );
        expect(res.status).to.equal(200);
        expect(res.body.items).to.be.an('array').with.lengthOf(1);
        expect(res.body.items[0].outcome).to.equal('allow');
        expect(res.body.items[0].grantedCapabilities).to.have.members(LLMO_CAPS_UPDATED);
      });
    });

    describe('flow 8.3: resource-scoped state-layer manager (brandManager persona)', () => {
      // brandManager holds state-layer llmo/can_manage_users on MANAGED_BRAND_ID
      // only (seeded), with an empty JWT facs_permissions set. It must be able to
      // manage users on MANAGED_BRAND_ID but nowhere else, and may never grant
      // can_manage_users (FACS-only).
      before(() => resetData());

      const AUDIT_BASE = `/organizations/${ORG_1_ID}/permission/audit-logs`;
      let managedMappingId;

      it('POST creates a binding on the resource it manages (201)', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.post(BASE, {
          subjectType: 'user',
          subjectId: 'workspaceuser@AdobeID',
          resourceType: 'brand',
          resourceId: MANAGED_BRAND_ID,
          grantedCapabilities: LLMO_CAPS,
        });
        expect(res.status).to.equal(201);
        expect(res.body.resourceId).to.equal(MANAGED_BRAND_ID);
        managedMappingId = res.body.id;
      });

      it('POST 403s on a resource it does NOT manage', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.post(BASE, {
          subjectType: 'user',
          subjectId: 'workspaceuser@AdobeID',
          resourceType: 'brand',
          resourceId: UNMANAGED_BRAND_ID,
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(403);
      });

      it('POST 403s when granting can_manage_users (FACS-only)', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.post(BASE, {
          subjectType: 'user',
          subjectId: 'workspaceuser@AdobeID',
          resourceType: 'brand',
          resourceId: MANAGED_BRAND_ID,
          grantedCapabilities: LLMO_ADMIN_CAPS,
        });
        expect(res.status).to.equal(403);
      });

      it('GET lists bindings scoped to the managed resource (200)', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.get(
          `${BASE}?resourceType=brand&resourceId=${MANAGED_BRAND_ID}`,
        );
        expect(res.status).to.equal(200);
        expect(res.body.items).to.be.an('array');
        expect(res.body.items.length).to.be.greaterThan(0);
      });

      it('GET 403s on an org-wide (subject-only) read', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.get(
          `${BASE}?subjectType=user&subjectId=${encodeURIComponent('workspace-user@AdobeID')}`,
        );
        expect(res.status).to.equal(403);
      });

      it('GET 403s reading a resource it does not manage', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.get(
          `${BASE}?resourceType=brand&resourceId=${UNMANAGED_BRAND_ID}`,
        );
        expect(res.status).to.equal(403);
      });

      it('PATCH edits a binding on the managed resource (200)', async () => {
        const http = getHttpClient();
        semrushRbacMock.seedMember(
          STATE_ACCESS_MAPPINGS_MANAGED_WORKSPACE_ID,
          'workspaceuser@example.com',
          'role/workspace/editor',
        );
        const res = await http.brandManager.patch(`${BASE}/${managedMappingId}`, {
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(200);
      });

      it('PATCH 403s on a binding belonging to an unmanaged resource', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.patch(`${BASE}/${UNMANAGED_MAPPING_ID}`, {
          grantedCapabilities: ['llmo/can_view'],
        });
        expect(res.status).to.equal(403);
      });

      it('PATCH-empty is rejected (400) — emptying is done via DELETE', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.patch(`${BASE}/${managedMappingId}`, {
          grantedCapabilities: [],
        });
        expect(res.status).to.equal(400);
      });

      it('DELETE empties access on the managed binding (200)', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.delete(`${BASE}/${managedMappingId}`);
        expect(res.status).to.equal(200);
        expect(res.body.grantedCapabilities).to.be.an('array').with.lengthOf(0);
        expect(res.body.revokedAt).to.equal(null);
      });

      it('DELETE 403s on a binding belonging to an unmanaged resource', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.delete(`${BASE}/${UNMANAGED_MAPPING_ID}`);
        expect(res.status).to.equal(403);
      });

      it('GET audit-logs 403s (org-wide read is FACS-only)', async () => {
        const http = getHttpClient();
        const res = await http.brandManager.get(AUDIT_BASE);
        expect(res.status).to.equal(403);
      });
    });

    describe('ASO product (site-scoped)', () => {
      before(() => resetData());

      it('POST creates a site-scoped ASO binding when x-product=aso', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(
          BASE,
          {
            subjectType: 'user',
            subjectId: USER_SUBJECT,
            resourceType: 'site',
            resourceId: SITE_RESOURCE_ID,
            grantedCapabilities: ['aso/can_view', 'aso/can_edit'],
          },
          { 'x-product': 'aso' },
        );
        expect(res.status).to.equal(201);
        expect(res.body.product).to.equal('ASO');
        expect(res.body.resourceType).to.equal('site');
        expect(res.body.grantedCapabilities).to.have.members(['aso/can_view', 'aso/can_edit']);
        // D6: for ASO the composite TYPE defaults to the product dimension
        // ('opportunity') and the value to 'all' when omitted — aligning with the
        // #923 backfill so a plain create dedups against existing rows.
        expect(res.body.compositeKeyType1).to.equal('opportunity');
        expect(res.body.compositeKeyValue1).to.equal('all');
      });

      it('POST creates a composite-scoped ASO binding (opportunity/security)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(
          BASE,
          {
            subjectType: 'user',
            subjectId: USER_SUBJECT,
            resourceType: 'site',
            resourceId: SITE_RESOURCE_ID,
            compositeKeyType1: 'opportunity',
            compositeKeyValue1: 'security',
            grantedCapabilities: ['aso/can_view', 'aso/can_edit'],
          },
          { 'x-product': 'aso' },
        );
        // Same subject + resource as the site-wide row above, differing ONLY by
        // the composite qualifier: this is a NEW row (201), not an upsert (200) —
        // proving the qualifier is threaded through the duplicate-detection lookup.
        expect(res.status).to.equal(201);
        expect(res.body.compositeKeyType1).to.equal('opportunity');
        expect(res.body.compositeKeyValue1).to.equal('security');
      });

      it('GET returns both the site-wide and composite-scoped bindings (composite is part of uniqueness)', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${BASE}?resourceType=site&resourceId=${SITE_RESOURCE_ID}`,
          { 'x-product': 'aso' },
        );
        expect(res.status).to.equal(200);
        // Two DISTINCT active rows for the same subject+resource — only possible
        // because composite_key_type_1/value_1 are in the active-row unique index
        // (pre-composite the partial unique index allowed just one active row here).
        expect(res.body.items).to.be.an('array').with.lengthOf(2);
        const qualifiers = res.body.items
          .map((m) => `${m.compositeKeyType1}/${m.compositeKeyValue1}`);
        expect(qualifiers).to.have.members(['opportunity/all', 'opportunity/security']);
      });

      it('GET filters by the composite qualifier', async () => {
        const http = getHttpClient();
        const res = await http.admin.get(
          `${BASE}?resourceType=site&resourceId=${SITE_RESOURCE_ID}`
          + '&compositeKeyType1=opportunity&compositeKeyValue1=security',
          { 'x-product': 'aso' },
        );
        expect(res.status).to.equal(200);
        expect(res.body.items).to.be.an('array').with.lengthOf(1);
        expect(res.body.items[0].compositeKeyType1).to.equal('opportunity');
        expect(res.body.items[0].compositeKeyValue1).to.equal('security');
      });

      it('POST rejects can_configure scoped to an opportunity type (400)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(
          BASE,
          {
            subjectType: 'user',
            subjectId: USER_SUBJECT,
            resourceType: 'site',
            resourceId: SITE_RESOURCE_ID,
            compositeKeyType1: 'opportunity',
            compositeKeyValue1: 'security',
            grantedCapabilities: ['aso/can_configure'],
          },
          { 'x-product': 'aso' },
        );
        // Site-level caps enforce site-wide, so they may only live on the 'all'
        // row — a qualifier-scoped grant carrying them is rejected.
        expect(res.status).to.equal(400);
        expect(res.body.message).to.contain('Site-level capabilities');
      });

      it('POST rejects can_manage_users scoped to an opportunity type (400)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.post(
          BASE,
          {
            subjectType: 'user',
            subjectId: USER_SUBJECT,
            resourceType: 'site',
            resourceId: SITE_RESOURCE_ID,
            compositeKeyType1: 'opportunity',
            compositeKeyValue1: 'security',
            grantedCapabilities: ['aso/can_manage_users'],
          },
          { 'x-product': 'aso' },
        );
        expect(res.status).to.equal(400);
        expect(res.body.message).to.contain('Site-level capabilities');
      });

      it('GET /user/capabilities returns the two-tier fields for ASO', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.get(
          `/user/capabilities/${SITE_RESOURCE_ID}?resourceType=site`,
          { 'x-product': 'aso' },
        );
        expect(res.status).to.equal(200);
        expect(res.body.product).to.equal('ASO');
        // Composite product → the two-tier view is present; the caller's JWT
        // manage cap is bucketed into siteCapabilities.
        expect(res.body.siteCapabilities)
          .to.be.an('array')
          .that.includes('aso/can_manage_users');
        expect(res.body.opportunityCapabilities).to.be.an('object');
      });

      it('GET /user/capabilities omits the two-tier fields for LLMO (non-composite)', async () => {
        const http = getHttpClient();
        const res = await http.facsManager.get(
          `/user/capabilities/${BRAND_RESOURCE_ID_2}?resourceType=brand`,
          { 'x-product': 'llmo' },
        );
        expect(res.status).to.equal(200);
        expect(res.body.siteCapabilities).to.be.undefined;
        expect(res.body.opportunityCapabilities).to.be.undefined;
      });
    });
  });
}
