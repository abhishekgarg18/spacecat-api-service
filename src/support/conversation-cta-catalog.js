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

/**
 * @typedef {'prompt_selection_uncertain'|'prompt_strategy_stuck'|
 * 'explicit_staff_follow_up'} ConversationCtaTriggerId
 */
/**
 * @typedef {{type:'navigate',routeId:string}|{type:'service_request',serviceId:string,
 * copyVersion:string,consentVersion:string,consentKey:string,
 * briefLabelKey:string}} ConversationCtaAction
 * @typedef {{titleKey:string,bodyKey:string,actionLabelKey:string,title:string,
 * body:string,actionLabel:string}} ConversationCtaPresentation
 * @typedef {{ctaId:string,version:string,triggerIds:ConversationCtaTriggerId[],pageIds?:string[],
 * audience:'llmo-org',eligibilityFlag:string,copyVersion:string,
 * presentation:ConversationCtaPresentation,action:ConversationCtaAction}} ConversationCtaDefinition
 * @typedef {{type:'navigate',routeId:string,href:string}|{type:'service_request',serviceId:string,
 * reviewUrl:string,copyVersion:string,consentVersion:string,consentKey:string,
 * briefLabelKey:string}} ResolvedConversationCtaAction
 * @typedef {{offerId:string,ctaId:string,version:string,triggerId:ConversationCtaTriggerId,
 * source:'conversation_ui'|'mcp',organizationId:string,organizationName:string,brandId?:string,
 * brandName?:string,siteId?:string,presentation:ConversationCtaPresentation,
 * action:ResolvedConversationCtaAction}} ResolvedConversationCta
 */

export const CTA_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const CTA_TRIGGER_IDS = Object.freeze([
  'prompt_selection_uncertain',
  'prompt_strategy_stuck',
  'explicit_staff_follow_up',
]);

export const CTA_ROUTE_PATHS = Object.freeze({
  'prompt-strategy': '/org/{organizationId}/prompt-strategy',
  'service-request': '/org/{organizationId}/service-request?offerId={offerId}',
});

/** @type {Readonly<ConversationCtaDefinition>[]} */
export const CONVERSATION_CTA_CATALOG = Object.freeze([
  Object.freeze({
    ctaId: 'prompt_strategy_help',
    version: 'prompt_strategy_help_v1',
    triggerIds: Object.freeze([...CTA_TRIGGER_IDS]),
    audience: 'llmo-org',
    eligibilityFlag: 'prompt_strategy_staff_follow_up_enabled',
    copyVersion: 'prompt_strategy_help_v1',
    presentation: Object.freeze({
      titleKey: 'app.conversationCtaPromptStrategyHelpTitle',
      bodyKey: 'app.conversationCtaPromptStrategyHelpBody',
      actionLabelKey: 'app.conversationCtaPromptStrategyHelpAction',
      title: 'Would you like a staff member to help with prompt strategy?',
      body: 'Share a short brief and contact details if you want a staff member to follow up.',
      actionLabel: 'Ask for staff follow-up',
    }),
    action: Object.freeze({
      type: 'service_request',
      serviceId: 'prompt_strategy_help',
      copyVersion: 'prompt_strategy_help_v1',
      consentVersion: 'staff_follow_up_v1',
      consentKey: 'app.conversationCtaStaffFollowUpConsent',
      briefLabelKey: 'app.conversationCtaServiceRequestBriefLabel',
    }),
  }),
]);

function approvedOrigin(origin) {
  const url = new URL(origin);
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || url.search
    || url.hash
    || url.pathname !== '/'
  ) {
    throw new Error('ABV_CTA_UI_ORIGIN must be an approved HTTPS origin');
  }
  return url.origin;
}

function routeUrl(routeId, organizationId, origin, offerId, relative = false) {
  if (
    !Object.hasOwn(CTA_ROUTE_PATHS, routeId)
    || !CTA_UUID_RE.test(organizationId)
    || (routeId === 'service-request' && !CTA_UUID_RE.test(offerId))
  ) {
    throw new Error('Unregistered CTA route or invalid scope');
  }
  const path = CTA_ROUTE_PATHS[routeId]
    .replace('{organizationId}', organizationId)
    .replace('{offerId}', offerId || '');
  return relative ? path : new URL(path, approvedOrigin(origin)).href;
}

export function resolveCtaHref(routeId, organizationId, origin, relative = false) {
  if (routeId === 'service-request') {
    throw new Error('Service requests require an offer');
  }
  return routeUrl(routeId, organizationId, origin, undefined, relative);
}

export function resolveServiceRequestReviewUrl(organizationId, offerId, origin, relative = false) {
  return routeUrl('service-request', organizationId, origin, offerId, relative);
}

export function findCtaDefinition(ctaId, version) {
  return CONVERSATION_CTA_CATALOG.find((cta) => cta.ctaId === ctaId && cta.version === version);
}

export function matchesCtaDefinition(definition, triggerIds, pageId) {
  return (
    definition.audience === 'llmo-org'
    && triggerIds.every((id) => CTA_TRIGGER_IDS.includes(id))
    && definition.triggerIds.every((id) => CTA_TRIGGER_IDS.includes(id))
    && definition.triggerIds.some((id) => triggerIds.includes(id))
    && (!definition.pageIds || definition.pageIds.includes(pageId))
  );
}

export function resolveConversationCta(offer, scope, origin, { relativeUrls = false } = {}) {
  const definition = findCtaDefinition(offer.cta_id, offer.cta_version);
  if (
    !definition
    || !definition.triggerIds.includes(offer.trigger_id)
    || definition.action.type !== offer.action_type
    || !['conversation_ui', 'mcp'].includes(offer.source)
  ) {
    return null;
  }
  const { action } = definition;
  let resolvedAction;
  if (action.type === 'navigate') {
    resolvedAction = {
      type: 'navigate',
      routeId: action.routeId,
      href: resolveCtaHref(action.routeId, scope.organizationId, origin, relativeUrls),
    };
  } else if (action.type === 'service_request') {
    resolvedAction = {
      ...action,
      reviewUrl: resolveServiceRequestReviewUrl(
        scope.organizationId,
        offer.id,
        origin,
        relativeUrls,
      ),
    };
  } else {
    return null;
  }
  return {
    offerId: offer.id,
    ctaId: definition.ctaId,
    version: definition.version,
    triggerId: offer.trigger_id,
    source: offer.source,
    ...scope,
    presentation: definition.presentation,
    action: resolvedAction,
  };
}
