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
  recordedAsOf, opportunityUpdatedAt, opportunityStatus, safeHttpUrl, suggestionBuckets,
  stringItems, isRecord,
} from './utils.js';

export const CITED_PLATFORMS_TYPES = Object.freeze([
  'reddit-analysis', 'youtube-analysis', 'cited-analysis', 'offsite-linkedin-analysis',
]);

// [producer surface key, wire surface id] pairs, in render order, per opportunity type.
const SURFACES = {
  'reddit-analysis': [['combined', 'threads']],
  'youtube-analysis': [['content', 'videos'], ['comments', 'comments']],
  'cited-analysis': [['content', 'pages']],
  'offsite-linkedin-analysis': [['combined', 'posts']],
};

// [card kind, analytics.performance path] per type; 'num' keeps real zero, 'label' is an enum.
const CARDS = {
  'reddit-analysis': {
    processedPosts: ['num', 'processing.content.itemsAnalyzed'],
    processedComments: ['num', 'processing.comments.itemsAnalyzed'],
    brandMentionsThreads: ['num', 'mentions.combined.brand.mentions'],
    overallSentimentThreads: ['label', 'sentiment.combined.label'],
  },
  'youtube-analysis': {
    processedVideos: ['num', 'processing.content.itemsAnalyzed'],
    processedComments: ['num', 'processing.comments.itemsAnalyzed'],
    brandMentionsVideos: ['num', 'mentions.content.brand.mentions'],
    brandMentionsComments: ['num', 'mentions.comments.brand.mentions'],
    overallSentimentVideos: ['label', 'sentiment.content.label'],
    overallSentimentComments: ['label', 'sentiment.comments.label'],
  },
  'cited-analysis': {
    processedPages: ['num', 'processing.content.itemsAnalyzed'],
    pagesSkipped: ['num', 'processing.content.itemsSkipped'],
    brandMentionsPages: ['num', 'mentions.content.brand.mentions'],
    overallSentimentPages: ['label', 'sentiment.content.label'],
  },
  'offsite-linkedin-analysis': {
    processedPosts: ['num', 'processing.content.itemsAnalyzed'],
    processedComments: ['num', 'processing.comments.itemsAnalyzed'],
    brandMentionsPosts: ['num', 'mentions.combined.brand.mentions'],
    overallSentimentPosts: ['label', 'sentiment.combined.label'],
  },
};

const PRIORITY_V1 = {
  critical: 0, high: 1, medium: 2, low: 3,
};
const PRIORITY_V2 = { high: 0, medium: 1, low: 2 };
const FAMILIES = ['visibility', 'reputation', 'authority', 'mixed'];
const SENTIMENT = ['favorable', 'neutral', 'unfavorable'];
const HERO_LIMIT = 3;
// Domains whose query string is part of the resource identity (e.g. youtube ?v=).
const PRESERVE_QUERY = ['youtube.com', 'youtu.be', 'vimeo.com', 'dailymotion.com', 'amazon.com',
  'ebay.com', 'etsy.com', 'google.com', 'bing.com', 'duckduckgo.com'];

const record = (value) => (isRecord(value) ? value : {});
const records = (value) => (Array.isArray(value) ? value.filter(isRecord) : []);
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const text = (value) => (typeof value === 'string' ? value : null);
const sentimentLabel = (value) => (SENTIMENT.includes(text(value)) ? value : null);

function at(root, path) {
  return path.split('.').reduce(
    (current, key) => (current !== null && current !== undefined && typeof current === 'object'
      ? current[key] : undefined),
    root,
  );
}

function share(performance, path) {
  return {
    mentions: num(at(performance, `${path}.mentions`)),
    percent: num(at(performance, `${path}.mentionsPercent`)),
  };
}

function refs(value) {
  return records(value).map((ref) => ({ id: text(ref.id), title: text(ref.title) }));
}

function links(value) {
  return records(value).map((ref) => ({ label: text(ref.title), url: safeHttpUrl(text(ref.url)) }));
}

function bindings(value) {
  return records(at(record(value), 'sources'))
    .map((ref) => ({ id: text(ref.id), title: text(ref.title), url: safeHttpUrl(text(ref.url)) }));
}

// --- Report plane (stored dashboard, report-wide, never derived from rows) -----------------------

