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

import {
  recordedAsOf, opportunityUpdatedAt, opportunityStatus, compareText,
} from './utils.js';

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Non-empty stored string, original value preserved; whitespace-only and non-strings are null. */
function string(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

function distinct(values) {
  return [...new Set(values)];
}

/** Exact fraction of processed URLs; null when the denominator is zero or unknown. */
function shareOf(count, processedUrls) {
  return processedUrls !== null && processedUrls > 0 ? count / processedUrls : null;
}

/** Blocked URL/agent pairs: both members must be real non-empty strings. */
function pairsOf(data) {
  return (Array.isArray(data.items) ? data.items : []).flatMap((item) => {
    if (!object(item)) {
      return [];
    }
    const url = string(item.url);
    const agent = string(item.agent);
    return url && agent ? [{ url, agent }] : [];
  });
}

/** One row per stored line recommendation carrying a real id and status. */
function blockedRow(suggestion, processedUrls) {
  if (!object(suggestion)) {
    return null;
  }
  const id = string(suggestion.id);
  const status = string(suggestion.status);
  if (!id || !status) {
    return null;
  }
  const data = object(suggestion.data) ? suggestion.data : {};
  const urls = pairsOf(data);
  const affectedUrls = new Set(urls.map((pair) => pair.url)).size;
  return {
    id,
    suggestionId: id,
    line: Number.isSafeInteger(data.lineNumber) && data.lineNumber >= 1 ? data.lineNumber : null,
    status,
    agents: distinct((Array.isArray(data.affectedUserAgents) ? data.affectedUserAgents : [])
      .map(string).filter(Boolean)),
    urls,
    affectedUrls,
    share: shareOf(affectedUrls, processedUrls),
    rationale: string(data.rationale),
  };
}

/** Pure projection of the robots document and its stored line recommendations. */
export function buildRobotsBlockingView({ opportunity, suggestions = [] }) {
  const data = object(opportunity.data) ? opportunity.data : {};
  const processedUrls = Number.isInteger(data.numProcessedUrls) ? data.numProcessedUrls : null;
  const visible = Array.isArray(suggestions) ? suggestions : [];
  // Ordered by the robots.txt line they belong to, unknown lines last, then by id. The suggestion
  // feed arrives in storage order, which is not stable across reads, so an unordered projection
  // would reshuffle the response for identical data.
  const rows = visible
    .map((suggestion) => blockedRow(suggestion, processedUrls))
    .filter((row) => row !== null)
    .sort((a, b) => {
      if (a.line !== b.line) {
        if (a.line === null) {
          return 1;
        }
        if (b.line === null) {
          return -1;
        }
        return a.line - b.line;
      }
      return compareText(a.id, b.id);
    });

  const byStatus = {};
  rows.forEach((row) => {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  });
  const agents = distinct(rows.flatMap((row) => row.agents));
  // A ranking, so it is ordered by reach rather than by whichever row mentioned the agent first;
  // the name breaks ties so equal-reach agents do not swap places between reads.
  const impactByAgent = agents.map((agent) => {
    const urls = new Set(rows.flatMap((row) => row.urls
      .filter((pair) => pair.agent === agent).map((pair) => pair.url))).size;
    return { agent, urls, share: shareOf(urls, processedUrls) };
  }).sort((a, b) => (b.urls - a.urls) || compareText(a.agent, b.agent));

  return {
    type: 'llm-blocked',
    opportunityId: opportunity.id,
    asOf: recordedAsOf(opportunity, visible.filter(object)),
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary: {
      blockedRecommendations: rows.length,
      byStatus,
      // The page headline "N new suggestions": NEW plus PENDING_VALIDATION, as the app counts it
      // with FT_LLMO-1102 on, which it is for every organization.
      newSuggestions: (byStatus.NEW ?? 0) + (byStatus.PENDING_VALIDATION ?? 0),
      affectedUrls: new Set(rows.flatMap((row) => row.urls.map((pair) => pair.url))).size,
      blockedAgents: agents.length,
      impactByAgent,
    },
    report: {
      title: typeof opportunity.title === 'string' ? opportunity.title : null,
      robotsTxt: typeof data.fullRobots === 'string' ? data.fullRobots : null,
      processedUrls,
    },
    rows,
  };
}
