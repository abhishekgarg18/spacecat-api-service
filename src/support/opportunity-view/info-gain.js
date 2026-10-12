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
  recordedAsOf, opportunityUpdatedAt, opportunityStatus, safeHttpUrl,
} from './utils.js';

const DISPLAY_LIMIT = 10;

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => (typeof value === 'string' ? value : null);
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []);
const camel = (key) => key.replace(/_([a-z0-9])/g, (_match, char) => char.toUpperCase());

function arrayOf(value, project) {
  return (Array.isArray(value) ? value : []).filter(object).map(project);
}

/** Open producer metric map; keys camelCased, non-numeric values null (not novelInfoItems). */
function metricsOf(raw) {
  return Object.fromEntries(Object.entries(object(raw) ? raw : {}).map(([key, value]) => {
    const name = camel(key);
    return [name, name === 'novelInfoItems' ? strings(value) : finite(value)];
  }));
}

function traitOf(value) {
  const trait = object(value) ? value : {};
  return {
    trait: text(trait.trait),
    score: finite(trait.score),
    description: text(trait.description),
    impactOnInfogain: text(trait.impact_on_infogain),
  };
}

function weakAspectOf(value) {
  return {
    aspect: text(value.aspect),
    reason: text(value.reason),
    currentScore: finite(value.current_score),
    traitAnalysis: traitOf(value.trait_analysis),
    suggestedKeywords: strings(value.suggested_keywords),
    problemExamples: strings(value.problem_examples),
  };
}

function wikipediaSourceOf(value) {
  return {
    concept: text(value.concept),
    statement: text(value.statement),
    sourceTitle: text(value.source_title),
    sourceUrl: safeHttpUrl(value.source_url),
  };
}

function novelSourceOf(value) {
  return {
    insight: text(value.insight),
    sourceTitle: text(value.source_title),
    sourceUrl: safeHttpUrl(value.source_url),
    noveltyReason: text(value.novelty_reason),
  };
}

function variationOf(value) {
  return {
    aspect: text(value.aspect),
    improvedContent: text(value.improved_content),
    newSummary: text(value.new_summary),
    newScoreCategory: text(value.new_score_category),
    newMetrics: metricsOf(value.new_metrics),
    improvementDelta: finite(value.improvement_delta),
    entityImprovement: finite(value.entity_improvement),
    improvedContentEntityCount: finite(value.improved_content_entity_count),
    wikipediaSources: arrayOf(value.wikipedia_sources, wikipediaSourceOf),
    novelSources: arrayOf(value.novel_sources, novelSourceOf),
  };
}

function contentBriefOf(value) {
  if (!object(value)) {
    return null;
  }
  return {
    whyNovel: text(value.whyNovel),
    statisticsToResearch: arrayOf(value.statisticsToResearch, (item) => ({
      title: text(item.title),
      description: text(item.description),
      sourceTags: strings(item.sourceTags),
    })),
    statisticsFound: arrayOf(value.statisticsFound, (item) => ({
      fact: text(item.fact), source: text(item.source), contextNote: text(item.contextNote),
    })),
    expertQuotesFound: arrayOf(value.expertQuotesFound, (item) => ({
      quote: text(item.quote), attribution: text(item.attribution),
    })),
    externalReferences: object(value.externalReferences) ? {
      subsectionTitle: text(value.externalReferences.subsectionTitle),
      description: text(value.externalReferences.description),
      pills: strings(value.externalReferences.pills),
    } : null,
    supportingResearchFound: arrayOf(value.supportingResearchFound, (item) => ({
      title: text(item.title),
      sourceLine: text(item.sourceLine),
      keyFinding: text(item.keyFinding),
      linkLabel: text(item.linkLabel),
      linkUrl: safeHttpUrl(item.linkUrl),
    })),
  };
}

/** Stored discovered opportunity; dropped when it carries no real id (never a mutation target). */
function discoveredOf(value) {
  const id = text(value.id);
  return id ? {
    id,
    title: text(value.title),
    description: text(value.description),
    impact: text(value.impact),
    contentType: text(value.contentType),
    pageKind: text(value.pageKind),
    targetUrl: safeHttpUrl(value.targetUrl),
    currentInfogainScore: finite(value.currentInfogainScore),
    currentTenPointScore: finite(value.currentTenPointScore),
    projectedInfogainScore: finite(value.projectedInfogainScore),
    projectedTenPointScore: finite(value.projectedTenPointScore),
    contentBrief: contentBriefOf(value.contentBrief),
  } : null;
}

function delta(projected, current, multiplier = 1) {
  if (projected === null || projected === undefined || current === null || current === undefined) {
    return null;
  }
  return finite((projected - current) * multiplier);
}

