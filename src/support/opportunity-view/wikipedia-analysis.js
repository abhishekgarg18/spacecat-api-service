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
  suggestionBuckets, storedGuidance, stringItems, isRecord,
} from './utils.js';

const PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW', 'INFORMATIONAL'];
/** The article badges the comparison table shows per row (brand and competitors). */
const COMPARISON_FEATURES = ['hasInfobox', 'hasToc', 'hasLeadImage', 'hasFeaturedArticle',
  'hasGoodArticle'];
/** The article's flags: the table badges first, so the brand row can read them from it. */
const ARTICLE_FEATURES = [...COMPARISON_FEATURES, 'hasExternalLinks', 'hasSeeAlso', 'hasNavbox'];

const text = (value) => (typeof value === 'string' ? value : null);
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const integer = (value) => (Number.isInteger(value) ? value : null);

function cleanCitations(value) {
  return String(value).replace(/\[[^\]]*\]/g, '').replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, '')
    .replace(/[ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .trim();
}

function warningSource(warning) {
  if (typeof warning === 'string') {
    return { type: 'general', text: warning };
  }
  return isRecord(warning) ? warning : {};
}

function warningsOf(analysis) {
  return (Array.isArray(analysis.maintenanceWarnings) ? analysis.maintenanceWarnings : [])
    .map((warning) => {
      const source = warningSource(warning);
      return {
        type: text(source.type),
        text: String(source.text ?? '').replace(/\s*Find sources:[\s\S]*/gi, '')
          .replace(/\(Learn how and when to remove this message\)/gi, '')
          .replace(/\(\s*(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{4}\s*\)/gi, '')
          .replace(/\s{2,}/g, ' ')
          .replace(/\s+([.,;:!?])/g, '$1')
          .trim(),
      };
    });
}

/** Peer average over competitors; null unless every competitor carries a finite value. */
function peerAverage(others, key) {
  const values = others.map((other) => finite(other[key]));
  return others.length > 0 && values.every((value) => value !== null)
    ? values.reduce((sum, value) => sum + value, 0) / others.length : null;
}

/** Brand value and peer average per dimension; all null when the analysis is absent. */
function metricsOf(analysis) {
  if (analysis === null) {
    return Object.fromEntries(['citations', 'sections', 'words', 'images', 'categories']
      .map((key) => [key, { value: null, avg: null }]));
  }
  const others = (Array.isArray(analysis.others) ? analysis.others : []).filter(isRecord);
  return {
    citations: { value: finite(analysis.citationCount), avg: finite(analysis.avgCitations) },
    sections: { value: finite(analysis.sectionCount), avg: finite(analysis.avgSections) },
    words: { value: finite(analysis.contentLengthWords), avg: peerAverage(others, 'contentLengthWords') },
    images: { value: finite(analysis.imageCount), avg: finite(analysis.avgImages) },
    categories: { value: finite(analysis.categoryCount), avg: finite(analysis.avgCategories) },
  };
}

/** The stored boolean flags `keys` names; any other value is unknown (null). */
function flagsOf(source, keys) {
  return Object.fromEntries(keys
    .map((key) => [key, typeof source[key] === 'boolean' ? source[key] : null]));
}

function measuresOf(source) {
  return {
    citations: finite(source.citationCount),
    sections: finite(source.sectionCount),
    words: finite(source.contentLengthWords),
    images: finite(source.imageCount),
    categories: finite(source.categoryCount),
  };
}

/**
 * Brand row first, then competitors in source order; no dedup, absent measures stay null. Each row
 * carries the article badges the comparison table shows and its own article link. The brand's come
 * from the projected article, so they equal its matching flags and its `wikipediaUrl` by
 * construction.
 */
function comparisonOf(analysis, article, title) {
  const others = (Array.isArray(analysis.others) ? analysis.others : []).filter(isRecord);
  const brand = {
    name: text(analysis.company || title || null),
    isBrand: true,
    ...measuresOf(analysis),
    features: Object.fromEntries(COMPARISON_FEATURES.map((key) => [key, article.features[key]])),
    url: article.wikipediaUrl,
  };
  return [brand, ...others.map((other) => ({
    name: text(other.name),
    isBrand: false,
    ...measuresOf(other),
    features: flagsOf(other, COMPARISON_FEATURES),
    url: safeHttpUrl(other.url),
  }))];
}

function industryAnalysisOf(value) {
  if (!isRecord(value)) {
    return null;
  }
  return {
    industry: text(value.industry),
    confidence: finite(value.confidence) ?? text(value.confidence),
  };
}

function referenceQualityOf(value) {
  return isRecord(value) ? Object.fromEntries(['tier1Authoritative', 'tier2Industry', 'tier3CompanyPr',
    'tier4Other', 'academicSources'].map((key) => [key, finite(value[key])])) : null;
}

function infoboxOf(value) {
  return isRecord(value)
    ? Object.fromEntries(Object.entries(value).map(([key, raw]) => [key, cleanCitations(raw)]))
    : {};
}

function articleOf(analysis) {
  return {
    company: text(analysis.company),
    companyWebsite: safeHttpUrl(analysis.companyWebsite),
    wikipediaUrl: safeHttpUrl(analysis.wikipediaUrl),
    lastEdited: isoDate(analysis.lastEdited),
    totalSubsections: integer(analysis.totalSubsections),
    sectionNames: stringItems(analysis.sectionNames),
    features: flagsOf(analysis, ARTICLE_FEATURES),
    infobox: infoboxOf(analysis.infoboxFields),
    maintenanceWarnings: warningsOf(analysis),
    editCount30d: integer(analysis.editCount30days) ?? integer(analysis.editCount30Days),
    priorityExplanations: text(analysis.priorityExplanations) ?? text(analysis.priorityExplanation),
    industryAnalysis: industryAnalysisOf(analysis.industryAnalysis),
    referenceQuality: referenceQualityOf(analysis.referenceQuality),
  };
}

function priorityRank(priority) {
  const index = PRIORITIES.indexOf((priority ?? '').toUpperCase());
  return index < 0 ? PRIORITIES.length : index;
}

/**
 * A persisted row takes its status and tab membership from the suggestion. An embedded fallback row
 * has no suggestion: the app builds it as a new, current recommendation, and so does this.
 */
function recommendationRow(id, suggestion, data) {
  const record = isRecord(data) ? data : {};
  return {
    id,
    suggestionId: suggestion === null ? null : suggestion.id,
    status: suggestion === null ? 'NEW' : suggestion.status,
    buckets: suggestion === null ? ['current'] : suggestionBuckets(suggestion),
    reportItemId: text(record.id),
    priority: text(record.priority),
    title: text(record.title),
    description: text(record.description),
    whyMatters: text(record.whyMatters),
    expectedResult: text(record.expectedResult),
    dataSources: text(record.dataSources),
    priorityNote: text(record.priorityNote),
    suggestionValue: text(record.suggestionValue),
  };
}

/** Persisted recommendations, or the report's own embedded fallback. No resurrection. */
function rowsOf(suggestions, analysis) {
  const embedded = suggestions.length === 0
    && Array.isArray(analysis?.suggestions) && analysis.suggestions.length > 0;
  const rows = embedded
    ? analysis.suggestions.map((item, index) => recommendationRow(`embedded-${index}`, null, item))
    : suggestions
      .filter((suggestion) => isRecord(suggestion) && text(suggestion.id))
      .map((suggestion) => recommendationRow(suggestion.id, suggestion, suggestion.data));
  // Priority, then id: the id tiebreak makes the order total, because equal-priority rows would
  // otherwise keep the storage order of the feed, which is not stable across reads.
  rows.sort((a, b) => (priorityRank(a.priority) - priorityRank(b.priority))
    || compareText(a.id, b.id));
  return { source: embedded ? 'embedded' : 'persisted', rows };
}

/** Pure projection: the report is opportunity-authorized, the rows already authorized. */
export function buildWikipediaView({ opportunity, suggestions = [] }) {
  const raw = isRecord(opportunity.data) ? opportunity.data.fullAnalysis : null;
  const analysis = isRecord(raw) ? raw : null;
  const visible = Array.isArray(suggestions) ? suggestions.filter(isRecord) : [];
  const { source, rows } = rowsOf(visible, analysis);
  const article = analysis === null ? null : articleOf(analysis);
  return {
    type: 'wikipedia-analysis',
    opportunityId: opportunity.id,
    asOf: recordedAsOf(opportunity, visible),
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary: { metrics: metricsOf(analysis) },
    report: {
      title: text(opportunity.title),
      description: text(opportunity.description),
      tags: stringItems(opportunity.tags),
      guidance: storedGuidance(opportunity.guidance),
      article,
      comparison: analysis === null ? [] : comparisonOf(analysis, article, opportunity.title),
      recommendationSource: source,
      aiGenerated: rows.length > 0,
    },
    rows,
  };
}
