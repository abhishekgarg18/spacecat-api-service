/*
 * Copyright 2024 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import fs from 'fs';
import path, { dirname } from 'path';
import { fileURLToPath } from 'url';

import FulfillmentController from '../../../src/controllers/event/fulfillment.js';

use(chaiAsPromised);

describe('Fulfillment Controller', () => {
  const sandbox = sinon.createSandbox();

  const fulfillmentFunctions = [
    'processFulfillmentEvents',
  ];

  let fulfillmentController;
  let baseContext;

  beforeEach(() => {
    baseContext = {
      log: console,
      sqs: {
        sendMessage: sandbox.stub().resolves(),
      },
      env: {},
    };

    fulfillmentController = FulfillmentController(baseContext);
  });

  afterEach(() => {
    sandbox.restore();
  });

  const thisDirectory = dirname(fileURLToPath(import.meta.url));
  function localFileToObject(fileName) {
    return JSON.parse(fs.readFileSync(path.join(thisDirectory, fileName), 'utf8'));
  }

  it('contains all controller functions', () => {
    fulfillmentFunctions.forEach((funcName) => {
      expect(fulfillmentController).to.have.property(funcName);
    });
  });

  it('does not contain any unexpected functions', () => {
    Object.keys(fulfillmentController).forEach((funcName) => {
      expect(fulfillmentFunctions).to.include(funcName);
    });
  });

  it('can handle poorly crafted/malicious Hoolihan events', async () => {
    const emptyObj = {};
    let response = await fulfillmentController.processFulfillmentEvents(emptyObj);
    expect(response.status).to.equal(400);
    expect(response.headers.get('x-error')).to.equal('Bad Request');

    // Missing payload
    let eventArray = localFileToObject('sample-hoolihan-event-missing-props.json');
    response = await fulfillmentController.processFulfillmentEvents({ data: eventArray });
    expect(response.status).to.equal(202);
    let results = await response.json();
    expect(results[0].status).to.equal('rejected');

    // Bad payload
    eventArray = localFileToObject('sample-hoolihan-event-bad-payload.json');
    response = await fulfillmentController.processFulfillmentEvents({ data: eventArray });
    expect(response.status).to.equal(202);
    results = await response.json();
    expect(results[0].status).to.equal('rejected');

    // No external-request-id
    eventArray = localFileToObject('sample-hoolihan-event-no-external-id.json');
    response = await fulfillmentController.processFulfillmentEvents({ data: eventArray });
    expect(response.status).to.equal(202);
    results = await response.json();
    expect(results[0].status).to.equal('accepted');
  });

  it('can process a valid Hoolihan event with a single fulfillment', async () => {
    const eventArray = localFileToObject('sample-hoolihan-event.json');
    const response = await fulfillmentController.processFulfillmentEvents({ data: eventArray });

    expect(response.status).to.equal(202);
    const results = await response.json();
    expect(results).to.have.length(1);
    expect(results[0].status).to.equal('accepted');
    expect(results[0].requestId).to.equal('12345');
  });

  it('can process multiple valid Hoolihan events, with a single invalid one mixed in', async () => {
    const validEvent = localFileToObject('sample-hoolihan-event.json')[0];
    const multipleEvents = [
      { ...validEvent },
      { id: 'not-a-valid-event' },
      { ...validEvent },
      { ...validEvent },
    ];
    const response = await fulfillmentController.processFulfillmentEvents({ data: multipleEvents });
    expect(response.status).to.equal(202);

    const results = await response.json();
    expect(results).to.have.length(4);
    expect(results[0].status).to.equal('accepted');
    expect(results[1].status).to.equal('rejected'); // Rejected because it's not a valid event
    expect(results[2].status).to.equal('accepted');
    expect(results[3].status).to.equal('accepted');
    expect(results[3].requestId).to.equal('12345');
  });

  it('uses default event type when not specified', async () => {
    const eventArray = localFileToObject('sample-hoolihan-event.json');
    const response = await fulfillmentController.processFulfillmentEvents({ data: eventArray });
    expect(response.status).to.equal(202);
    const results = await response.json();
    expect(results[0].status).to.equal('accepted');
  });

  it('accepts valid event types (aem-sites-optimizer)', async () => {
    const eventArray = localFileToObject('sample-hoolihan-event.json');
    const response = await fulfillmentController.processFulfillmentEvents({
      data: eventArray,
      params: { eventType: 'aem-sites-optimizer' },
    });
    expect(response.status).to.equal(202);
    const results = await response.json();
    expect(results[0].status).to.equal('accepted');
  });

  it('accepts valid event types (edge-delivery-services)', async () => {
    const eventArray = localFileToObject('sample-hoolihan-event.json');
    const response = await fulfillmentController.processFulfillmentEvents({
      data: eventArray,
      params: { eventType: 'edge-delivery-services' },
    });
    expect(response.status).to.equal(202);
    const results = await response.json();
    expect(results[0].status).to.equal('accepted');
  });

  it('accepts valid event types (llm-optimizer)', async () => {
    const eventArray = localFileToObject('sample-hoolihan-event.json');
    const response = await fulfillmentController.processFulfillmentEvents({
      data: eventArray,
      params: { eventType: 'llm-optimizer' },
    });
    expect(response.status).to.equal(202);
    const results = await response.json();
    expect(results[0].status).to.equal('accepted');
  });

  it('rejects invalid event types', async () => {
    const eventArray = localFileToObject('sample-hoolihan-event.json');
    const response = await fulfillmentController.processFulfillmentEvents({
      data: eventArray,
      params: { eventType: 'invalid-event-type' },
    });
    expect(response.status).to.equal(400);
    expect(response.headers.get('x-error')).to.equal('Bad Request - Invalid event type');
  });

  describe('ims-group-changed events', () => {
    const orgLeave = {
      request_id: 'req-1',
      event_guid: 'guid-1',
      notif_type: 'group_changed',
      notif_dts: 1793000000,
      event_code: 'ETS_GROUP_LEAVE',
      group_name: '_everybody',
      enrolling_entity: 'ORG1@AdobeOrg',
      mem_rem: ['USER1@AdobeID', '', 'USER2@AdobeID'],
      pers_email: 'someone@example.com',
    };
    const toHoolihan = (content) => ({
      id: 'hool-1',
      value: { content: Buffer.from(JSON.stringify(content)).toString('base64') },
    });
    const legacyKeyAuth = { attributes: { authInfo: { getType: () => 'legacyApiKey' } } };
    let log;

    beforeEach(() => {
      log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      };
      fulfillmentController = FulfillmentController({ ...baseContext, log });
    });

    const processImsEvents = (events) => fulfillmentController.processFulfillmentEvents({
      ...legacyKeyAuth,
      data: events.map(toHoolihan),
      params: { eventType: 'ims-group-changed' },
    });

    it('rejects callers other than the legacy API key integration', async () => {
      for (const attributes of [{ authInfo: { getType: () => 'jwt' } }, {}, undefined]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await fulfillmentController.processFulfillmentEvents({
          attributes,
          data: [toHoolihan(orgLeave)],
          params: { eventType: 'ims-group-changed' },
        });
        expect(response.status).to.equal(403);
      }
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
    });

    it('checks the caller before validating the envelope', async () => {
      const response = await fulfillmentController.processFulfillmentEvents({
        attributes: { authInfo: { getType: () => 'jwt' } },
        data: {},
        params: { eventType: 'ims-group-changed' },
      });

      expect(response.status).to.equal(403);
    });

    it('reports accepted, ignored and rejected events in one batch', async () => {
      const response = await fulfillmentController.processFulfillmentEvents({
        ...legacyKeyAuth,
        data: [
          toHoolihan({ ...orgLeave, request_id: undefined }),
          toHoolihan({ ...orgLeave, event_code: 'ETS_GROUP_JOIN' }),
          toHoolihan('not-an-object'),
        ],
        params: { eventType: 'ims-group-changed' },
      });

      expect(await response.json()).to.deep.equal([
        { status: 'accepted', requestId: 'guid-1' },
        { status: 'ignored', requestId: 'req-1' },
        { status: 'rejected' },
      ]);
      expect(baseContext.sqs.sendMessage).to.have.been.calledOnce;
    });

    it('queues a minimal org-leave message without PII', async () => {
      const response = await processImsEvents([{
        ...orgLeave, mem_rem: [' USER1@AdobeID', '', 'USER2@AdobeID', 'USER1@AdobeID '],
      }]);

      expect(response.status).to.equal(202);
      expect(await response.json()).to.deep.equal([{ status: 'accepted', requestId: 'req-1' }]);
      expect(baseContext.sqs.sendMessage).to.have.been.calledOnce;
      expect(baseContext.sqs.sendMessage.firstCall.args[1]).to.deep.equal({
        fulfillment_event_type: 'ims-group-changed',
        owner_id: 'ORG1@AdobeOrg',
        event_code: 'ETS_GROUP_LEAVE',
        group_name: '_everybody',
        enrolling_entity: 'ORG1@AdobeOrg',
        mem_rem: ['USER1@AdobeID', 'USER2@AdobeID'],
        request_id: 'req-1',
        event_guid: 'guid-1',
        notif_dts: 1793000000,
      });
      expect(log.info).to.have.been.calledWith('Queueing org-leave event for org ORG1@AdobeOrg (requestId: req-1, users: 2)');
    });

    it('forwards event ids and notif_dts only when well-formed', async () => {
      const response = await processImsEvents([
        {
          ...orgLeave, request_id: 'r'.repeat(300), event_guid: { nested: true }, notif_dts: '1793000000',
        },
        {
          ...orgLeave, request_id: 42, event_guid: undefined, notif_dts: 'soon',
        },
        { ...orgLeave, notif_dts: Infinity },
      ]);

      expect((await response.json()).map((r) => r.requestId)).to.deep.equal(['r'.repeat(128), 'no-request-id', 'req-1']);
      const messages = baseContext.sqs.sendMessage.args.map(([, message]) => message);
      expect(messages[0]).to.include({ request_id: 'r'.repeat(128), event_guid: undefined, notif_dts: '1793000000' });
      expect(messages[1]).to.include({ request_id: undefined, notif_dts: undefined });
      expect(messages[2].notif_dts).to.equal(undefined);
    });

    it('ignores events that are not a real org leave', async () => {
      const response = await processImsEvents([
        { ...orgLeave, event_code: 'ETS_GROUP_JOIN' },
        { ...orgLeave, group_name: 'Some Product Profile' },
        { ...orgLeave, reason: 'PROFILE_MERGE' },
        { ...orgLeave, enrolling_entity: '' },
        { ...orgLeave, enrolling_entity: 'USER1@AdobeID' },
        { ...orgLeave, enrolling_entity: undefined },
        { ...orgLeave, mem_rem: [null, 42] },
        { ...orgLeave, mem_rem: [''] },
        { ...orgLeave, mem_rem: undefined, request_id: undefined },
        {
          ...orgLeave, mem_rem: [], request_id: undefined, event_guid: undefined,
        },
      ]);

      expect(response.status).to.equal(202);
      const results = await response.json();
      expect(results.map((r) => r.status)).to.deep.equal(Array(10).fill('ignored'));
      expect(results[8].requestId).to.equal('guid-1');
      expect(results[9].requestId).to.equal('no-request-id');
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
      // Only leave events that cannot be acted on are logged; ordinary traffic stays silent.
      expect(log.warn.args.map(([message]) => message)).to.deep.equal([
        ...Array(3).fill('Ignoring org-leave event (requestId: req-1): invalid enrolling_entity'),
        ...Array(2).fill('Ignoring org-leave event (requestId: req-1): no user ids in mem_rem'),
        'Ignoring org-leave event (requestId: guid-1): no user ids in mem_rem',
        'Ignoring org-leave event (requestId: no-request-id): no user ids in mem_rem',
      ]);
    });

    it('rejects content that is not a JSON object', async () => {
      const response = await processImsEvents([['not', 'an', 'object']]);

      expect(response.status).to.equal(202);
      expect(await response.json()).to.deep.equal([{ status: 'rejected' }]);
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
    });

    it('acknowledges the Hoolihan probe event without queueing', async () => {
      const response = await fulfillmentController.processFulfillmentEvents({
        ...legacyKeyAuth,
        data: [{
          topic: 'hool-probe', partition: 0, value: { content: '', headers: {} }, id: '', offset: 0,
        }],
        params: { eventType: 'ims-group-changed' },
      });

      expect(response.status).to.equal(202);
      expect(await response.json()).to.deep.equal([{ status: 'rejected' }]);
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
    });
  });

  describe('facs-relation-changed events', () => {
    const MANAGER_PERMISSIONS = [
      'llmo/can_manage_users', 'llmo/can_onboard', 'llmo/can_configure', 'llmo/can_deploy', 'llmo/can_view',
    ];
    const roleAdded = {
      eventId: 'evt-1',
      eventTime: '2026-11-16T10:21:58Z',
      eventType: 'PERMISSION_CHANGED',
      object: { type: 'org', id: 'ORG1@AdobeOrg' },
      relations: ['llmo/can_view'],
      subject: { type: 'user', id: 'USER1@AdobeID' },
    };
    const toHoolihan = (content) => ({
      id: 'hool-1',
      value: { content: Buffer.from(JSON.stringify(content)).toString('base64') },
    });
    const legacyKeyAuth = { attributes: { authInfo: { getType: () => 'legacyApiKey' } } };
    let log;

    beforeEach(() => {
      log = {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      };
      fulfillmentController = FulfillmentController({ ...baseContext, log });
    });

    const processPermissionEvents = (events) => fulfillmentController.processFulfillmentEvents({
      ...legacyKeyAuth,
      data: events.map(toHoolihan),
      params: { eventType: 'facs-relation-changed' },
    });

    it('rejects callers other than the legacy API key integration before reading the body', async () => {
      for (const attributes of [{ authInfo: { getType: () => 'jwt' } }, {}, undefined]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await fulfillmentController.processFulfillmentEvents({
          attributes,
          data: {},
          params: { eventType: 'facs-relation-changed' },
        });
        expect(response.status).to.equal(403);
      }
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
    });

    it('queues a minimal message for an ABV permission change', async () => {
      const response = await processPermissionEvents([roleAdded]);

      expect(response.status).to.equal(202);
      expect(await response.json()).to.deep.equal([{ status: 'accepted', requestId: 'evt-1' }]);
      expect(baseContext.sqs.sendMessage).to.have.been.calledOnce;
      expect(baseContext.sqs.sendMessage.firstCall.args[1]).to.deep.equal({
        fulfillment_event_type: 'facs-relation-changed',
        owner_id: 'ORG1@AdobeOrg',
        ims_org_id: 'ORG1@AdobeOrg',
        subject_type: 'user',
        subject_id: 'USER1@AdobeID',
        permissions: ['llmo/can_view'],
        event_id: 'evt-1',
        event_time: '2026-11-16T10:21:58Z',
      });
      // The subject id is not logged.
      expect(log.info).to.have.been.calledWith('Queueing ABV permission-change event for org ORG1@AdobeOrg (requestId: evt-1, permissions: llmo/can_view, subject: user)');
      const logged = ['info', 'warn', 'error', 'debug']
        .flatMap((level) => log[level].args.map((args) => args.join(' ')));
      expect(logged.filter((line) => line.includes('USER1@AdobeID'))).to.deep.equal([]);
    });

    it('accepts the Manager permissions, group subjects and a bare org ident', async () => {
      const response = await processPermissionEvents([
        {
          ...roleAdded,
          relations: [...MANAGER_PERMISSIONS, 'aso/can_view', 'llmo/can_view', 'llmo/Not Valid', 7],
          object: { type: 'ORG', id: ' ORG2 ' },
          subject: { type: 'Group', id: ' 123456 ' },
          eventId: undefined,
          eventTime: 42,
        },
      ]);

      expect(baseContext.sqs.sendMessage.firstCall.args[1]).to.deep.equal({
        fulfillment_event_type: 'facs-relation-changed',
        owner_id: 'ORG2@AdobeOrg',
        ims_org_id: 'ORG2@AdobeOrg',
        subject_type: 'group',
        subject_id: '123456',
        permissions: MANAGER_PERMISSIONS,
        event_id: undefined,
        event_time: undefined,
      });
      expect(response.status).to.equal(202);
      expect(await response.json()).to.deep.equal([{ status: 'accepted', requestId: 'no-request-id' }]);
      expect(baseContext.sqs.sendMessage).to.have.been.calledOnce;
    });

    it('trims a padded user id and matches selectors exactly', async () => {
      const response = await processPermissionEvents([
        { ...roleAdded, subject: { type: 'user', id: ' USER1@AdobeID ' } },
        { ...roleAdded, eventType: 'permission_changed' },
        { ...roleAdded, eventType: ' PERMISSION_CHANGED' },
        { ...roleAdded, relations: ['LLMO/can_view'] },
        { ...roleAdded, relations: [' llmo/can_view'] },
        { ...roleAdded, relations: 'llmo/can_view' },
        { ...roleAdded, relations: [{ name: 'llmo/can_view' }] },
      ]);

      expect((await response.json()).map((r) => r.status))
        .to.deep.equal(['accepted', ...Array(6).fill('ignored')]);
      expect(baseContext.sqs.sendMessage).to.have.been.calledOnce;
      expect(baseContext.sqs.sendMessage.firstCall.args[1].subject_id).to.equal('USER1@AdobeID');
    });

    it('forwards at most 20 distinct valid ABV permission names', async () => {
      const relations = Array.from({ length: 25 }, (_, i) => `llmo/can_p${String.fromCharCode(97 + i)}`);
      await processPermissionEvents([{ ...roleAdded, relations: [...relations, ...relations] }]);

      expect(baseContext.sqs.sendMessage.firstCall.args[1].permissions)
        .to.deep.equal(relations.slice(0, 20));
    });

    it('queues an ABV event whose permission names are all unexpected, without forwarding them', async () => {
      await processPermissionEvents([{ ...roleAdded, relations: ['llmo/Not Valid', `llmo/${'x'.repeat(65)}`] }]);

      expect(baseContext.sqs.sendMessage.firstCall.args[1].permissions).to.deep.equal([]);
    });

    it('rejects group ids that are not IMS group idents', async () => {
      const response = await processPermissionEvents(['0', '0123', '1'.repeat(20)].map((id) => ({
        ...roleAdded, subject: { type: 'group', id },
      })));

      expect((await response.json()).map((r) => r.status)).to.deep.equal(Array(3).fill('ignored'));
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
    });

    it('never logs or queues an event id with unsafe characters', async () => {
      const response = await processPermissionEvents([
        { ...roleAdded, eventId: 'evt-1\nUSER1@AdobeID' },
        { ...roleAdded, eventId: 'evt-2 forged' },
      ]);

      expect((await response.json()).map((r) => r.requestId))
        .to.deep.equal(['no-request-id', 'no-request-id']);
      expect(baseContext.sqs.sendMessage.args.map(([, message]) => message.event_id))
        .to.deep.equal([undefined, undefined]);
      const logged = ['info', 'warn', 'error', 'debug']
        .flatMap((level) => log[level].args.map((args) => args.join(' ')));
      expect(logged.filter((line) => /USER1|forged|\n/.test(line))).to.deep.equal([]);
    });

    it('reports a mixed batch in order and queues only the accepted events', async () => {
      const response = await fulfillmentController.processFulfillmentEvents({
        ...legacyKeyAuth,
        data: [
          toHoolihan({ ...roleAdded, eventId: 'evt-a' }),
          toHoolihan({ ...roleAdded, relations: ['aso/can_view'], eventId: 'evt-b' }),
          { id: 'hool-bad', value: { content: 'not base64 json' } },
          toHoolihan({ ...roleAdded, relations: MANAGER_PERMISSIONS, eventId: 'evt-c' }),
        ],
        params: { eventType: 'facs-relation-changed' },
      });

      expect(response.status).to.equal(202);
      expect(await response.json()).to.deep.equal([
        { status: 'accepted', requestId: 'evt-a' },
        { status: 'ignored', requestId: 'evt-b' },
        { status: 'rejected' },
        { status: 'accepted', requestId: 'evt-c' },
      ]);
      expect(baseContext.sqs.sendMessage.args
        .map(([, message]) => [message.event_id, message.permissions.length]))
        .to.deep.equal([['evt-a', 1], ['evt-c', 5]]);
    });

    it('fails the request when queueing a later event fails, so Hoolihan retries', async () => {
      baseContext.sqs.sendMessage.onSecondCall().rejects(new Error('SQS down'));

      await expect(processPermissionEvents([
        { ...roleAdded, eventId: 'evt-a' },
        { ...roleAdded, eventId: 'evt-b' },
      ])).to.be.rejectedWith('SQS down');
      expect(baseContext.sqs.sendMessage).to.have.been.calledTwice;
    });

    it('silently ignores relation changes that are not ABV permission changes', async () => {
      const response = await processPermissionEvents([
        { ...roleAdded, relations: ['aso/can_view'] },
        // The role event of the same change: its permission event is the one queued.
        { ...roleAdded, eventType: 'ROLE_CHANGED', relations: ['llmo/manager'] },
        { ...roleAdded, eventType: 'ROLE_CAPABILITY_CHANGED' },
        { ...roleAdded, relations: [] },
        { ...roleAdded, relations: undefined, eventId: undefined },
      ]);

      const results = await response.json();
      expect(results.map((r) => r.status)).to.deep.equal(Array(5).fill('ignored'));
      expect(results[4].requestId).to.equal('no-request-id');
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
      // Only the per-batch summary is logged; no line per ignored event.
      expect(log.warn).to.not.have.been.called;
      expect(log.error).to.not.have.been.called;
      expect(log.debug).to.not.have.been.called;
      expect(log.info.args).to.deep.equal([[
        'Fulfillment events processed [facs-relation-changed]. Total: 5 (Accepted: 0, Ignored: 5, Rejected: 0)',
      ]]);
    });

    it('warns about ABV permission changes that cannot be acted on', async () => {
      const response = await processPermissionEvents([
        { ...roleAdded, object: undefined },
        { ...roleAdded, object: { type: 'user', id: 'ORG1@AdobeOrg' } },
        { ...roleAdded, object: { type: 'org', id: '' } },
        { ...roleAdded, object: { type: 'org', id: 'not an org' } },
        { ...roleAdded, subject: undefined },
        { ...roleAdded, subject: { type: 'mesh', id: 'MESH1' } },
        { ...roleAdded, subject: { type: 'user', id: '' } },
        { ...roleAdded, subject: { type: 'user', id: 'a b' } },
        { ...roleAdded, subject: { type: 'user', id: 'USER1' } },
        { ...roleAdded, subject: { type: 'user', id: 'USER1@Adobe_ID' } },
        { ...roleAdded, subject: { type: 'group', id: 'not-a-group' } },
        { ...roleAdded, subject: { type: 'constructor', id: 'USER1@AdobeID' } },
      ]);

      expect((await response.json()).map((r) => r.status)).to.deep.equal(Array(12).fill('ignored'));
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
      expect(log.warn.args.map(([message]) => message)).to.deep.equal([
        ...Array(4).fill('Ignoring ABV permission-change event (requestId: evt-1): invalid org object'),
        ...Array(2).fill('Ignoring ABV permission-change event (requestId: evt-1): unsupported subject type'),
        ...Array(5).fill('Ignoring ABV permission-change event (requestId: evt-1): invalid subject id'),
        'Ignoring ABV permission-change event (requestId: evt-1): unsupported subject type',
      ]);
    });

    it('rejects content that is not a JSON object', async () => {
      const response = await processPermissionEvents(['not-an-object']);

      expect(await response.json()).to.deep.equal([{ status: 'rejected' }]);
      expect(baseContext.sqs.sendMessage).to.not.have.been.called;
    });
  });

  it('rejects when SQS fails', async () => {
    const failingSqs = {
      sendMessage: sandbox.stub().rejects(new Error('Error queueing message')),
    };
    const contextWithBadSqs = {
      ...baseContext,
      sqs: failingSqs,
    };
    const eventArray = localFileToObject('sample-hoolihan-event.json');

    const controllerBadSqs = FulfillmentController(contextWithBadSqs);
    await expect(controllerBadSqs.processFulfillmentEvents({ data: eventArray })).to.be.rejectedWith('Error queueing message');
  });
});
