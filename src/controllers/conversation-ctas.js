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

import { randomUUID } from 'node:crypto';
import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import {
  CONVERSATION_CTA_CATALOG,
  CTA_TRIGGER_IDS,
  CTA_UUID_RE,
  matchesCtaDefinition,
  resolveConversationCta,
} from '../support/conversation-cta-catalog.js';
import {
  CtaError,
  authorizeCtaOrganization,
  callerOffers,
  ctaEligibility,
  ctaErrorResponse,
  ctaQuery,
  hasOpenServiceRequest,
  loadCtaOffer,
  offerRequest,
  requestReceipt,
  serviceRequestsEnabled,
  verifyCtaScope,
} from '../support/conversation-ctas.js';

const EVENTS = Object.freeze({
  impression: 'impression_at',
  opened: 'opened_at',
  dismissed: 'dismissed_at',
});

function boundedId(value, optional = false) {
  return (
    (optional && value === undefined)
    || (typeof value === 'string' && value.trim().length > 0 && value.length <= 128
      && !value.includes('\0'))
  );
}

function validateEvaluation(data) {
  const allowed = ['sessionId', 'turnId', 'pageId', 'brandId', 'siteId', 'triggerIds', 'source'];
  if (
    !data
    || Object.keys(data).some((key) => !allowed.includes(key))
    || !boundedId(data.sessionId, true)
    || !boundedId(data.turnId)
    || !boundedId(data.pageId, true)
    || !['conversation_ui', 'mcp'].includes(data.source)
    || !Array.isArray(data.triggerIds)
    || data.triggerIds.length < 1
    || data.triggerIds.length > 3
    || new Set(data.triggerIds).size !== data.triggerIds.length
    || !data.triggerIds.every((id) => CTA_TRIGGER_IDS.includes(id))
  ) {
    throw new CtaError(400, 'INVALID_EVALUATION');
  }
  if ([data.brandId, data.siteId].some((id) => (
    id !== undefined && (typeof id !== 'string' || !CTA_UUID_RE.test(id))
  ))) {
    throw new CtaError(400, 'INVALID_SCOPE');
  }
}

function success(data, status = 200) {
  return createResponse(data, status, { 'cache-control': 'no-store' });
}