function summaryOf(type, dashboard) {
  const performance = record(record(dashboard.analytics).performance);
  const brand = record(record(dashboard.configuration).brand);
  const date = record(dashboard.date);
  const cards = Object.fromEntries(Object.entries(CARDS[type]).map(([name, [kind, path]]) => {
    const raw = at(performance, path);
    return [name, kind === 'label' ? sentimentLabel(raw) : num(raw)];
  }));
  return {
    brand: { name: text(brand.name), domain: text(brand.domain) },
    period: { start: text(date.start), end: text(date.end) },
    cards,
  };
}

function brandMetric(value) {
  const metric = record(value);
  return {
    name: text(metric.name),
    mentions: num(metric.mentions),
    mentionsPercent: num(metric.mentionsPercent),
  };
}

function mentionsOf(value) {
  if (!isRecord(value)) {
    return null;
  }
  const result = { brand: brandMetric(value.brand) };
  ['associated', 'market'].forEach((category) => {
    if (isRecord(value[category])) {
      const total = record(value[category].total);
      result[category] = {
        brands: records(value[category].brands).map(brandMetric),
        total: { mentions: num(total.mentions), mentionsPercent: num(total.mentionsPercent) },
      };
    }
  });
  if (isRecord(value.total)) {
    result.total = { mentions: num(value.total.mentions) };
  }
  return result;
}

function sentimentOf(value) {
  if (!isRecord(value)) {
    return null;
  }
  const distribution = record(value.distribution);
  return {
    label: text(value.label),
    score: num(value.score),
    distribution: {
      favorable: num(distribution.favorable),
      neutral: num(distribution.neutral),
      unfavorable: num(distribution.unfavorable),
    },
  };
}

function parentOf(value) {
  if (!isRecord(value)) {
    return null;
  }
  return {
    id: text(value.id),
    title: text(value.title),
    url: safeHttpUrl(text(value.url)),
    subscribers: num(value.subscribers),
  };
}

function curatedSource(source) {
  return {
    id: text(source.id),
    title: text(source.title),
    url: safeHttpUrl(text(source.url)),
    citations: num(source.citations),
    parent: parentOf(source.parent),
    mentions: mentionsOf(source.mentions),
    sentiment: sentimentOf(source.sentiment),
    prompts: records(source.prompts)
      .map((prompt) => ({ prompt: text(prompt.prompt), branded: Boolean(prompt.branded) })),
    bindings: {
      topics: refs(at(source, 'bindings.topics')),
      suggestions: refs(at(source, 'bindings.suggestions')),
    },
  };
}

function sourcesOf(performance, surfaces) {
  return Object.fromEntries(surfaces.map(([key, surface]) => [
    surface,
    records(at(performance, `insights.${key}.sources`)).map(curatedSource)
      .filter((source) => source.id),
  ]));
}

function topicsOf(performance, surfaces) {
  return Object.fromEntries(surfaces.map(([key, surface]) => [
    surface,
    records(at(performance, `insights.${key}.topics`)).map((topic) => ({
      title: text(topic.title),
      count: num(at(topic, 'mentions.brand.mentions')),
      sentiment: sentimentLabel(at(topic, 'sentiment.label')),
      summary: text(topic.analysis),
      links: links(at(topic, 'bindings.sources')),
    })),
  ]));
}

// Per-brand matrix: each brand's share per surface, first-appearance order, null where absent.
function trackingOf(performance, present) {
  const surfaceIds = present.map(([, surface]) => surface);
  const brands = new Map();
  const upsert = (name, isMainBrand, surface, metric) => {
    const key = text(name);
    if (key === null) {
      return;
    }
    if (!brands.has(key)) {
      brands.set(key, {
        name: key,
        isMainBrand: false,
        surfaces: Object.fromEntries(surfaceIds.map((id) => [id, null])),
      });
    }
    const entry = brands.get(key);
    entry.isMainBrand = entry.isMainBrand || isMainBrand;
    entry.surfaces[surface] = metric;
  };
  present.forEach(([key, surface]) => {
    const mentions = record(at(performance, `mentions.${key}`));
    upsert(mentions.brand?.name, true, surface, share(performance, `mentions.${key}.brand`));
    ['associated', 'market'].forEach((category) => {
      records(at(performance, `mentions.${key}.${category}.brands`)).forEach((brand, index) => {
        upsert(brand.name, false, surface, share(performance, `mentions.${key}.${category}.brands.${index}`));
      });
    });
  });
  return { surfaces: surfaceIds, brands: [...brands.values()] };
}

