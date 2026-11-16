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

import { hasText, isObject } from '@adobe-aem-sites/spacecat-shared-utils';
import { createResponse, forbidden } from '@adobe-aem-sites/spacecat-shared-http-utils';

/**
 * Fulfillment controller. Provides a method to handle fulfillment_completed
 * events from the Fulfillment Gateway, IMS `group_changed` notifications
 * (event type `ims-group-changed`) and FACS `relation_changed` notifications
 * (event type `facs-relation-changed`), all delivered by Hoolihan. Events are queued
 * for processing onto the provided SQS queue URL.
 *
 * @param {UniversalContext} context - The context object.
 * @param {object} context.env - The environment object.
 * @param {object} context.env.FULFILLMENT_EVENTS_QUEUE_URL - URL of the SQS queue to use.
 * @param {object} context.log - The logger.
 * @param {object} context.sqs - The SQS client.
 * @returns {object} Fulfillment controller.
 * @constructor
 */
function FulfillmentController(context) {
  const { log, sqs } = context;
  const {
    FULFILLMENT_EVENTS_QUEUE_URL: queueUrl,
  } = context.env;

  const INVALID_EVENT_ERROR_CODE = 'INVALID_HOOLIHAN_EVENT';
  const ACCEPTED = 'accepted';
  const REJECTED = 'rejected';
  const IGNORED = 'ignored';
  const IMS_ORG_ID_RE = /^[A-Za-z0-9]+@AdobeOrg$/i;
  const MAX_EVENT_ID_LENGTH = 128;
  const NO_REQUEST_ID = 'no-request-id';
  // Characters an event id may carry into logs and the queue (the worker's REQUEST_ID_RE).
  const LOG_SAFE_ID_RE = /^[A-Za-z0-9._:-]+$/;

  const FULFILLMENT_EVENT_TYPES = {
    EDGE_DELIVERY_SERVICES: 'edge-delivery-services',
    AEM_SITES_OPTIMIZER: 'aem-sites-optimizer',
    LLM_OPTIMIZER: 'llm-optimizer',
    // Must match IMS_GROUP_CHANGED_EVENT_TYPE in spacecat-fulfillment-worker.
    IMS_GROUP_CHANGED: 'ims-group-changed',
    // Must match FACS_RELATION_CHANGED_EVENT_TYPE in spacecat-fulfillment-worker.
    FACS_RELATION_CHANGED: 'facs-relation-changed',
  };

  // These events change access downstream, so only the Hoolihan integration's
  // route-scoped legacy API key may submit them.
  const LEGACY_KEY_ONLY_EVENT_TYPES = new Set([
    FULFILLMENT_EVENT_TYPES.IMS_GROUP_CHANGED,
    FULFILLMENT_EVENT_TYPES.FACS_RELATION_CHANGED,
  ]);

  // FACS namespace of ABV permissions (mac-verse/access-control-schema, llmo.facs).
  const ABV_PERMISSION_PREFIX = 'llmo/';
  const MAX_FORWARDED_PERMISSIONS = 20;
  const ABV_PERMISSION_RE = /^llmo\/[a-z_]{1,64}$/;
  const ROLE_SUBJECT_ID_RE = new Map([
    // Must match IMS_USER_ID_RE in spacecat-fulfillment-worker.
    ['user', /^[A-Za-z0-9]+@[A-Za-z0-9.]+$/],
    // IMS group ident, as in the state-layer access mappings.
    ['group', /^[1-9][0-9]{0,18}$/],
  ]);
  const IMS_ORG_IDENT_RE = /^[A-Za-z0-9]+$/;

  /**
   * `ims_group_changed` is a high-volume topic, so only events that can revoke
   * grants are queued: a user leaving the org (`ETS_GROUP_LEAVE` on the special
   * `_everybody` group). Profile consolidation (`reason: PROFILE_MERGE`) is not a
   * real departure and is skipped, matching MAC's own handling.
   */
  function isOrgLeaveCandidate(event) {
    return event.event_code === 'ETS_GROUP_LEAVE'
      && event.group_name === '_everybody'
      && event.reason !== 'PROFILE_MERGE';
  }

  /**
   * Returns why an org-leave candidate cannot be queued, or null when it can.
   */
  function orgLeaveDefect(event) {
    if (!IMS_ORG_ID_RE.test(event.enrolling_entity ?? '')) {
      return 'invalid enrolling_entity';
    }
    if (!Array.isArray(event.mem_rem) || !event.mem_rem.some(hasText)) {
      return 'no user ids in mem_rem';
    }
    return null;
  }

  /** Forwards an event identifier only when it is a non-empty string, capped in length. */
  function eventId(value) {
    return hasText(value) ? value.slice(0, MAX_EVENT_ID_LENGTH) : undefined;
  }

  /** An event identifier that is safe to log and queue, or undefined. */
  function logSafeId(value) {
    const id = eventId(value);
    return id && LOG_SAFE_ID_RE.test(id) ? id : undefined;
  }

  /** Forwards the notification timestamp only when it is numeric. */
  function numericTimestamp(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    return typeof value === 'string' && /^\d+$/.test(value) ? value : undefined;
  }

  /**
   * Builds the queued message for an org-leave event. Only the fields the worker
   * needs are forwarded, so optional PII on the notification (e.g. `pers_email`
   * on the `_ext` topic) never reaches SQS.
   */
  function toOrgLeaveMessage(event, eventType) {
    return {
      fulfillment_event_type: eventType,
      // The worker's generic error logging keys on owner_id.
      owner_id: event.enrolling_entity,
      event_code: event.event_code,
      group_name: event.group_name,
      enrolling_entity: event.enrolling_entity,
      mem_rem: [...new Set(event.mem_rem.filter(hasText).map((userId) => userId.trim()))],
      request_id: eventId(event.request_id),
      event_guid: eventId(event.event_guid),
      notif_dts: numericTimestamp(event.notif_dts),
    };
  }

  /**
   * FACS `facs_relation_changed` carries every relation change in every namespace. Each
   * role change is published as a `ROLE_CHANGED` event and, for users and groups, a
   * `PERMISSION_CHANGED` event listing the permissions of that role. Only the latter is
   * queued when it names an ABV permission, so any role granting ABV access (including
   * custom roles) triggers one sync. The event carries no direction: the worker reads the
   * subject's current permissions from FACS.
   */
  function isAbvPermissionChangeCandidate(event) {
    return event.eventType === 'PERMISSION_CHANGED'
      && Array.isArray(event.relations)
      && event.relations.some((relation) => typeof relation === 'string'
        && relation.startsWith(ABV_PERMISSION_PREFIX));
  }

  /**
   * Returns the IMS org ID of a FACS org object, accepting the bare ident or the
   * `@AdobeOrg` form, or null when it is neither.
   */
  function facsOrgId(object) {
    if (!isObject(object) || String(object.type).toLowerCase() !== 'org' || !hasText(object.id)) {
      return null;
    }
    const id = object.id.trim();
    if (IMS_ORG_ID_RE.test(id)) {
      return id;
    }
    return IMS_ORG_IDENT_RE.test(id) ? `${id}@AdobeOrg` : null;
  }

  /**
   * Returns why an ABV permission-change candidate cannot be queued, or null when it can.
   */
  function permissionChangeDefect(event) {
    if (!facsOrgId(event.object)) {
      return 'invalid org object';
    }
    const { subject } = event;
    const subjectIdRe = isObject(subject)
      ? ROLE_SUBJECT_ID_RE.get(String(subject.type).toLowerCase()) : undefined;
    if (!subjectIdRe) {
      return 'unsupported subject type';
    }
    if (!hasText(subject.id) || !subjectIdRe.test(subject.id.trim())) {
      return 'invalid subject id';
    }
    return null;
  }

  /**
   * Builds the queued message for an ABV permission change. The worker treats it as a
   * trigger and reads the subject's current permissions from FACS, so only identifiers
   * (and the ABV permission names, for logging) are forwarded.
   */
  function toPermissionChangeMessage(event, eventType) {
    const imsOrgId = facsOrgId(event.object);
    return {
      fulfillment_event_type: eventType,
      // The worker's generic error logging keys on owner_id.
      owner_id: imsOrgId,
      ims_org_id: imsOrgId,
      subject_type: event.subject.type.toLowerCase(),
      subject_id: event.subject.id.trim(),
      permissions: [...new Set(event.relations.filter((relation) => typeof relation === 'string'
        && ABV_PERMISSION_RE.test(relation)))].slice(0, MAX_FORWARDED_PERMISSIONS),
      event_id: logSafeId(event.eventId),
      event_time: eventId(event.eventTime),
    };
  }

  /** Validates and converts one decoded FACS relation-change event; null when ignored. */
  function processPermissionChangeEvent(event, validationStatus) {
    if (!isObject(event)) {
      throw new Error('Invalid event, content must be a JSON object');
    }
    const requestId = logSafeId(event.eventId) || NO_REQUEST_ID;
    if (!isAbvPermissionChangeCandidate(event)) {
      validationStatus.push({ status: IGNORED, requestId });
      return null;
    }
    const defect = permissionChangeDefect(event);
    if (defect) {
      // An ABV permission change that cannot be acted on may mean a payload change upstream.
      log.warn(`Ignoring ABV permission-change event (requestId: ${requestId}): ${defect}`);
      validationStatus.push({ status: IGNORED, requestId });
      return null;
    }
    const message = toPermissionChangeMessage(
      event,
      FULFILLMENT_EVENT_TYPES.FACS_RELATION_CHANGED,
    );
    log.info(`Queueing ABV permission-change event for org ${message.ims_org_id} (requestId: ${requestId}, permissions: ${message.permissions.join(',')}, subject: ${message.subject_type})`);
    validationStatus.push({ status: ACCEPTED, requestId });
    return message;
  }

  async function queueEventsForProcessing(hoolihanEventArray, eventType) {
    if (!Array.isArray(hoolihanEventArray)) {
      const error = new Error('Invalid event envelope, must be an array');
      error.code = INVALID_EVENT_ERROR_CODE;
      throw error;
    }

    // Pull all fulfillment events from the envelope and prepare to be sent to SQS
    const validationStatus = [];
    const fulfillmentEvents = hoolihanEventArray.map((hoolihanEvent) => {
      try {
        if (!isObject(hoolihanEvent) || !hasText(hoolihanEvent.value?.content)) {
          throw new Error('Invalid event, must have a "value" property with a "content" property');
        }

        // Parse the event payload from Base64 to JSON
        const eventContent = Buffer.from(hoolihanEvent.value.content, 'base64').toString('utf-8');
        const fulfillmentEvent = JSON.parse(eventContent);

        if (eventType === FULFILLMENT_EVENT_TYPES.FACS_RELATION_CHANGED) {
          return processPermissionChangeEvent(fulfillmentEvent, validationStatus);
        }

        if (eventType === FULFILLMENT_EVENT_TYPES.IMS_GROUP_CHANGED) {
          if (!isObject(fulfillmentEvent)) {
            throw new Error('Invalid event, content must be a JSON object');
          }
          const requestId = eventId(fulfillmentEvent.request_id)
            || eventId(fulfillmentEvent.event_guid)
            || NO_REQUEST_ID;
          if (!isOrgLeaveCandidate(fulfillmentEvent)) {
            validationStatus.push({ status: IGNORED, requestId });
            return null;
          }
          const defect = orgLeaveDefect(fulfillmentEvent);
          if (defect) {
            // A leave event that cannot be acted on may mean a payload change upstream.
            log.warn(`Ignoring org-leave event (requestId: ${requestId}): ${defect}`);
            validationStatus.push({ status: IGNORED, requestId });
            return null;
          }
          const message = toOrgLeaveMessage(fulfillmentEvent, eventType);
          log.info(`Queueing org-leave event for org ${message.enrolling_entity} (requestId: ${requestId}, users: ${message.mem_rem.length})`);
          validationStatus.push({ status: ACCEPTED, requestId });
          return message;
        }

        // Add fulfillment_event_type to the event
        fulfillmentEvent.fulfillment_event_type = eventType;

        validationStatus.push({
          status: ACCEPTED,
          requestId: fulfillmentEvent.external_request_id || 'no-external-request-id',
        });

        return fulfillmentEvent;
      } catch (error) {
        log.error(`Failed to process hoolihanEventId: ${hoolihanEvent.id || 'no-hoolihan-id'}, Message: ${error.message}`);

        validationStatus.push({
          status: REJECTED,
        });
      }
      return null;
    }).filter((event) => event !== null);

    for (const fulfillmentEvent of fulfillmentEvents) {
      // Failure to send a message to the queue will result in an Error response, meaning the
      // event push will be retried by the publisher (Hoolihan). If we were to return a 2xx
      // response instead and fail to queue the event, then it would be lost.

      // eslint-disable-next-line no-await-in-loop
      await sqs.sendMessage(queueUrl, fulfillmentEvent);
    }

    return validationStatus;
  }

  function countByStatus(results, status) {
    return results.reduce((count, result) => count + (status === result.status ? 1 : 0), 0);
  }

  /**
   * Process an array of fulfillment_completed events, in the format produced by the Fulfillment
   * Gateway and delivered by the Hoolihan pipeline.
   *
   * @param {Object} requestContext - Context of the request.
   * @param {Array<HoolihanEvent>} requestContext.data - Array of Hoolihan events for processing.
   * @returns {Promise<Response|*>} ProcessingStatus[] response, with an entry for each event in
   * the request.
   * @throws {Error} If there is a problem with the SQS queue.
   */
  async function processFulfillmentEvents(requestContext) {
    try {
      const eventType = requestContext.params?.eventType
        || FULFILLMENT_EVENT_TYPES.EDGE_DELIVERY_SERVICES;

      // Validate eventType
      if (!Object.values(FULFILLMENT_EVENT_TYPES).includes(eventType)) {
        log.error(`Invalid event type: ${eventType}`);
        return createResponse({ message: 'Bad Request - Invalid event type' }, 400, {
          'x-error': 'Bad Request - Invalid event type',
        });
      }

      // Org-leave and ABV permission-change events change access downstream, so only legacy API
      // key callers (the Hoolihan integration's route-scoped key) may submit them, not any
      // signed-in user. This runs before the envelope is validated.
      if (LEGACY_KEY_ONLY_EVENT_TYPES.has(eventType)
        && requestContext.attributes?.authInfo?.getType?.() !== 'legacyApiKey') {
        log.warn(`Rejected ${eventType} events from a non-legacy-API-key caller`);
        return forbidden('Only legacy API key callers may submit this event type');
      }

      const results = await queueEventsForProcessing(requestContext.data, eventType);
      const acceptedCount = countByStatus(results, ACCEPTED);
      const ignoredCount = countByStatus(results, IGNORED);
      const rejectedCount = results.length - acceptedCount - ignoredCount;

      log.info(`Fulfillment events processed [${eventType}]. Total: ${results.length} (Accepted: ${acceptedCount}, Ignored: ${ignoredCount}, Rejected: ${rejectedCount})`);
      return createResponse(results, 202);
    } catch (error) {
      if (error.code === INVALID_EVENT_ERROR_CODE) {
        log.error(`Bad request, unable to process event. Message: ${error.message}`);
        return new Response('', {
          status: 400,
          headers: {
            'x-error': 'Bad Request',
          },
        });
      }
      // Unknown error code; re-throw
      throw error;
    }
  }

  return {
    processFulfillmentEvents,
  };
}

export default FulfillmentController;
