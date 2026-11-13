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

import { createHash } from 'node:crypto';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { isValidUUID } from '@adobe-aem-sites/spacecat-shared-utils';
import { ErrorWithStatusCode } from '../utils.js';
import { createElementsTransport, readBoundedText } from './elements-transport.js';
import { ElementsTransportError } from './errors.js';
import AdminRateLimitError from './admin-rate-limit-error.js';

export const CLAIMS_METADATA_ELEMENT_ID = '3e4a4ff3-2c1e-430c-b693-4e4669d0770b';
const FRESH_MS = 2 * 60 * 60 * 1000;
const REVALIDATE_MS = 5 * 60 * 1000;
const MAX_BYTES = 16 * 1024 * 1024;
const warmSnapshots = new Map();

export class ClaimsMetadataPendingError extends ErrorWithStatusCode {
  constructor(message, retryAfter) {
    super(message, 503);
    this.retryAfter = String(retryAfter);
  }
}

function retrySeconds(until, time) {
  return String(Math.max(1, Math.ceil((until - time) / 1000)));
}

function failureError(failure, time) {
  const retryAfter = retrySeconds(failure.until, time);
  return failure.status === 503
    ? new ClaimsMetadataPendingError('Brand Claims metadata snapshot unavailable', retryAfter)
    : new ElementsTransportError(failure.status, 'Brand Claims metadata upstream unavailable', undefined, { retryAfter });
}

function malformed() {
  return new ElementsTransportError(502, 'Malformed Brand Claims project metadata');
}

function validId(value) {
  return typeof value === 'string' && isValidUUID(value);
}

function validDay(day) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && Number.isFinite(Date.parse(day))
    && new Date(day).toISOString().slice(0, 10) === day;
}

function addProject(index, projectId, entry) {
  index.set(projectId, index.has(projectId) ? { error: 'ambiguous' } : entry);
}

function indexRows(raw, log) {
  if (!Array.isArray(raw?.blocks?.data)) {
    throw malformed();
  }
  const index = new Map();
  let invalidRows = 0;
  raw.blocks.data.forEach((row) => {
    if (!validId(row?.project_id)) {
      invalidRows += 1;
      return;
    }
    const projectId = row.project_id.toLowerCase();
    const day = row?.latest_execution_day;
    if (!['customer_ws_id', 'workspace_id'].every((key) => validId(row[key]))
      || !['customer', 'workspace', 'project', 'is_live']
        .every((key) => typeof row[key] === 'string')
      || !['prompts', 'prompt_executions', 'prompt_units']
        .every((key) => Number.isSafeInteger(row[key]) && row[key] >= 0)
      || (day !== null && (typeof day !== 'string'
        || !/^\d{4}-\d{2}-\d{2}T00:00:00Z$/.test(day)
        || !validDay(day.slice(0, 10))))) {
      addProject(index, projectId, { error: 'schema' });
      invalidRows += 1;
      return;
    }
    addProject(index, projectId, {
      parentWorkspaceId: row.customer_ws_id.toLowerCase(),
      workspaceId: row.workspace_id.toLowerCase(),
      date: day?.slice(0, 10) ?? null,
    });
  });
  if (invalidRows) {
    log.warn('Brand Claims metadata contains unusable projects', { invalidRows });
  }
  return index;
}

function indexSnapshot(snapshot) {
  if (!Array.isArray(snapshot.projects)) {
    throw malformed();
  }
  const index = new Map();
  for (const row of snapshot.projects) {
    if (!validId(row?.projectId)) {
      throw malformed();
    }
    const projectId = row.projectId.toLowerCase();
    if (row.error === 'schema' || row.error === 'ambiguous') {
      addProject(index, projectId, { error: row.error });
    } else if (row.error !== undefined || !validId(row.parentWorkspaceId)
      || !validId(row.workspaceId) || (row.date !== null && !validDay(row.date))) {
      addProject(index, projectId, { error: 'schema' });
    } else {
      addProject(index, projectId, {
        parentWorkspaceId: row.parentWorkspaceId.toLowerCase(),
        workspaceId: row.workspaceId.toLowerCase(),
        date: row.date,
      });
    }
  }
  return index;
}

