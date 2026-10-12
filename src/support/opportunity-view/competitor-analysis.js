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
  recordedAsOf, opportunityUpdatedAt, opportunityStatus, safeHttpUrl, compareText,
} from './utils.js';

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

const record = (value) => (object(value) ? value : {});
const records = (value) => (Array.isArray(value) ? value.filter(object) : []);
const finite = (value) => (Number.isFinite(value) ? value : null);

function text(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed && trimmed.toLowerCase() !== 'n/a' ? trimmed : null;
}

function strings(value) {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : [];
}

function evidence(value) {
  return records(value).map((item) => ({
    text: text(item.text), sourceUrl: safeHttpUrl(text(item.source_url)),
  })).filter((item) => item.text || item.sourceUrl);
}

function gapRow(suggestion) {
  if (typeof suggestion.id !== 'string' || !suggestion.id.trim()) {
    return null;
  }
  const data = record(suggestion.data);
  const competitor = record(data.competitor);
  const detail = record(data.competitorDetail);
  const row = {
    id: suggestion.id,
    suggestionId: suggestion.id,
    productLine: text(data.category),
    competitorName: text(competitor.name),
    relevance: finite(competitor.relevance),
    offering: text(competitor.offering) ?? text(data.offering),
    website: safeHttpUrl(detail.competitor_website ?? detail.competitorWebsite ?? detail.website),
  };
  return row.productLine || row.competitorName || row.offering || row.website ? row : null;
}

function byRelevance(a, b) {
  if (a.relevance === null && b.relevance !== null) {
    return 1;
  }
  if (b.relevance === null && a.relevance !== null) {
    return -1;
  }
  if (a.relevance !== b.relevance) {
    return a.relevance > b.relevance ? -1 : 1;
  }
  // Two gaps can share a product line, and `localeCompare` then returns 0, which left the pair in
  // feed order: storage order, unstable across reads. The persisted id finishes the comparator.
  return (a.productLine ?? a.id).localeCompare(b.productLine ?? b.id) || compareText(a.id, b.id);
}

function scorecards(data) {
  return records(data.competitiveScorecard).map((item) => ({
    category: text(item.category),
    competitivePosition: text(item.competitive_position),
    topics: records(item.topic_scores).map((topic) => ({
      topicName: text(topic.topic_name),
      ourScore: finite(topic.our_score),
      competitorScores: Object.entries(record(topic.competitor_scores))
        .map(([name, score]) => ({ name: text(name), score: finite(score) }))
        .filter((competitor) => competitor.name),
      isEstimated: Boolean(topic.is_estimated),
      justification: text(topic.justification),
      evidence: evidence(topic.evidence),
    })),
  })).filter((item) => item.category || item.topics.length);
}

function geoSuggestions(data) {
  return records(data.geoSuggestions).map((item) => ({
    priority: text(item.priority),
    productLine: text(item.product_line),
    topic: text(item.topic),
    title: text(item.title),
    description: text(item.description),
    gapType: text(item.gap_type),
    competitorReference: text(item.competitor_reference),
    suggestedKeywords: strings(item.suggested_keywords),
    evidence: evidence(item.evidence),
    isEstimated: Boolean(item.is_estimated),
  })).filter((item) => item.title || item.description);
}

function productLineOverview(data) {
  const positions = new Map();
  records(data.competitiveScorecard).forEach((item) => {
    const category = text(item.category);
    if (category) {
      positions.set(category.toLowerCase(), text(item.competitive_position));
    }
  });
  return records(data.productLineOverview).map((item) => ({
    category: text(item.category),
    offering: text(item.offering),
    description: text(item.description),
    competitivePosition: positions.get(text(item.category)?.toLowerCase()) ?? null,
    topics: records(item.topics).map((topic) => ({
      name: text(topic.name),
      description: text(topic.description),
      keywords: strings(topic.keywords),
    })).filter((topic) => topic.name),
  })).filter((item) => item.category);
}

function buyerPersonas(data) {
  return records(data.buyerPersonas).map((item) => ({
    name: text(item.name),
    description: text(item.description),
    primaryProductLines: strings(item.primary_product_lines),
    topicPriorities: strings(item.topic_priorities),
  })).filter((item) => item.name);
}

function namedLinks(value) {
  return Object.entries(record(value))
    .map(([name, url]) => ({ name: text(name), url: safeHttpUrl(text(url)) }))
    .filter((item) => item.name && item.url);
}

function platformPresence(data) {
  const presence = record(data.platformPresence);
  const view = {
    wikipedia: safeHttpUrl(text(presence.wikipedia)),
    youtube: strings(presence.youtube).map(safeHttpUrl).filter(Boolean),
    social: namedLinks(presence.social),
    reviews: namedLinks(presence.reviews),
  };
  return view.wikipedia || view.youtube.length || view.social.length || view.reviews.length
    ? view : null;
}

function marketContext(data) {
  const view = {
    industry: text(data.industry),
    marketSegment: strings(data.marketSegment),
    secondaryIndustries: strings(data.secondaryIndustries),
    gics: records(data.gicsClassifications).map((item) => ({
      sector: text(item.sector),
      industryGroup: text(item.industry_group),
      industry: text(item.industry),
      subIndustry: text(item.sub_industry),
    })).filter((item) => item.sector || item.industry),
    companyContext: text(data.companyContext),
    parentCompany: text(data.parentCompany),
    associatedBrands: strings(data.associatedBrands),
    discoveredAliases: strings(data.discoveredAliases),
    discoveredProducts: strings(data.discoveredProducts),
  };
  return Object.values(view).some((value) => value?.length > 0) ? view : null;
}

/** Pure projection of an authorized opportunity and its complete authorized feed. */
export function buildCompetitorAnalysisView({ opportunity, suggestions = [] }) {
  const data = record(opportunity.data);
  const visible = records(suggestions);
  const rows = visible.map(gapRow).filter(Boolean).sort(byRelevance);
  return {
    type: 'offsite-competitor-analysis',
    opportunityId: opportunity.id,
    asOf: recordedAsOf(opportunity, visible),
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary: {
      totalGaps: finite(data.totalGaps),
      distinctCompetitors: finite(data.distinctCompetitors),
      productLinesCovered: finite(data.productLinesCovered),
      visibleGaps: rows.length,
    },
    report: {
      title: text(opportunity.title),
      executiveSummary: text(data.executiveSummary),
      scorecards: scorecards(data),
      geoSuggestions: geoSuggestions(data),
      productLineOverview: productLineOverview(data),
      buyerPersonas: buyerPersonas(data),
      platformPresence: platformPresence(data),
      marketContext: marketContext(data),
    },
    rows,
  };
}