export default function ConversationCtasController() {
  const evaluate = async (context) => {
    try {
      const auth = await authorizeCtaOrganization(context, { allowDisabled: true });
      validateEvaluation(context.data);
      const input = context.data;
      const sessionId = input.sessionId ?? randomUUID();
      if (!auth.enabled) {
        return success({ sessionId, ctas: [] });
      }
      const scope = await verifyCtaScope(context, auth, input);
      const definitions = CONVERSATION_CTA_CATALOG.filter(
        (definition) => matchesCtaDefinition(definition, input.triggerIds, input.pageId),
      );
      const ctas = await Promise.all(
        definitions.map(async (definition) => {
          if (!(await ctaEligibility(auth, definition, context))) {
            return null;
          }
          if (definition.action.type === 'service_request'
            && await hasOpenServiceRequest(auth, definition.action.serviceId, scope.brandId)) {
            return null;
          }
          const resolution = { relativeUrls: input.source === 'conversation_ui' };
          let lookup = callerOffers(auth)
            .eq('session_id', sessionId)
            .eq('cta_id', definition.ctaId);
          lookup = scope.brandId
            ? lookup.eq('brand_id', scope.brandId)
            : lookup.is('brand_id', null);
          let offer = await ctaQuery(lookup.maybeSingle());
          if (!offer) {
            const candidate = {
              id: randomUUID(),
              organization_id: auth.organizationId,
              actor_hash: auth.actorHash,
              session_id: sessionId,
              turn_id: input.turnId,
              cta_id: definition.ctaId,
              cta_version: definition.version,
              trigger_id: definition.triggerIds.find((id) => input.triggerIds.includes(id)),
              action_type: definition.action.type,
              source: input.source,
              brand_id: scope.brandId ?? null,
              site_id: scope.siteId ?? null,
              scope_snapshot: scope,
            };
            // Resolve before writing: an invalid registry/origin must never create an offer.
            if (!resolveConversationCta(
              candidate,
              scope,
              context.env.ABV_CTA_UI_ORIGIN,
              resolution,
            )) {
              return null;
            }
            const inserted = await auth.client
              .from('conversation_cta_offers')
              .insert(candidate)
              .select('*')
              .single();
            if (inserted.error?.code === '23505') {
              let raced = callerOffers(auth)
                .eq('session_id', sessionId)
                .eq('cta_id', definition.ctaId);
              raced = scope.brandId
                ? raced.eq('brand_id', scope.brandId)
                : raced.is('brand_id', null);
              offer = await ctaQuery(raced.single());
            } else if (inserted.error) {
              throw Object.assign(new Error('CTA storage unavailable'), { cause: inserted.error });
            } else {
              offer = inserted.data;
            }
          }
          // Site is not part of the durable identity. Never rebind or broaden its snapshot.
          if ((scope.siteId || null) !== offer.site_id) {
            return null;
          }
          if (await offerRequest(auth, offer.id)) {
            return null;
          }
          const authoritative = await loadCtaOffer(context, auth, offer.id, scope, resolution);
          if (!authoritative.cta) {
            return null;
          }
          if (offer.dismissed_at) {
            if (!input.triggerIds.includes('explicit_staff_follow_up')) {
              return null;
            }
            // An explicit new ask may revive an unaccepted offer, never a request or its consent.
            offer = await ctaQuery(auth.client.from('conversation_cta_offers')
              .update({ dismissed_at: null })
              .eq('id', offer.id)
              .eq('organization_id', auth.organizationId)
              .eq('actor_hash', auth.actorHash)
              .eq('dismissed_at', offer.dismissed_at)
              .select('*')
              .maybeSingle());
            if (!offer) {
              return null;
            }
          }
          // Revival keeps the durable offer's first impression/open attribution.
          return {
            ...authoritative.cta,
            triggerId: definition.triggerIds.find((id) => input.triggerIds.includes(id)),
            source: input.source,
          };
        }),
      );
      return success({ sessionId, ctas: ctas.filter(Boolean) });
    } catch (error) {
      return ctaErrorResponse(error, context);
    }
  };

  const getOffer = async (context) => {
    try {
      const auth = await authorizeCtaOrganization(context);
      const { offer, cta } = await loadCtaOffer(context, auth, context.params.offerId);
      if (offer.action_type === 'service_request' && !serviceRequestsEnabled(context)) {
        throw new CtaError(403, 'SERVICE_REQUESTS_DISABLED');
      }
      const request = await offerRequest(auth, offer.id);
      if (!cta && !request) {
        throw new CtaError(410, 'CTA_RETIRED');
      }
      return success({
        cta,
        dismissed: Boolean(offer.dismissed_at),
        retired: !cta,
        ...(request ? { request: requestReceipt(request) } : {}),
      });
    } catch (error) {
      return ctaErrorResponse(error, context);
    }
  };

  const recordEvent = async (context) => {
    try {
      const auth = await authorizeCtaOrganization(context);
      const data = context.data || {};
      if (Object.keys(data).length !== 1 || typeof data.event !== 'string'
        || !Object.hasOwn(EVENTS, data.event)) {
        throw new CtaError(400, 'INVALID_EVENT');
      }
      const { offer, cta } = await loadCtaOffer(context, auth, context.params.offerId);
      if (offer.action_type === 'service_request' && !serviceRequestsEnabled(context)) {
        throw new CtaError(403, 'SERVICE_REQUESTS_DISABLED');
      }
      if (!cta) {
        throw new CtaError(410, 'CTA_RETIRED');
      }
      const column = EVENTS[data.event];
      await ctaQuery(
        auth.client
          .from('conversation_cta_offers')
          .update({ [column]: new Date().toISOString() })
          .eq('id', offer.id)
          .eq('organization_id', auth.organizationId)
          .eq('actor_hash', auth.actorHash)
          .is(column, null),
      );
      return success({ ok: true });
    } catch (error) {
      return ctaErrorResponse(error, context);
    }
  };

  return { evaluate, getOffer, recordEvent };
}
