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

// @ts-check

import { createHash } from 'crypto';
import { CLASSIFY_PROMPTS_JOB_TYPE } from './job-types.js';
import {
  BACKGROUND_PER_CALL_MS,
  PROMPT_INTENT_MIN_CONFIDENCE,
  SERENITY_INTENT_SYSTEM_PROMPT,
} from './intent-taxonomy.js';

/** `serenity-classify-prompts` mode that reclassifies one whole project. */
export const RECLASSIFY_PROJECT_MODE = 'reclassifyProject';

/** Error code for a hop that can no longer prove it owns its job lease. */
export const JOB_LEASE_LOST = 'JOB_LEASE_LOST';

// Mirrors the fixed request settings in `createIntentClassifier`; changing either side must
// change the identity key so earlier decisions stop being reusable.
const GENERATION_SETTINGS = Object.freeze({
  temperature: 0,
  maxTokens: 150,
  responseFormat: 'json_object',
  maxInputChars: 2000,
  invokeTimeoutMs: BACKGROUND_PER_CALL_MS,
  minConfidence: PROMPT_INTENT_MIN_CONFIDENCE,
});

/**
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isTagId(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * Computes the tag set that leaves exactly one intent value on a prompt while keeping every
 * non-intent tag. Never strips intent without a replacement.
 *
 * @param {unknown} currentTagIds - the prompt's current tag ids.
 * @param {unknown} intentTagIds - every id under the intent root.
 * @param {unknown} desiredTagId - the classified value's id; must be under the intent root.
 * @returns {{ tagIds: string[], writeRequired: boolean }}
 * @throws {TypeError} on id-less entries or a desired id outside the intent root.
 */
export function planIntentReplacement(currentTagIds, intentTagIds, desiredTagId) {
  if (!Array.isArray(currentTagIds) || !currentTagIds.every(isTagId)) {
    throw new TypeError('current tag ids must be non-empty strings');
  }
  if (!Array.isArray(intentTagIds) || intentTagIds.length === 0
    || !intentTagIds.every(isTagId)) {
    throw new TypeError('intent tag ids must be a non-empty list of ids');
  }
  if (!isTagId(desiredTagId) || !intentTagIds.includes(desiredTagId)) {
    throw new TypeError('the desired intent must be a value under the intent root');
  }
  const intentIds = new Set(intentTagIds);
  const tagIds = [
    ...new Set(currentTagIds.filter((id) => !intentIds.has(id))),
    desiredTagId,
  ];
  const current = new Set(currentTagIds);
  const writeRequired = current.size !== currentTagIds.length
    || current.size !== tagIds.length
    || tagIds.some((id) => !current.has(id));
  return { tagIds, writeRequired };
}

/**
 * Identity of the deployed Serenity classifier. `key` covers the system prompt, the Azure
 * OpenAI instance, the deployment, the API version and the generation settings; credentials
 * are never included.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ classifierHash: string, instanceName: string | null,
 *   deploymentName: string | null, apiVersion: string | null,
 *   settings: typeof GENERATION_SETTINGS, key: string }}
 */
export function classifierIdentity(env = {}) {
  const classifierHash = sha256(SERENITY_INTENT_SYSTEM_PROMPT);
  const instanceName = env.AZURE_OPEN_AI_API_INSTANCE_NAME || null;
  const deploymentName = env.PROMPT_INTENT_CLASSIFICATION_DEPLOYMENT_NAME
    || env.AZURE_OPEN_AI_API_DEPLOYMENT_NAME || null;
  const apiVersion = env.AZURE_OPEN_AI_API_VERSION || null;
  const key = sha256(JSON.stringify({
    classifierHash, instanceName, deploymentName, apiVersion, settings: GENERATION_SETTINGS,
  }));
  return {
    classifierHash, instanceName, deploymentName, apiVersion, settings: GENERATION_SETTINGS, key,
  };
}

/**
 * @param {string} text - the exact prompt text.
 * @returns {string}
 */
export function hashPromptText(text) {
  return sha256(String(text));
}

/**
 * Identity of a prompt inventory by id and text only, so listing order and tag edits do not
 * change it.
 *
 * @param {Array<{ id: string, name: string }>} prompts
 * @returns {string}
 */
export function inventoryIdentity(prompts) {
  const entries = prompts
    .map(({ id, name }) => [String(id), hashPromptText(name)])
    .sort(([a], [b]) => (a < b ? -1 : Number(a > b)));
  return sha256(JSON.stringify(entries));
}

/**
 * Deterministic UUID-shaped job id for one hop of a reclassification run. The first job is
 * hop 0; the continuation created by hop N is hop N + 1.
 *
 * @param {string} runId
 * @param {number} hop
 * @returns {string}
 */
export function reclassificationJobId(runId, hop) {
  const h = sha256(`${RECLASSIFY_PROJECT_MODE}:${runId}:${hop}`).slice(0, 32).split('');
  h[12] = '4';
  h[16] = (8 + (parseInt(h[16], 16) % 4)).toString(16);
  const s = h.join('');
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/**
 * @param {string | undefined} jobType
 * @param {any} metadata
 * @returns {boolean}
 */
export function isProjectReclassificationJob(jobType, metadata) {
  return jobType === CLASSIFY_PROMPTS_JOB_TYPE && metadata?.mode === RECLASSIFY_PROJECT_MODE;
}

/**
 * True when a project hop already recorded its continuation; its redelivery must finish that
 * handoff without exchanging the forwarded promise token again.
 *
 * @param {string | undefined} jobType
 * @param {any} metadata
 * @returns {boolean}
 */
export function hasPendingProjectHandoff(jobType, metadata) {
  return isProjectReclassificationJob(jobType, metadata)
    && typeof metadata?.handoff?.childJobId === 'string';
}
