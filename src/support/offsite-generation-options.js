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

export const OFFSITE_BRIEF_AUDITS = Object.freeze([
  'offsite-brand-presence', 'cited-analysis', 'reddit-analysis', 'youtube-analysis',
  'offsite-linkedin-analysis',
]);

// Admission labels mirror Mystique's offsite_intelligence_briefs/resources/playbooks.yaml.
export const OFFSITE_PLAYBOOKS = Object.freeze([
  'produce-text', 'produce-image', 'produce-video', 'produce-audio', 'produce-research',
  'produce-ad', 'produce-event', 'engage-publisher', 'engage-creator', 'engage-expert',
  'engage-community', 'update-knowledge', 'update-pdp',
]);

// Defaults for Slack runs that do not request otherwise. Scheduled runs get their defaults
// from the audit worker (spacecat-audit-worker PR 161 applies the same values).
export const DEFAULT_OUTPUT = 'v2';
export const DEFAULT_MAX_RECOMMENDATIONS = 5;
export const DEFAULT_MAX_BRIEFS_PER_RECOMMENDATION = 8;

export class OffsiteGenerationOptionsError extends Error {}

function integerOption(value, name, maximum) {
  const number = typeof value === 'string' && /^\d+$/.test(value.trim())
    ? Number(value.trim()) : value;
  if (!Number.isInteger(number) || number < 1 || number > maximum) {
    throw new OffsiteGenerationOptionsError(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return number;
}

export function normalizeOffsiteGenerationData(auditType, rawData) {
  const formatError = `Offsite audit data must be a JSON object. Use audit:${auditType} for keyword options, or provide positional JSON.`;
  let data = rawData;
  if (data === undefined) {
    data = {};
  } else if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      throw new OffsiteGenerationOptionsError(formatError);
    }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new OffsiteGenerationOptionsError(formatError);
  }
  if (auditType === 'wikipedia-analysis') {
    if (data.output === 'v2') {
      throw new OffsiteGenerationOptionsError('Brief output v2 is supported only for cited-analysis, reddit-analysis, youtube-analysis, offsite-linkedin-analysis and offsite-brand-presence.');
    }
    return { ...data };
  }
  const {
    output = DEFAULT_OUTPUT, maxRecommendations, maxBriefsPerRecommendation, playbooks,
    max_recommendations: snakeRecommendations,
    max_briefs_per_recommendation: snakeBriefs,
    ...otherData
  } = data;
  if (output !== 'v1' && output !== 'v2') {
    throw new OffsiteGenerationOptionsError('output must be v1 (strategic recommendations) or v2 (actionable briefs).');
  }
  if (output === 'v1') {
    return { ...otherData, output };
  }
  if (snakeRecommendations !== undefined || snakeBriefs !== undefined) {
    throw new OffsiteGenerationOptionsError('Use maxRecommendations and maxBriefsPerRecommendation for offsite generation controls.');
  }
  const normalized = {
    ...otherData,
    output,
    maxRecommendations: integerOption(maxRecommendations === undefined ? DEFAULT_MAX_RECOMMENDATIONS : maxRecommendations, 'maxRecommendations', 10),
    maxBriefsPerRecommendation: integerOption(maxBriefsPerRecommendation === undefined ? DEFAULT_MAX_BRIEFS_PER_RECOMMENDATION : maxBriefsPerRecommendation, 'maxBriefsPerRecommendation', 8),
  };
  if (playbooks !== undefined) {
    const labels = typeof playbooks === 'string' ? playbooks.split(',') : playbooks;
    if (!Array.isArray(labels) || labels.length < 1 || labels.length > OFFSITE_PLAYBOOKS.length
      || labels.some((label) => typeof label !== 'string' || !OFFSITE_PLAYBOOKS.includes(label.trim()))) {
      throw new OffsiteGenerationOptionsError('playbooks must be a nonempty list of supported labels (comma-separated on Slack). See run audit help.');
    }
    normalized.playbooks = labels.map((label) => label.trim());
    if (new Set(normalized.playbooks).size !== normalized.playbooks.length) {
      throw new OffsiteGenerationOptionsError('playbooks must not contain duplicate labels.');
    }
  }
  return normalized;
}

export function offsiteGenerationQueuedMessage(auditType, baseURL, data) {
  const prefix = `:white_check_mark: Queued ${auditType} audit for ${baseURL}; output:${data.output}`;
  if (data.output === 'v1') {
    return `${prefix} (strategic recommendations).`;
  }
  return `${prefix} (actionable briefs requested); maxRecommendations:${data.maxRecommendations}; maxBriefsPerRecommendation:${data.maxBriefsPerRecommendation}; playbooks:${data.playbooks?.join(',') ?? 'all eligible'}.`;
}