// The report always exists, because the page heading, tag pills and description do not depend on
// a stored dashboard. Without one the dashboard-derived sections are the empty containers of an
// empty `performance`, and `hasDashboard` says which case it is.
function reportOf(type, dashboard, sources, opportunity, hasDashboard) {
  const performance = record(record(dashboard.analytics).performance);
  const surfaces = SURFACES[type];
  const present = surfaces.filter(([key]) => isRecord(at(performance, `mentions.${key}`)));
  return {
    title: text(opportunity.title),
    description: text(opportunity.description),
    tags: stringItems(opportunity.tags),
    hasDashboard,
    sentiment: surfaces.filter(([key]) => isRecord(at(performance, `sentiment.${key}`)))
      .map(([key, surface]) => ({ surface, ...sentimentOf(at(performance, `sentiment.${key}`)) })),
    marketLandscape: present.map(([key, surface]) => ({
      surface,
      brand: share(performance, `mentions.${key}.brand`),
      associated: share(performance, `mentions.${key}.associated.total`),
      market: share(performance, `mentions.${key}.market.total`),
    })),
    marketTracking: trackingOf(performance, present),
    insightSources: sources,
    topics: topicsOf(performance, surfaces),
  };
}

// --- Recommendation feed (the authorized suggestion set) ----------------------------------------

