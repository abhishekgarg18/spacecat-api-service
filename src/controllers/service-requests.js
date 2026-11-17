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
import { createResponse } from '@adobe-aem-sites/spacecat-shared-http-utils';
import { isValidEmail } from '@adobe-aem-sites/spacecat-shared-utils';
import { BaseSlackClient, SLACK_TARGETS } from '@adobe-aem-sites/spacecat-shared-slack-client';
import { CTA_UUID_RE } from '../support/conversation-cta-catalog.js';
import {
  CtaError,
  authorizeCtaOrganization,
  ctaErrorResponse,
  ctaFailureMetadata,
  ctaStaffAuditActor,
  ctaQuery,
  loadCtaOffer,
  offerRequest,
  requestReceipt,
  requireCtaStaff,
  serviceRequestsEnabled,
} from '../support/conversation-ctas.js';

const STATUSES = ['NEW', 'CONTACTED', 'CLOSED'];
const QUEUE_COLUMNS = [
  'id', 'cta_offer_id', 'organization_id', 'service_id', 'brand_id', 'contact_name',
  'contact_email', 'brief', 'copy_version', 'consent_version', 'consent_locale', 'consented_at', 'status',
  'created_at', 'updated_at', 'notified_at',
];
const QUEUE_FIELDS = `${QUEUE_COLUMNS.join(',')},conversation_cta_offers(scope_snapshot)`;

// Versioned opaque cursors follow the existing scoped keyset cursor convention.
function queueCursor(raw, scope) {
  if (raw === null) {
    return null;
  }
  try {
    if (!raw || raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) {
      throw new Error();
    }
    const bytes = Buffer.from(raw, 'base64url');
    if (bytes.toString('base64url') !== raw) {
      throw new Error();
    }
    const value = JSON.parse(bytes.toString('utf8'));
    const timestamp = value?.createdAt;
    if (value?.v !== 1 || typeof value.id !== 'string' || !CTA_UUID_RE.test(value.id)
      || typeof timestamp !== 'string'
      || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(timestamp)
      || timestamp.startsWith('0000-')
      || !Number.isFinite(Date.parse(timestamp))
      || new Date(timestamp).toISOString().slice(0, 19) !== timestamp.slice(0, 19)
      || Object.keys(value).sort().join(',') !== 'createdAt,id,scope,v'
      || value.scope !== scope) {
      throw new Error();
    }
    return value;
  } catch {
    throw new CtaError(400, 'INVALID_QUERY');
  }
}

function staffRequestDto(row) {
  const dto = Object.fromEntries(QUEUE_COLUMNS.map((key) => [key, row[key]]));
  const snapshot = row.conversation_cta_offers?.scope_snapshot;
  dto.conversation_cta_offers = {
    scope_snapshot: snapshot ? {
      organizationId: snapshot.organizationId,
      organizationName: snapshot.organizationName,
      ...(snapshot.brandId ? { brandId: snapshot.brandId, brandName: snapshot.brandName } : {}),
      ...(snapshot.siteId ? { siteId: snapshot.siteId } : {}),
    } : null,
  };
  return dto;
}

function success(data, status = 200) {
  return createResponse(data, status, { 'cache-control': 'no-store' });
}

function requestPayload(data, cta, offerId) {
  if (data.ctaVersion !== cta.version || data.copyVersion !== cta.action.copyVersion) {
    throw new CtaError(409, 'CTA_CHANGED');
  }
  if (data.consent?.accepted !== true || data.consent?.version !== cta.action.consentVersion) {
    throw new CtaError(400, 'CONSENT_REQUIRED');
  }
  const name = typeof data.contact?.name === 'string' ? data.contact.name.trim() : '';
  const email = typeof data.contact?.email === 'string' ? data.contact.email.trim() : '';
  const { locale } = data.consent;
  let brief = '';
  if (data.brief !== undefined) {
    brief = typeof data.brief === 'string' ? data.brief.trim() : null;
  }
  // Reject PostgreSQL NULs and invalid email before attempting an insert.
  let invalidField;
  if (!name || name.length > 200 || name.includes('\0')) {
    invalidField = 'contact.name';
  } else if (!email || email.length > 254 || !isValidEmail(email)
    || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email)) {
    invalidField = 'contact.email';
  } else if (brief === null || brief.length > 2000 || brief.includes('\0')) {
    invalidField = 'brief';
  } else if (typeof locale !== 'string' || locale.length > 35
    || !/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(locale)) {
    invalidField = 'consent.locale';
  }
  const allowed = ['ctaOfferId', 'ctaVersion', 'copyVersion', 'contact', 'brief', 'consent'];
  if (
    Object.keys(data).some((key) => !allowed.includes(key))
    || Object.keys(data.contact || {}).some((key) => !['name', 'email'].includes(key))
    || Object.keys(data.consent || {}).some((key) => !['accepted', 'version', 'locale'].includes(key))
    || invalidField
  ) {
    throw Object.assign(new CtaError(400, 'INVALID_REQUEST'), { field: invalidField });
  }
  // Canonical property order is the replay contract. Never log or persist this JSON.
  return {
    ctaOfferId: offerId,
    ctaVersion: data.ctaVersion,
    copyVersion: data.copyVersion,
    name,
    email,
    brief,
    consentVersion: data.consent.version,
    consentLocale: locale,
  };
}

