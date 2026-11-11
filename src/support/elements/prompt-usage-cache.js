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

/* eslint-disable no-await-in-loop, no-continue -- distributed lease contention is sequential */
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  DynamoDBClient, GetItemCommand, UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { ErrorWithStatusCode } from '../utils.js';
import { createElementsTransport } from './elements-transport.js';
import { ElementsTransportError } from './errors.js';

export const PROMPT_USAGE_ELEMENT_ID = '919badf7-4e58-4f65-af8f-1c829c0a29d6';
const FRESH_MS = 24 * 60 * 60 * 1000;
const LEASE_MS = 60 * 1000;
const WAIT_MS = 4000;
const MAX_BYTES = 5 * 1024 * 1024;
const COUNTS = [
  'projects', 'source_prompts', 'origin_ai', 'origin_human', 'origin_other',
  'src_ai_onboarding', 'src_base_url', 'src_citation_attempt', 'src_config',
  'src_drs', 'src_flow', 'src_gsc', 'src_other', 'src_semrush', 'src_synthetic_personas',
];

export class PromptUsagePendingError extends Error {
  constructor(retryAfter = 5) {
    super('Prompt usage snapshot is temporarily unavailable');
    this.retryAfter = String(retryAfter);
  }
}

export function validatePromptUsage(raw) {
  if (!Array.isArray(raw?.blocks?.data)) {
    throw new ElementsTransportError(502, 'Malformed prompt usage data');
  }
  const seen = new Set();
  return raw.blocks.data.map((row) => {
    const day = row?.latest_execution_day;
    if (!row || typeof row.customer_ws_id !== 'string' || !row.customer_ws_id
      || typeof row.workspace_id !== 'string' || !row.workspace_id
      || typeof row.workspace !== 'string'
      || seen.has(row.workspace_id)
      || !COUNTS.every((key) => Number.isSafeInteger(row[key]) && row[key] >= 0)
      || (day !== null && (typeof day !== 'string'
        || !/^\d{4}-\d{2}-\d{2}T00:00:00Z$/.test(day)
        || !Number.isFinite(Date.parse(day))
        || new Date(day).toISOString().slice(0, 10) !== day.slice(0, 10)))) {
      throw new ElementsTransportError(502, 'Malformed prompt usage row');
    }
    seen.add(row.workspace_id);
    return {
      customer_ws_id: row.customer_ws_id,
      workspace_id: row.workspace_id,
      workspace: row.workspace,
      latest_execution_day: day,
      ...Object.fromEntries(COUNTS.map((key) => [key, row[key]])),
    };
  });
}

function conditionalFailure(error) {
  return error.name === 'ConditionalCheckFailedException';
}

/**
 * One strongly consistent coordination record per credential/execution workspace.
 * Only the current owner publishes snapshots. TTL deletion is deliberately not used for locks.
 */