function normalizeUrl(raw) {
  const value = text(raw)?.trim();
  if (!value) {
    return null;
  }
  if (value.startsWith('/')) {
    return value.replace(/\?[^#]*/, '').replace(/(.)\/$/, '$1');
  }
  try {
    // Case-insensitive, like `extractHostFromUrl`: an uppercase scheme is legal, and
    // `startsWith('http')` sends `HTTP://host/p` down the bare-domain path, where it parses to the
    // hostname `http` without throwing. Same defect that was fixed in the source layer.
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    url.hostname = host;
    if (!PRESERVE_QUERY.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
      url.search = '';
    }
    return url.toString().replace(/(.)\/$/, '$1');
  } catch {
    return value.replace(/\?[^#]*/, '').replace(/(.)\/$/, '$1');
  }
}

// Resolve suggestion bindings to source ids, id-first then normalized-url, binding order, deduped.
function resolveEvidence(data, sources) {
  const references = records(at(record(data), 'bindings.sources'));
  return Object.fromEntries(Object.entries(sources).map(([surface, pool]) => {
    const byId = new Map(pool.map((source) => [source.id, source]));
    const byUrl = new Map();
    pool.forEach((source) => {
      const key = source.url ? normalizeUrl(source.url) : null;
      if (key && !byUrl.has(key)) {
        byUrl.set(key, source);
      }
    });
    const seen = new Set();
    const resolved = [];
    references.forEach((reference) => {
      const match = byId.get(text(reference.id))
        ?? (reference.url ? byUrl.get(normalizeUrl(reference.url)) : undefined);
      if (match && !seen.has(match.id)) {
        seen.add(match.id);
        resolved.push(match.id);
      }
    });
    return [surface, resolved];
  }));
}

function v1Row(suggestion, sources) {
  const data = record(suggestion.data);
  return {
    id: suggestion.id,
    suggestionId: suggestion.id,
    status: text(suggestion.status) ?? '',
    priority: text(data.priority),
    rank: num(suggestion.rank),
    title: text(data.title),
    description: text(data.description),
    rationale: text(data.rationale),
    persona: text(data.persona),
    expectedOutcome: text(data.expectedOutcome),
    actionItems: stringItems(data.actionItems),
    buckets: suggestionBuckets(suggestion),
    bindings: bindings(data.bindings),
    evidence: resolveEvidence(data, sources),
    createdAt: text(suggestion.createdAt),
    updatedAt: text(suggestion.updatedAt),
  };
}

// Mystique's v2 assembly writes `pipeline.intents`; `pipeline.strategies` is the earlier name.
function classificationsOf(data) {
  const intents = records(at(data, 'pipeline.intents'));
  return intents.length > 0 ? intents : records(at(data, 'pipeline.strategies'));
}

function familyOf(data) {
  const families = [...new Set(classificationsOf(data)
    .map((entry) => text(entry.family)).filter(Boolean)
    .map((family) => family.toLowerCase()))];
  const family = families.length === 1 ? families[0] : 'mixed';
  return FAMILIES.includes(family) ? family : 'mixed';
}

function briefsOf(data) {
  const briefs = records(data.briefs);
  const seen = new Set();
  const duplicates = new Set();
  briefs.forEach((brief) => {
    const id = text(brief.id);
    if (id !== null) {
      if (seen.has(id)) {
        duplicates.add(id);
      }
      seen.add(id);
    }
  });
  return briefs.map((brief, ordinal) => {
    const briefId = text(brief.id);
    const ordinalScoped = briefId === null || duplicates.has(briefId);
    return {
      id: ordinalScoped ? String(ordinal) : briefId,
      briefId: ordinalScoped ? null : briefId,
      priority: text(brief.priority),
      title: text(brief.title),
      description: text(brief.description),
      rationale: text(brief.rationale),
      spec: text(brief.spec),
      status: text(brief.status) ?? 'PENDING',
      skipReason: text(brief.skipReason),
      skipDetail: text(brief.skipDetail),
      type: text(at(brief, 'pipeline.playbook.name')),
      bindings: bindings(brief.bindings),
    };
  });
}

function v2Row(suggestion) {
  const data = record(suggestion.data);
  return {
    id: suggestion.id,
    suggestionId: suggestion.id,
    hero: false,
    status: text(suggestion.status) ?? '',
    priority: text(data.priority),
    rank: num(suggestion.rank),
    verdict: data.verdict === 'up' || data.verdict === 'down' ? data.verdict : null,
    family: familyOf(data),
    strategyType: text(classificationsOf(data)[0]?.name),
    title: text(data.title),
    description: text(data.description),
    rationale: text(data.rationale),
    bindings: bindings(data.bindings),
    briefs: briefsOf(data),
  };
}

// Stable priority sort; v2 breaks equal-priority ties by stored rank, then by row id.
// The id tiebreak is what makes the order total: the feed arrives in storage order, which is not
// stable across reads, so falling back to loaded order reshuffles the response for equal data.
function ordered(rows, priority, byRank) {
  return rows.map((row, index) => ({ row, index })).sort((a, b) => {
    const difference = (priority[a.row.priority] ?? 9) - (priority[b.row.priority] ?? 9);
    if (difference !== 0) {
      return difference;
    }
    if (byRank && a.row.rank !== null && b.row.rank !== null && a.row.rank !== b.row.rank) {
      return a.row.rank - b.row.rank;
    }
    if (a.row.id !== b.row.id) {
      return a.row.id < b.row.id ? -1 : 1;
    }
    // Unreachable, and kept only so this is a total comparator for a direct builder call: the ids
    // are suggestion ids the handler has already deduplicated, so the branch above always
    // resolves. It is NOT a licensed "loaded order" tie-break; two rows reaching here would mean
    // the same suggestion twice, which the feed cannot produce.
    return a.index - b.index;
  }).map(({ row }) => row);
}

/** Pure projection of an authorized opportunity and its complete authorized feed. */
export function buildCitedPlatformsView({ opportunity, suggestions = [] }) {
  const { type } = opportunity;
  const stored = record(opportunity.data).dashboard;
  const dashboard = isRecord(stored) ? stored : null;
  const performance = record(record(record(dashboard).analytics).performance);
  const sources = sourcesOf(performance, SURFACES[type]);
  const visible = records(suggestions)
    .filter((suggestion) => typeof suggestion.id === 'string' && suggestion.id.trim());
  const allV2 = visible.length > 0 && visible.every((suggestion) => {
    const data = record(suggestion.data);
    return data.version === '2.0.0' && Array.isArray(data.briefs);
  });
  const variant = allV2 ? 'v2' : 'v1';
  let rows;
  if (variant === 'v1') {
    rows = ordered(visible.map((suggestion) => v1Row(suggestion, sources)), PRIORITY_V1, false);
  } else {
    const canonical = ordered(visible.map(v2Row), PRIORITY_V2, true);
    const heroes = new Set(canonical.slice(0, HERO_LIMIT).map((row) => row.id));
    rows = canonical.map((row) => ({ ...row, hero: heroes.has(row.id) }));
  }
  return {
    type,
    variant,
    opportunityId: opportunity.id,
    asOf: recordedAsOf(opportunity, visible),
    opportunityUpdatedAt: opportunityUpdatedAt(opportunity),
    opportunityStatus: opportunityStatus(opportunity),
    summary: summaryOf(type, dashboard ?? {}),
    report: reportOf(type, dashboard ?? {}, sources, opportunity, dashboard !== null),
    rows,
  };
}