/**
 * Global provider inventory stays private: only exact, server-owned project matches leave here.
 * Two-hour provider freshness is independent of five-minute warm-Lambda S3 revalidation.
 * The daily 10:00 Europe/Berlin, all-model aggregate can lag actual responses.
 * latest_execution_day is literal, without an offset; it is not model completion proof.
 * https://adobesemrush.slack.com/archives/C0B02FWQYBF/p1794575147913449
 * Unlike prompt usage, this cache needs no DynamoDB coordination infrastructure.
 */
export function createClaimsMetadataCache({
  env, log, s3 = new S3Client({}), now = Date.now, memory = warmSnapshots, fetchMetadata,
}) {
  const bucket = env.S3_BUCKET_NAME;
  // Both aggregates execute in this reporting workspace; row ownership is verified separately.
  const executionWorkspaceId = env.SEMRUSH_PROMPT_USAGE_WORKSPACE_ID;
  const clientId = env.SEMRUSH_ENTERPRISE_CLIENT_ID;
  if (![bucket, executionWorkspaceId, clientId, env.SEMRUSH_ENTERPRISE_CLIENT_SECRET]
    .every((value) => typeof value === 'string' && value.trim().length > 0)
    || !isValidUUID(executionWorkspaceId)) {
    throw new ErrorWithStatusCode('Brand Claims metadata requires S3, execution workspace and Enterprise OAuth configuration', 503);
  }
  const scope = createHash('sha256')
    .update(['https://api.semrush.com', clientId, executionWorkspaceId, bucket].join('|'))
    .digest('hex');
  const key = `semrush/claims-project-metadata/v2/${scope}/snapshot.json`;
  const upstream = fetchMetadata ?? (() => createElementsTransport({
    env, log, isS2SConsumer: true, product: 'seo', maxRetries: 0,
  }).fetchElement(executionWorkspaceId, CLAIMS_METADATA_ELEMENT_ID, {
    filters: { typed_simple: {} },
  }, {
    timeoutMs: 20000, maxRetries: 0, maxResponseBytes: MAX_BYTES, redactWorkspaceInErrors: true,
  }));

  async function load() {
    let stage = 's3-read';
    try {
      let snapshot;
      try {
        const response = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        if (!response.Body) {
          throw malformed();
        }
        const text = await readBoundedText(
          new Response(response.Body.transformToWebStream(), {
            headers: response.ContentLength === undefined
              ? {} : { 'content-length': String(response.ContentLength) },
          }),
          MAX_BYTES,
          () => ({}),
          'Brand Claims metadata snapshot',
        );
        stage = 's3-parse';
        try {
          snapshot = JSON.parse(text);
        } catch (error) {
          if (error instanceof SyntaxError) {
            throw malformed();
          }
          throw error;
        }
        if (!snapshot || typeof snapshot !== 'object') {
          throw malformed();
        }
      } catch (error) {
        if (error.name !== 'NoSuchKey') {
          throw error;
        }
      }
      if (snapshot) {
        stage = 's3-validate';
        const fetchedAt = Date.parse(snapshot.fetchedAt);
        if (!Number.isFinite(fetchedAt)
        || new Date(fetchedAt).toISOString() !== snapshot.fetchedAt || fetchedAt > now()) {
          throw malformed();
        }
        if (fetchedAt + FRESH_MS > now()) {
          const index = indexSnapshot(snapshot);
          return { index, fetchedAt, checkedAt: now() };
        }
      }
      const fetchedAt = now();
      stage = 'provider-fetch';
      const raw = await upstream();
      stage = 'provider-validate';
      const index = indexRows(raw, log);
      const body = JSON.stringify({
        fetchedAt: new Date(fetchedAt).toISOString(),
        projects: [...index].map(([projectId, entry]) => ({ projectId, ...entry })),
      });
      if (Buffer.byteLength(body) > MAX_BYTES) {
        throw malformed();
      }
      stage = 's3-write';
      await s3.send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: body, ContentType: 'application/json',
      }));
      return { index, fetchedAt, checkedAt: now() };
    } catch (error) {
      const status = error instanceof ElementsTransportError || error instanceof AdminRateLimitError
        ? error.status : error.$metadata?.httpStatusCode;
      log.error('Brand Claims metadata cache operation failed', {
        stage,
        ...(Number.isInteger(status) && status >= 100 && status <= 599 && { status }),
        ...(error instanceof AdminRateLimitError
          && ['local_cooldown', 'upstream'].includes(error.source) && { source: error.source }),
      });
      throw error;
    }
  }

  return {
    async get({ parentWorkspaceId, workspaceId, projectIds }) {
      if (![parentWorkspaceId, workspaceId, ...projectIds]
        .every((value) => typeof value === 'string' && isValidUUID(value))
        || parentWorkspaceId.toLowerCase() === workspaceId.toLowerCase()
        || projectIds.length === 0) {
        throw new ErrorWithStatusCode(
          'Brand Claims metadata requires authoritative project and workspace ownership',
          409,
        );
      }
      let state = memory.get(key);
      if (state?.failure && state.failure.until > now()) {
        throw failureError(state.failure, now());
      }
      if (!state?.snapshot || state.snapshot.checkedAt + REVALIDATE_MS <= now()
        || state.snapshot.fetchedAt + FRESH_MS <= now()) {
        if (!state?.pending) {
          state = { pending: load() };
          // A Lambda normally has one scope; bound retained inventories across config rotations.
          if (!memory.has(key) && memory.size >= 4) {
            memory.delete(memory.keys().next().value);
          }
          memory.set(key, state);
        }
        const { pending } = state;
        try {
          const snapshot = await pending;
          if (memory.get(key) === state) {
            memory.set(key, { snapshot });
          }
          state = { snapshot };
        } catch (error) {
          let hint = typeof error.retryAfter === 'string'
            ? Math.ceil(Number(error.retryAfter)) : NaN;
          if (!Number.isFinite(hint) && error instanceof AdminRateLimitError) {
            hint = Math.ceil((Date.parse(error.retryAfter) - now()) / 1000);
          }
          const seconds = Number.isSafeInteger(hint) && hint > 0
            && hint <= Math.floor((Number.MAX_SAFE_INTEGER - now()) / 1000) ? hint : 300;
          let status = 503;
          if (error instanceof ElementsTransportError || error instanceof AdminRateLimitError) {
            status = error.status === 429 ? 429 : 502;
          }
          const failure = {
            until: now() + seconds * 1000,
            status,
          };
          if (memory.get(key) === state) {
            memory.set(key, { failure });
          }
          throw failureError(failure, now());
        }
      }
      const { index, fetchedAt } = state.snapshot;
      const selectedIds = [...new Set(projectIds.map((id) => id.toLowerCase()))];
      let missing = false;
      const projects = selectedIds.map((projectId) => {
        const row = index.get(projectId);
        if (!row) {
          missing = true;
          return null;
        }
        if (row.error === 'ambiguous') {
          throw new ElementsTransportError(502, 'Ambiguous Brand Claims project metadata ownership');
        }
        if (row.error) {
          throw malformed();
        }
        if (row.parentWorkspaceId !== parentWorkspaceId.toLowerCase()
          || row.workspaceId !== workspaceId.toLowerCase()) {
          throw new ElementsTransportError(502, 'Brand Claims metadata project ownership is missing or inconsistent');
        }
        return { projectId, date: row.date };
      });
      if (missing) {
        throw new ClaimsMetadataPendingError(
          'Brand Claims metadata project is not yet available',
          retrySeconds(fetchedAt + FRESH_MS, now()),
        );
      }
      return {
        projects,
        fetchedAt: new Date(fetchedAt).toISOString(),
        freshUntil: new Date(fetchedAt + FRESH_MS).toISOString(),
      };
    },
  };
}
