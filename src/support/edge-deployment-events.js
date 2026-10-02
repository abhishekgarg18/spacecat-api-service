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

const EDGE_EXAMPLE_LIMIT = 3;
const MAX_EXAMPLE_TEXT_LENGTH = 500;

export const EDGE_DEPLOYED_STATUS = 'EDGE_DEPLOYED';

function boundedText(value) {
  if (value === null || value === undefined) {
    return undefined;
  }

  let text;
  if (typeof value === 'string') {
    text = value.trim();
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value);
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      return undefined;
    }
  }

  if (!text) {
    return undefined;
  }
  return text.length > MAX_EXAMPLE_TEXT_LENGTH
    ? `${text.slice(0, MAX_EXAMPLE_TEXT_LENGTH)}...`
    : text;
}

function firstText(...values) {
  for (const value of values) {
    const text = boundedText(value);
    if (text) {
      return text;
    }
  }
  return undefined;
}

function firstUrl(...values) {
  return values.find((value) => typeof value === 'string' && value.trim())?.trim();
}

function wordCountText(value) {
  return Number.isFinite(value) ? `${value} words` : undefined;
}

function normalizeChangeEvidence(opportunityType, data) {
  switch (opportunityType) {
    case 'faq':
      return {
        summary: firstText(data.item?.question),
        after: firstText(data.item?.answer),
      };
    case 'prerender':
      return {
        summary: 'Prerendered content deployed to the edge',
        before: wordCountText(data.wordCountBefore),
        after: wordCountText(data.wordCountAfter),
      };
    case 'readability':
      return {
        before: firstText(data.textPreview, data.displayText),
        after: firstText(data.transformRules?.value, data.improvedText, data.aiSuggestion),
      };
    case 'summarization':
      return {
        before: firstText(data.originalSummarizationText),
        after: firstText(data.summarizationText, data.aiGeneratedSummarizationText),
      };
    case 'toc':
    case 'headings':
      return {
        summary: firstText(data.recommendedAction, data.explanation),
      };
    case 'semantic-value-visibility':
      return {
        before: firstText(data.contentBefore),
        after: firstText(data.semanticHtml, data.expectedContentAfter, data.patchValue),
        summary: firstText(data.rationale, data.detectedText),
      };
    case 'commerce-product-page-enrichment':
    case 'generic-autofix-edge':
      return {
        before: firstText(data.contentBefore),
        after: firstText(data.expectedContentAfter, data.patchValue),
        summary: firstText(data.rationale, data.detectedText),
      };
    default:
      return {
        before: firstText(
          data.contentBefore,
          data.textPreview,
          data.displayText,
          data.originalSummarizationText,
        ),
        after: firstText(
          data.expectedContentAfter,
          data.improvedText,
          data.summarizationText,
          data.patchValue,
          data.item?.answer,
        ),
        summary: firstText(
          data.item?.question,
          data.recommendedAction,
          data.explanation,
          data.rationale,
        ),
      };
  }
}

/**
 * Resolves the edge deployment moment used to place a suggestion on the timeline.
 *
 * Intentionally stricter than the truthy `edgeDeployed` check in `getEdgeDeployedUrls`:
 * a timeline event needs a parseable timestamp, so a boolean `edgeDeployed` (or `false`
 * alongside a legacy `tokowakaDeployed`) is skipped. Unlike that URL list, prerender
 * deployments are kept here because they are real edge deploys on the timeline.
 */
export function resolveEdgeDeploymentTimestamp(data = {}) {
  const raw = data.edgeDeployed ?? data.tokowakaDeployed;
  if (raw === null || raw === undefined || typeof raw === 'boolean') {
    return null;
  }

  let parsed;
  if (typeof raw === 'number') {
    parsed = raw;
  } else if (/^\d+(?:\.\d+)?$/.test(String(raw))) {
    parsed = Number(raw);
  } else {
    parsed = Date.parse(String(raw));
  }

  if (!Number.isFinite(parsed)) {
    return null;
  }

  const date = new Date(parsed);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizeEdgeDeploymentExample(suggestion, opportunityType) {
  const data = suggestion.getData() ?? {};
  const evidence = normalizeChangeEvidence(opportunityType, data);
  return {
    suggestionId: suggestion.getId(),
    url: firstUrl(data.url, data.pageUrl),
    changeType: suggestion.getType(),
    ...(evidence.before ? { before: evidence.before } : {}),
    ...(evidence.after ? { after: evidence.after } : {}),
    ...(evidence.summary ? { summary: evidence.summary } : {}),
  };
}

function selectExamples(suggestions, opportunityType) {
  const candidates = suggestions
    .map((suggestion) => normalizeEdgeDeploymentExample(suggestion, opportunityType))
    .sort((left, right) => (
      Number(!left.url) - Number(!right.url)
      || (left.url ?? '').localeCompare(right.url ?? '')
      || left.suggestionId.localeCompare(right.suggestionId)
    ));

  const seenUrls = new Set();
  const examples = [];
  for (const candidate of candidates) {
    const identity = candidate.url ?? candidate.suggestionId;
    if (!seenUrls.has(identity)) {
      seenUrls.add(identity);
      examples.push(candidate);
    }
    if (examples.length === EDGE_EXAMPLE_LIMIT) {
      break;
    }
  }
  return examples;
}

function toTargetChange(example) {
  return {
    ...(example.url ? { targetPath: example.url } : {}),
    property: example.changeType,
    ...(example.before ? { previousValue: example.before } : {}),
    ...(example.after ? { intendedValue: example.after } : {}),
  };
}

export function buildEdgeDeploymentEvents(suggestions, opportunityById) {
  const groups = new Map();

  for (const suggestion of suggestions) {
    const opportunityId = suggestion.getOpportunityId();
    const opportunity = opportunityById.get(opportunityId);
    if (opportunity) {
      const eventAt = resolveEdgeDeploymentTimestamp(suggestion.getData());
      if (eventAt) {
        const key = `${opportunityId}:${eventAt}`;
        const existing = groups.get(key);
        if (existing) {
          existing.suggestions.push(suggestion);
        } else {
          groups.set(key, {
            opportunity,
            opportunityId,
            eventAt,
            suggestions: [suggestion],
          });
        }
      }
    }
  }

  return [...groups.values()].map((group) => {
    const examples = selectExamples(group.suggestions, group.opportunity.type);
    const affectedUrls = new Set(
      group.suggestions
        .map((suggestion) => {
          const data = suggestion.getData() ?? {};
          return firstUrl(data.url, data.pageUrl);
        })
        .filter(Boolean),
    );
    const changeTypes = [...new Set(group.suggestions.map((suggestion) => suggestion.getType()))];
    const type = changeTypes.length === 1 ? changeTypes[0] : 'MULTIPLE';
    const timestamp = new Date(group.eventAt).getTime();

    return {
      eventId: `edge:${group.opportunityId}:${timestamp}`,
      source: 'edge',
      opportunityId: group.opportunityId,
      opportunityTitle: group.opportunity.title ?? null,
      opportunityType: group.opportunity.type,
      type,
      status: EDGE_DEPLOYED_STATUS,
      fixId: null,
      eventAt: group.eventAt,
      deployedAt: group.eventAt,
      publishedAt: null,
      affectedCount: group.suggestions.length,
      affectedUrlCount: affectedUrls.size,
      examples,
      // `target` mirrors the v2 changeDetails shape fix events carry, so consumers render
      // both sources the same way; counts and examples live only at the top level.
      changeDetails: {
        source: 'edge',
        target: {
          changeType: group.opportunity.type,
          changes: examples.map(toTargetChange),
        },
      },
    };
  });
}