/** Best improving variation projected against the current metrics; no variations is all zeros. */
function projectedImpactOf(rawMetrics, rawVariations) {
  const current = object(rawMetrics) ? rawMetrics : {};
  const variations = (Array.isArray(rawVariations) ? rawVariations : [])
    .filter((item) => object(item) && object(item.new_metrics));
  // Select before projection so a null improvement never coerces a source NaN/Infinity to zero.
  const best = variations.length ? variations.reduce((chosen, item) => (
    item.improvement_delta > chosen.improvement_delta ? item : chosen
  )) : null;
  const projected = best?.new_metrics ?? current;
  return {
    bestAspect: best ? text(best.aspect) : null,
    totalImprovement: best ? finite(best.improvement_delta) : 0,
    deltas: {
      infogainDelta: delta(projected.infogain_score, current.infogain_score),
      factDeltaPct: delta(projected.fact_coverage, current.fact_coverage, 100),
      compressionDeltaPct: delta(projected.compression_ratio, current.compression_ratio, 100),
      overallDelta: delta(projected.ten_point_score, current.ten_point_score),
    },
  };
}

function validEntry(item) {
  return object(item) && typeof item.key === 'string'
    && object(item.report) && typeof item.report.url === 'string'
    && object(item.report.metrics)
    && typeof item.report.metrics.infogain_score === 'number'
    && typeof item.report.metrics.ten_point_score === 'number';
}

function catalogRow(item, index) {
  const report = object(item.report) ? item.report : {};
  return {
    id: String(index),
    producerKey: text(item.key),
    suggestionId: null,
    url: safeHttpUrl(report.url),
    originalContent: text(report.original_content),
    summary: text(report.summary),
    scoreCategory: text(report.score_category),
    metrics: metricsOf(report.metrics),
    traitScores: arrayOf(report.trait_scores, traitOf),
    weakAspects: arrayOf(report.weak_aspects, weakAspectOf),
    variations: arrayOf(report.variations, variationOf),
    ...(typeof item.llmoQuery === 'string' ? { llmoQuery: item.llmoQuery } : {}),
    projectedImpact: projectedImpactOf(report.metrics, report.variations),
    discoveredOpportunities: (Array.isArray(item.discoveredOpportunities)
      ? item.discoveredOpportunities.filter(object).map(discoveredOf).filter(Boolean) : []),
  };
}

function brandOf(value) {
  if (!object(value) || typeof value.brandName !== 'string') {
    return null;
  }
  return {
    name: value.brandName,
    category: text(value.category),
    description: text(value.description),
    brandVoice: text(value.brandVoice),
    uniqueValueProposition: text(value.uniqueValueProposition),
    targetAudiences: strings(value.targetAudiences),
    productsAndServices: strings(value.productsAndServices),
    keyThemes: strings(value.keyThemes),
  };
}

function parseErrorOf(data) {
  if (!object(data)) {
    return { code: 'invalid-opportunity-data', message: 'Opportunity data is missing or invalid.' };
  }
  if (!Array.isArray(data.suggestions)) {
    return { code: 'invalid-catalog-shape', message: 'Expected opportunity.data.suggestions to be an array.' };
  }
  if (data.suggestions.length && !data.suggestions.some(validEntry)) {
    return { code: 'no-valid-catalog-entries', message: 'No valid catalog entries found in opportunity data.' };
  }
  return null;
}

/** Report-only projection of the embedded GEO catalog; no suggestions and no targets. */
export function buildInfoGainView({ opportunity }) {
  const data = object(opportunity.data) ? opportunity.data : {};
  const eligible = (Array.isArray(data.suggestions) ? data.suggestions : [])
    .flatMap((item, index) => (validEntry(item) ? [{ item, index }] : []));
  const rows = [...eligible].sort((a, b) => {
    const left = finite(a.item.report.metrics.infogain_score);
    const right = finite(b.item.report.metrics.infogain_score);
    if (left === null) {
      return right === null ? 0 : 1;
    }
    return right === null ? -1 : right - left;
  }).slice(0, DISPLAY_LIMIT).map(({ item, index }) => catalogRow(item, index));

  const scores = rows.map((row) => row.metrics.tenPointScore).filter(Number.isFinite);
  let avgTenPointScore = null;
  if (scores.length) {
    // The plain mean, then an incremental one. The fallback is NOT dead weight: `ten_point_score`
    // is producer data and nothing clamps it to the nominal 0-10, so a large enough pair overflows
    // the sum to Infinity and the first form yields null. `info-gain.test.js` pins that case.
    avgTenPointScore = finite(scores.reduce((sum, value) => sum + value, 0) / scores.length)
      ?? finite(scores.reduce((sum, value) => sum + value / scores.length, 0));
  }

  return {
    type: 'info-gain',
    opportunityId: opportunity.id,
    asOf: recordedAsOf(opportunity),
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary: { urls: rows.length, avgTenPointScore, scoredUrls: scores.length },
    report: {
      title: text(opportunity.title),
      brand: brandOf(data.brandOverview),
      parseError: parseErrorOf(opportunity.data),
    },
    rows,
  };
}
