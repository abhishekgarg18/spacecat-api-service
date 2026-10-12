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
  isoDate, recordedAsOf, opportunityUpdatedAt, opportunityStatus, safeHttpUrl, compareText,
  DEFAULT_SUGGESTION_STATUSES,
} from './utils.js';

export const GENERIC_NARRATIVE_TYPES = Object.freeze([
  'generic-opportunity', 'backlinks-analysis', 'hreflang', 'canonical',
]);

const STATUSES = DEFAULT_SUGGESTION_STATUSES;
const text = (value) => (typeof value === 'string' ? value : null);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function firstText(data, keys) {
  return keys.map((key) => text(data[key])).find((value) => value !== null) ?? null;
}

function finite(value) {
  if (!['number', 'string'].includes(typeof value) || (typeof value === 'string' && !value.trim())) {
    return null;
  }
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function articleUrl(values) {
  return values.find((value) => safeHttpUrl(value) !== null) ?? null;
}

function recommendation(value) {
  if (!object(value)) {
    return null;
  }
  const result = {};
  ['insight', 'recommendation', 'rationale', 'type'].forEach((key) => {
    if (typeof value[key] === 'string') {
      result[key] = value[key];
    }
  });
  return Object.keys(result).length ? result : null;
}

function guidance(value) {
  if (!object(value)) {
    return null;
  }
  if ('recommendations' in value) {
    if (!Array.isArray(value.recommendations)) {
      return null;
    }
    const recommendations = value.recommendations.map(recommendation);
    return recommendations.every((item) => item !== null) ? { recommendations } : null;
  }
  return recommendation(value);
}

function variantOf(opportunity, tags, variantTitle) {
  const normalized = tags.map((tag) => tag.trim().toLowerCase());
  const title = text(variantTitle) ?? '';
  if (normalized.includes('social') || title.startsWith('Social -')) {
    return 'social-community';
  }
  if (opportunity.type === 'backlinks-analysis' || normalized.includes('earned')
    || title.startsWith('Partner -')) {
    return 'earned-content';
  }
  return 'content-optimization';
}

function reportOf(opportunity, data, tags, variant) {
  const report = {
    title: text(opportunity.title),
    description: text(opportunity.description),
    tags,
    guidance: guidance(opportunity.guidance),
  };
  if (variant === 'content-optimization') {
    return report;
  }
  const social = variant === 'social-community';
  const createdAt = isoDate(firstText(data, [social ? 'date' : 'articleDate'])
    ?? opportunity.createdAt);
  return {
    ...report,
    title: report.title ?? firstText(data, social ? ['post_title', 'postTitle'] : ['articleTitle']),
    source: firstText(data, [social ? 'source' : 'articleOutlet']),
    observations: firstText(data, [social ? 'observations' : 'keyObservations']),
    ...(social ? {
      aiRationale: firstText(data, ['ai_rationale', 'aiRationale']),
      recommendationsContentAuthor:
        firstText(data, ['recommendations_content_author', 'recommendationsContentAuthor']),
      recommendationsPRManager:
        firstText(data, ['recommendations_pr_manager', 'recommendationsPRManager']),
      recommendationsProductManager:
        firstText(data, ['recommendations_product_manager', 'recommendationsProductManager']),
    } : {
      topic: firstText(data, ['topic']),
      rationale: firstText(data, ['rationale']),
      recommendations: firstText(data, ['guidance']),
    }),
    articleUrl: articleUrl([
      ...(social ? [] : [data.articleLink]), data.articleUrl, data.url, data.link,
    ]),
    issueType: firstText(data, social ? ['issue_type', 'issueType'] : ['issueType']),
    createdAt,
    updatedAt: isoDate(opportunity.updatedAt) ?? createdAt,
  };
}

/** Pure projection of an already-localized opportunity and its authorized suggestions. */
export function buildGenericNarrativeView({
  opportunity, suggestions = [], variantTitle = opportunity.title,
}) {
  const data = object(opportunity.data) ? opportunity.data : {};
  const tags = Array.isArray(opportunity.tags)
    ? opportunity.tags.filter((tag) => typeof tag === 'string') : [];
  const variant = variantOf(opportunity, tags, variantTitle);
  const accepted = suggestions.filter((suggestion) => object(suggestion)
    && typeof suggestion.id === 'string' && suggestion.id.trim()
    && STATUSES.includes(suggestion.status)
    && (suggestion.opportunityId === undefined || suggestion.opportunityId === opportunity.id)
    && (suggestion.siteId === undefined || suggestion.siteId === opportunity.siteId));
  // Status tiers first, then id: within a tier the feed is storage order, so without the id
  // tie-break the same stored rows come back in a different order from one read to the next.
  const visible = STATUSES.flatMap((status) => accepted
    .filter((item) => item.status === status)
    .sort((a, b) => compareText(a.id, b.id)));
  const asOf = recordedAsOf(opportunity, visible);
  return {
    type: opportunity.type,
    variant,
    opportunityId: opportunity.id,
    asOf,
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary: variant === 'content-optimization' ? {
      projectedTrafficLost: finite(data.projectedTrafficLost),
      projectedTrafficValue: finite(data.projectedTrafficValue),
    } : {},
    report: reportOf(opportunity, data, tags, variant),
    rows: visible.map((suggestion) => ({
      id: suggestion.id,
      suggestionId: suggestion.id,
      status: suggestion.status,
      suggestionValue: text(suggestion.data?.suggestionValue),
    })),
  };
}