export function createPromptUsageCache({
  env, log, dynamo = new DynamoDBClient({}), s3 = new S3Client({}),
  now = Date.now, sleep = delay, uuid = randomUUID,
  fetchUsage,
}) {
  const table = env.SEMRUSH_PROMPT_USAGE_CACHE_TABLE;
  const bucket = env.S3_BUCKET_NAME;
  const executionWorkspaceId = env.SEMRUSH_PROMPT_USAGE_WORKSPACE_ID;
  const clientId = env.SEMRUSH_ENTERPRISE_CLIENT_ID;
  if (!table || !bucket || !executionWorkspaceId
    || ![clientId, env.SEMRUSH_ENTERPRISE_CLIENT_SECRET]
      .every((value) => typeof value === 'string' && value.trim().length > 0)) {
    throw new ErrorWithStatusCode(
      'Prompt usage cache table, S3_BUCKET_NAME, execution workspace and Enterprise OAuth credentials must be configured',
      503,
    );
  }
  const scope = createHash('sha256')
    .update([
      'https://api.semrush.com', clientId, executionWorkspaceId,
    ].join('|'))
    .digest('hex');
  const prefix = `semrush/prompt-usage/v2/${scope}`;
  const upstream = fetchUsage ?? (async () => createElementsTransport({
    env, log, isS2SConsumer: true, product: 'seo', maxRetries: 0,
  }).fetchElement(executionWorkspaceId, PROMPT_USAGE_ELEMENT_ID, {
    filters: { typed_simple: {} },
  }, {
    timeoutMs: 20000, maxRetries: 0, maxResponseBytes: MAX_BYTES, redactWorkspaceInErrors: true,
  }));
  const read = async (pk) => {
    const result = await dynamo.send(new GetItemCommand({
      TableName: table, Key: { pk: { S: pk } }, ConsistentRead: true,
    }));
    return result.Item ?? {};
  };
  const update = (pk, options) => dynamo.send(new UpdateItemCommand({
    TableName: table, Key: { pk: { S: pk } }, ...options,
  }));
  const number = (item, key) => Number(item[key]?.N ?? 0);

  return {
    async get(parentWorkspaceId, { minimumFetchedAt = 0 } = {}) {
      const pk = `${prefix}/snapshot`;
      const deadline = now() + WAIT_MS;
      while (true) {
        const item = await read(pk);
        const time = now();
        if (item.snapshot?.S && number(item, 'freshUntil') > time
          && number(item, 'fetchedAt') >= minimumFetchedAt) {
          const response = await s3.send(new GetObjectCommand({
            Bucket: bucket, Key: item.snapshot.S,
          }));
          if (response.ContentLength > MAX_BYTES) {
            throw new Error('Prompt usage snapshot exceeds size limit');
          }
          const text = await response.Body.transformToString();
          if (Buffer.byteLength(text) > MAX_BYTES) {
            throw new Error('Prompt usage snapshot exceeds size limit');
          }
          const data = validatePromptUsage(JSON.parse(text))
            .filter((row) => row.customer_ws_id === parentWorkspaceId);
          return {
            data,
            fetchedAt: new Date(number(item, 'fetchedAt')).toISOString(),
            freshUntil: new Date(number(item, 'freshUntil')).toISOString(),
          };
        }
        if (number(item, 'retryAt') > time) {
          throw new PromptUsagePendingError(Math.ceil((number(item, 'retryAt') - time) / 1000));
        }
        if (number(item, 'leaseUntil') > time) {
          if (time >= deadline) {
            throw new PromptUsagePendingError();
          }
          await sleep(150 + Math.floor(Math.random() * 150));
          continue;
        }
        const owner = uuid();
        try {
          await update(pk, {
            UpdateExpression: 'SET #owner = :owner, leaseUntil = :lease',
            ConditionExpression: '(attribute_not_exists(leaseUntil) OR leaseUntil <= :now)'
              + ' AND (attribute_not_exists(retryAt) OR retryAt <= :now)'
              + ' AND (attribute_not_exists(freshUntil) OR freshUntil <= :now OR fetchedAt < :minimum)',
            ExpressionAttributeNames: { '#owner': 'owner' },
            ExpressionAttributeValues: {
              ':owner': { S: owner },
              ':lease': { N: String(time + LEASE_MS) },
              ':now': { N: String(time) },
              ':minimum': { N: String(minimumFetchedAt) },
            },
          });
        } catch (error) {
          if (!conditionalFailure(error)) {
            throw error;
          }
          if (now() >= deadline) {
            throw new PromptUsagePendingError();
          }
          continue;
        }
        try {
          if (now() + 25000 >= time + LEASE_MS) {
            throw new PromptUsagePendingError();
          }
          const fetchedAt = now();
          log.info('Prompt usage cache refresh started');
          const data = validatePromptUsage(await upstream());
          const key = `${pk}/${owner}.json`;
          await s3.send(new PutObjectCommand({
            Bucket: bucket,
            Key: key,
            Body: JSON.stringify({ blocks: { data } }),
            ContentType: 'application/json',
          }));
          await update(pk, {
            UpdateExpression: 'SET #snapshot = :snapshot, fetchedAt = :fetched, freshUntil = :fresh'
              + ' REMOVE #owner, leaseUntil, retryAt',
            ConditionExpression: '#owner = :owner AND leaseUntil > :now',
            ExpressionAttributeNames: { '#owner': 'owner', '#snapshot': 'snapshot' },
            ExpressionAttributeValues: {
              ':owner': { S: owner },
              ':now': { N: String(now()) },
              ':snapshot': { S: key },
              ':fetched': { N: String(fetchedAt) },
              ':fresh': { N: String(fetchedAt + FRESH_MS) },
            },
          });
          return {
            data: data.filter((row) => row.customer_ws_id === parentWorkspaceId),
            fetchedAt: new Date(fetchedAt).toISOString(),
            freshUntil: new Date(fetchedAt + FRESH_MS).toISOString(),
          };
        } catch (error) {
          const retry = error.retryAfter;
          const parsed = Number(retry);
          const retryMs = retry && Number.isFinite(parsed)
            ? Math.max(1000, parsed * 1000)
            : Math.max(5000, Date.parse(retry) - now() || 0);
          try {
            await update(pk, {
              UpdateExpression: 'SET retryAt = :retry REMOVE #owner, leaseUntil',
              ConditionExpression: '#owner = :owner',
              ExpressionAttributeNames: { '#owner': 'owner' },
              ExpressionAttributeValues: {
                ':owner': { S: owner }, ':retry': { N: String(now() + retryMs) },
              },
            });
          } catch (releaseError) {
            if (!conditionalFailure(releaseError)) {
              log.error('Prompt usage cache lease release failed', releaseError);
            }
          }
          if (conditionalFailure(error)) {
            throw new PromptUsagePendingError();
          }
          log.error('Prompt usage cache refresh failed', { name: error.name });
          if (error instanceof ElementsTransportError && [401, 403, 404].includes(error.status)) {
            throw new ErrorWithStatusCode(
              'Prompt usage upstream credential or element is unavailable',
              error.status === 404 ? 502 : 503,
            );
          }
          throw error;
        }
      }
    },
  };
}
