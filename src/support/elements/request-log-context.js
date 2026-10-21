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

import { getTraceId } from '@adobe-aem-sites/spacecat-shared-utils';
import { scrubDeep } from '../feedback-redaction.js';

const FIELDS = [
  'source', 'clientId', 'consumerId', 'consumerName', 'reportedSource',
  'requestId', 'traceId', 'reportedTraceId', 'route', 'requestMethod', 'spaceCatId', 'brandId', 'siteId',
];

export function safeRequestLogContext(context, secrets = []) {
  return Object.fromEntries(FIELDS.flatMap((key) => {
    const value = context[key];
    if (typeof value !== 'string' || !value.trim()) {
      return [];
    }
    const redacted = secrets.filter(Boolean).reduce(
      (text, secret) => text.replaceAll(secret, '[redacted]'),
      value,
    );
    return [[key, scrubDeep(redacted, {}).slice(0, 300)]];
  }));
}

export function elementsRequestLogContext(context, source) {
  const headers = context.pathInfo?.headers;
  return {
    source,
    clientId: context.s2sConsumer?.getClientId?.(),
    consumerId: context.s2sConsumer?.getConsumerId?.() ?? context.s2sConsumer?.getId?.(),
    consumerName: context.s2sConsumer?.getConsumerName?.(),
    reportedSource: headers?.['x-spacecat-source'],
    requestId: context.invocation?.id,
    traceId: context.traceId || getTraceId(),
    reportedTraceId: headers?.['x-trace-id'],
    route: context.pathInfo?.suffix?.split('?')[0],
    requestMethod: context.request?.method || context.pathInfo?.method,
    spaceCatId: context.params?.spaceCatId,
    brandId: context.params?.brandId,
    siteId: context.params?.siteId,
  };
}