function replayResponse(existing, payloadHash) {
  if (existing.payload_hash !== payloadHash) {
    throw new CtaError(409, 'CTA_ACTION_ALREADY_COMPLETED');
  }
  return success(requestReceipt(existing));
}

function slackText(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

async function notifyStaff(context, auth, request, scope) {
  try {
    const slack = BaseSlackClient.createFrom(context, SLACK_TARGETS.WORKSPACE_INTERNAL);
    await slack.postMessage({
      channel: context.env.SERVICE_REQUEST_SLACK_CHANNEL_ID,
      text: `Staff follow-up request ${request.id}\nOrganization: ${slackText(scope.organizationName)} (${scope.organizationId})${
        scope.brandId ? `\nBrand: ${slackText(scope.brandName)} (${scope.brandId})` : ''
      }`,
      unfurl_links: false,
      unfurl_media: false,
    });
    await ctaQuery(
      auth.client
        .from('service_requests')
        .update({ notified_at: new Date().toISOString() })
        .eq('id', request.id)
        .is('notified_at', null),
    );
  } catch (error) {
    // The durable staff queue is the recovery path; never resend on customer replay.
    context.log?.warn('Service request notification failed', {
      requestId: request.id,
      failureClass: error?.cause ? 'storage' : 'delivery',
      ...ctaFailureMetadata(error),
    });
  }
}

export default function ServiceRequestsController() {
  const create = async (context) => {
    try {
      const auth = await authorizeCtaOrganization(context);
      if (!serviceRequestsEnabled(context)) {
        throw new CtaError(403, 'SERVICE_REQUESTS_DISABLED');
      }
      const data = context.data || {};
      if (typeof data.ctaOfferId !== 'string' || !CTA_UUID_RE.test(data.ctaOfferId)) {
        throw new CtaError(400, 'INVALID_OFFER');
      }
      const { offer, cta, scope } = await loadCtaOffer(context, auth, data.ctaOfferId);
      if (!cta) {
        throw new CtaError(410, 'CTA_RETIRED');
      }
      if (offer.action_type !== 'service_request' || cta.action.type !== 'service_request') {
        throw new CtaError(400, 'INVALID_ACTION');
      }
      const payload = requestPayload(data, cta, offer.id);
      const payloadHash = createHmac('sha256', context.env.ABV_ID_HASH_SALT)
        .update('service-request-payload:v1:')
        .update(JSON.stringify(payload))
        .digest('hex');
      const existing = await offerRequest(auth, offer.id);
      if (existing) {
        return replayResponse(existing, payloadHash);
      }
      if (offer.dismissed_at) {
        throw new CtaError(410, 'CTA_RETIRED');
      }
      const { data: request, error } = await auth.client
        .from('service_requests')
        .insert({
          cta_offer_id: offer.id,
          organization_id: auth.organizationId,
          actor_hash: auth.actorHash,
          service_id: cta.action.serviceId,
          brand_id: offer.brand_id,
          cta_version: cta.version,
          contact_name: payload.name,
          contact_email: payload.email,
          brief: payload.brief || null,
          copy_version: payload.copyVersion,
          consent_version: payload.consentVersion,
          consent_locale: payload.consentLocale,
          consented_at: new Date().toISOString(),
          payload_hash: payloadHash,
          status: 'NEW',
        })
        .select('id,service_id,status,created_at')
        .single();
      if (error?.code === '23505') {
        const winner = await offerRequest(auth, offer.id);
        if (winner) {
          return replayResponse(winner, payloadHash);
        }
        throw new CtaError(409, 'REQUEST_ALREADY_OPEN');
      }
      if (error) {
        throw Object.assign(new Error('CTA storage unavailable'), { cause: error });
      }
      await notifyStaff(context, auth, request, scope);
      return success(requestReceipt(request), 201);
    } catch (error) {
      return ctaErrorResponse(error, context);
    }
  };

  const list = async (context) => {
    try {
      const client = requireCtaStaff(context);
      const actorHash = ctaStaffAuditActor(context);
      const query = new URLSearchParams(context.invocation?.event?.rawQueryString || '');
      const status = query.get('status');
      const organizationId = query.get('organizationId')?.toLowerCase();
      const unnotified = query.get('unnotified');
      if ((status !== null && !STATUSES.includes(status))
        || (organizationId !== undefined && !CTA_UUID_RE.test(organizationId))
        || (unnotified !== null && !['true', 'false'].includes(unnotified))
        || [...query.keys()].some((key) => !['status', 'cursor', 'organizationId', 'unnotified'].includes(key)
          || query.getAll(key).length !== 1)) {
        throw new CtaError(400, 'INVALID_QUERY');
      }
      const scope = JSON.stringify([status, organizationId ?? null, unnotified === 'true']);
      const cursor = queueCursor(query.get('cursor'), scope);
      let rows = client
        .from('service_requests')
        .select(QUEUE_FIELDS)
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(101);
      if (cursor) {
        // Both interpolated scalars have passed strict timestamp/UUID validation above.
        rows = rows.or(`created_at.gt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.gt.${cursor.id})`);
      }
      if (status) {
        rows = rows.eq('status', status);
      }
      if (organizationId) {
        rows = rows.eq('organization_id', organizationId);
      }
      if (unnotified === 'true') {
        rows = rows.is('notified_at', null);
      }
      const page = await ctaQuery(rows);
      const hasMore = page.length > 100;
      const requests = page.slice(0, 100).map(staffRequestDto);
      const last = requests.at(-1);
      const nextCursor = hasMore ? Buffer.from(JSON.stringify({
        v: 1, createdAt: last.created_at, id: last.id, scope,
      })).toString('base64url') : null;
      context.log?.info?.('Staff service request queue read', {
        actorHash, count: requests.length, hasMore,
      });
      return success({ requests, pagination: { limit: 100, cursor: nextCursor, hasMore } });
    } catch (error) {
      return ctaErrorResponse(error, context);
    }
  };

  const getById = async (context) => {
    try {
      const client = requireCtaStaff(context);
      const actorHash = ctaStaffAuditActor(context);
      const { requestId } = context.params;
      if (!CTA_UUID_RE.test(requestId)) {
        throw new CtaError(400, 'INVALID_REQUEST');
      }
      const row = await ctaQuery(client.from('service_requests')
        .select(QUEUE_FIELDS).eq('id', requestId).maybeSingle());
      if (!row) {
        throw new CtaError(404, 'NOT_FOUND');
      }
      context.log?.info?.('Staff service request read', { actorHash, requestId });
      return success(staffRequestDto(row));
    } catch (error) {
      return ctaErrorResponse(error, context);
    }
  };

  const updateStatus = async (context) => {
    try {
      const client = requireCtaStaff(context);
      const actorHash = ctaStaffAuditActor(context);
      const { requestId } = context.params;
      const data = context.data || {};
      if (
        !CTA_UUID_RE.test(requestId)
        || Object.keys(data).length !== 1
        || !STATUSES.includes(data.status)
      ) {
        throw new CtaError(400, 'INVALID_REQUEST');
      }
      const row = await ctaQuery(
        client
          .from('service_requests')
          .update({ status: data.status })
          .eq('id', requestId)
          .select('id,service_id,status,created_at')
          .maybeSingle(),
      );
      if (!row) {
        throw new CtaError(404, 'NOT_FOUND');
      }
      context.log?.info?.('Staff service request status updated', { actorHash, requestId, status: row.status });
      return success(requestReceipt(row));
    } catch (error) {
      if (error.cause?.code === '23505') {
        return ctaErrorResponse(new CtaError(409, 'REQUEST_ALREADY_OPEN'), context);
      }
      return ctaErrorResponse(error, context);
    }
  };

  return {
    create, list, getById, updateStatus,
  };
}
