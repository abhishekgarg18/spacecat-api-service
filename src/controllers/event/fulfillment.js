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
 * events from the Fulfillment Gateway, and IMS `group_changed` notifications
 * (event type `ims-group-changed`), both delivered by Hoolihan. Events are queued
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

  const FULFILLMENT_EVENT_TYPES = {
    EDGE_DELIVERY_SERVICES: 'edge-delivery-services',
    AEM_SITES_OPTIMIZER: 'aem-sites-optimizer',
    LLM_OPTIMIZER: 'llm-optimizer',
    // Must match IMS_GROUP_CHANGED_EVENT_TYPE in spacecat-fulfillment-worker.
    IMS_GROUP_CHANGED: 'ims-group-changed',
  };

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

      // Org-leave events revoke grants downstream, so only legacy API key callers (the
      // Hoolihan integration's route-scoped key) may submit them, not any signed-in user.
      // This runs before the envelope is validated.
      if (eventType === FULFILLMENT_EVENT_TYPES.IMS_GROUP_CHANGED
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
