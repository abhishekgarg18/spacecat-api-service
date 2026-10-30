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

/**
 * Lean Page Suggestions read model for the 13 page-scoped opportunity types.
 *
 * A pure projection of an already-authorized opportunity and its authorized suggestions into
 * the `LeanOpportunityPageView` contract: one canonical row per grouped page (or per bucket-split,
 * per duplicate issue, or one unscoped row), each nesting its suggestions with per-suggestion state
 * plus the content the detail pane and export render. Tabs, search, column sort and paging are
 * client-side over the returned rows; only commerce (`storeView`) and summarization (`platform`,
 * `category`, `region`, `channel`, `citationWindow`) take server-side parameters, echoed as facet
 * option lists. Nothing here reads the clock, the network, a model, the registry or a framework;
 * inputs are never mutated and only curated fields are emitted (no raw-data passthrough).
 *
 * Optional source signals arrive via `sourceInputs` (agenticHits, citationsSheet, geoExperiments,
 * commerceConfig) with a parallel `sourceStates` map (`ok` | `unavailable` | `not-authorized`). A
 * failed source nulls its field (traffic, citations) or its bucket memberships rather than
 * fabricating a value, and raises a `warnings` code; source-independent totals stay accurate.
 */

import {
  recordedAsOf,
  opportunityUpdatedAt,
  opportunityStatus,
  safeHttpUrl,
  compareText,
  DEFAULT_SUGGESTION_STATUSES,
  CITATIONS_INPUT,
  CITATIONS_OPTIONS_INPUT,
} from './utils.js';

const BUCKETS = ['current', 'fixed', 'ignored'];

// A suggestion locked in a running experiment. It outranks every stored or derived tier.
const EXPERIMENT_TIER = 'experiment-in-progress';

const EDGE_TIERS = [
  ['stale', 'STALE'], ['last-mod-missing', 'LAST_MOD_MISSING'],
  ['live-stale', 'LIVE_STALE'], ['live-last-mod-missing', 'LIVE_LAST_MOD_MISSING'],
];

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const record = (value) => (object(value) ? value : {});
const records = (value) => (Array.isArray(value) ? value : []);
const text = (value) => (typeof value === 'string' ? value : null);
const finite = (value) => (Number.isFinite(value) ? value : null);
const bool = (value) => (typeof value === 'boolean' ? value : null);

// Blank-to-null only: a non-blank string comes back unchanged, padding included. It does not trim.
function trimmed(value) {
  const str = text(value);
  return str && str.trim() ? str : null;
}

/**
 * A source reference safe to hand a consumer as a link: an http(s) URL, or a root-relative
 * path, which the stored data and the published example both use. Anything else is dropped
 * rather than passed through, so the contract does not launder a `javascript:` value into
 * something a consumer renders as an href.
 */
function sourceRef(value) {
  const str = trimmed(value);
  if (str === null) {
    return null;
  }
  return /^https?:\/\//i.test(str) || str.startsWith('/') ? str : null;
}

/** True when a HAST element's className holds `name` (an array, or a space-separated string). */
function hasClass(item, name) {
  const value = record(item?.properties).className;
  const names = Array.isArray(value) ? value : (text(value) ?? '').split(/\s+/);
  return names.includes(name);
}

/**
 * The text content of a HAST tree, as one line.
 *
 * `heading-order-invalid` is why this exists: its `recommendedAction` is a single boilerplate
 * sentence shared by every occurrence of the check, while the per-suggestion fix (the corrected
 * tag and the real heading text) lives only in `transformRules.value`. Emitting the boilerplate
 * alone makes the row's one piece of "what to do" identical on every row, so the record-carried
 * value wins where it exists, per the contract's record-carried-versus-type-invariant rule.
 */
function hastText(node) {
  const content = (item) => {
    if (!object(item)) {
      return '';
    }
    return item.type === 'text' ? text(item.value) ?? ''
      : records(item.children).map(content).join('');
  };
  const value = content(node).replace(/\s+/g, ' ').trim();
  return value || null;
}

/**
 * The entries of a stored table of contents, in order: each link's text, its in-page fragment
 * (`#...`; any other href is dropped, so no other scheme reaches a consumer's link), and whether
 * its list item is a sub-entry (`toc-sub`). Null when the tree holds no link.
 */
function hastTocEntries(node) {
  const entries = [];
  const walk = (item, sub) => {
    if (!object(item)) {
      return;
    }
    if (item.type === 'element' && item.tagName === 'a') {
      const value = hastText(item);
      const href = text(record(item.properties).href);
      if (value) {
        entries.push({ text: value, href: href?.startsWith('#') ? href : null, sub });
      }
      return;
    }
    const isSub = sub || (item.tagName === 'li' && hasClass(item, 'toc-sub'));
    records(item.children).forEach((child) => walk(child, isSub));
  };
  walk(node, false);
  return entries.length ? entries : null;
}

/**
 * The proposed TOC, from the transform rules where the suggestion carries one: `entries` as
 * structure, so a consumer can render its links and sub-entries, and `recommendedAction` as
 * `# <text>` lines built from the same entries. Without a linked tree, the stored
 * `recommendedAction` (a generated per-check-type sentence) and no entries.
 */
function tocContent(data) {
  const entries = hastTocEntries(record(data.transformRules).value);
  return {
    recommendedAction: entries
      ? entries.map((entry) => `# ${entry.text}`).join('\n')
      : text(data.recommendedAction),
    entries,
  };
}

/**
 * The tag name of the first element in a HAST tree.
 *
 * For `heading-order-invalid` the producer writes `h${prevLevel + 1}`, so the corrected LEVEL is
 * the whole substance of the fix: the text is the heading the page already has. Emitting the
 * text without the tag leaves a consumer unable to say what the heading should become, and the
 * level only inferable from prose in `explanation`. The tag travels as its own field rather than
 * as markup, because rendering is the consumer's.
 */
function hastTagName(node) {
  if (!object(node)) {
    return null;
  }
  if (node.type === 'element') {
    return text(node.tagName);
  }
  return records(node.children).reduce((found, child) => found ?? hastTagName(child), null);
}

/** Counts `<li>` nodes in a HAST tree (TOC high-impact heading tier). */
function countListItems(node) {
  if (!object(node)) {
    return 0;
  }
  return Number(node.tagName === 'li')
    + records(node.children).reduce((sum, child) => sum + countListItems(child), 0);
}

/* ------------------------------------------------------------------------------------------ */
/* Per-type configuration                                                                      */
/* ------------------------------------------------------------------------------------------ */

const DEFAULT_STATUSES = DEFAULT_SUGGESTION_STATUSES;

function commerceContent(data) {
  const info = record(data.productInfo);
  return {
    product: text(info.name),
    sku: text(info.sku ?? data.sku),
    imageUrl: safeHttpUrl(info.imageUrl),
  };
}

/**
 * Catalog enrichment content: which catalog attribute changed, and from what to what.
 *
 * A catalog suggestion's stored `data` is `{ sku, url, pageUrl, attribute, oldValue, newValue }`
 * with no `productInfo` at all, so the product-page curator emitted a null product and a null
 * image and dropped the entire substance of the row. `attribute` stays the raw stored key
 * (`catalog.name`); mapping it to a display label is the consumer's, per the contract.
 */
function commerceCatalogContent(data) {
  return {
    sku: text(data.sku),
    attribute: text(data.attribute),
    oldValue: text(data.oldValue),
    // The customer's edit is what the UI shows and what the agent applies.
    newValue: trimmed(data.editedNewValue) ?? text(data.newValue),
    // `bool` is a type guard, not a coercion: the edit is a string, so presence is the test,
    // and a blank edit is not one -- the UI's `||` chain falls through to the generated value.
    isEdited: trimmed(data.editedNewValue) !== null,
  };
}

/**
 * Code-change content: the proposed patch, the before/after pair, the rationale, and where the
 * patch applies. Shared by the three types that render through one patch section.
 *
 * These carried no content at all while their config said `stateful`, which only ever meant
 * "emit no content fields". That is not a property of the types: `patchValue` is what the patch
 * section renders and what it gates each suggestion on, so a consumer could not render a single
 * row. The transform rule is split into `selector` and `action` rather than passed through as a
 * nested object, because those two are the only parts read; their display fallbacks ("N/A" and
 * "insertAfter") are the consumer's, so a missing value stays null here.
 */
function codeChangeContent(data) {
  const rules = record(data.transformRules);
  return {
    patchValue: text(data.patchValue),
    contentBefore: text(data.contentBefore),
    expectedContentAfter: text(data.expectedContentAfter),
    rationale: text(data.rationale),
    selector: text(rules.selector),
    action: text(rules.action),
  };
}

function tierOf(data) {
  if (text(data.tier)) {
    return data.tier;
  }
  const legacy = data.qualityTier ?? data.quality_tier;
  if (legacy === 'Strong') {
    return 'Autofix-ready';
  }
  return legacy === 'Needs Review' || legacy === 'OK' ? 'Needs review' : null;
}

function productLinkOf(data) {
  if (bool(data.productLinkAlreadyPresent ?? data.product_link_already_present)) {
    return 'already-present';
  }
  return (data.productLinkUrl ?? data.product_link_url) ? 'added' : 'none';
}

/** Per-suggestion content curators. Each returns exactly the schema content fields for the type. */
const CONTENT = {
  faq: (data) => {
    const item = record(data.item);
    return {
      question: trimmed(item.question),
      /*
       * The stored answer, untransformed. The UI hands this straight to a markdown renderer, so
       * stripping the markup here destroyed formatting a consumer cannot restore; the plain-text
       * form it produced existed only for the CSV export, and CSV is the consumer's per the
       * contract's export rule.
       */
      answer: text(item.answer),
      /*
       * A list, not a joined string. The UI renders one link per source, so joining them was
       * irreversible -- a consumer cannot split back out what was never delimited reliably --
       * and it skipped per-entry validation.
       */
      sources: records(item.sources).map(sourceRef).filter((ref) => ref !== null),
      topic: text(data.topic),
      // Reason codes, not prose: the consumer localizes them, which is what the contract's
      // "record-carried text can be localized" rule describes.
      questionRelevanceReason: text(item.questionRelevanceReason),
      answerSuitabilityReason: text(item.answerSuitabilityReason),
      // State about the suggestion's nature (can it be edge-deployed at all), not a write action.
      shouldOptimize: bool(data.shouldOptimize),
      isEdited: bool(data.isEdited) ?? false,
    };
  },
  headings: (data) => {
    const tree = record(data.transformRules).value;
    const suggestedTag = hastTagName(tree);
    return {
      checkType: text(data.checkType),
      // The check's display title, as stored on every suggestion; the app shows it on each
      // suggestion and falls back to `checkType` only when it is absent.
      checkTitle: text(data.checkTitle),
      current: text(data.currentValue),
      // transformRules first: see `hastText`. Only `heading-order-invalid` carries one today, so
      // every other check keeps its stored `recommendedAction` untouched. A tree whose heading
      // has no text proposes an empty heading: falling back to the shared sentence there would
      // present that sentence as the heading's text.
      suggested: hastText(tree) ?? (suggestedTag !== null ? '' : text(data.recommendedAction)),
      suggestedTag,
      explanation: text(data.explanation),
      isAISuggested: bool(data.isAISuggested) ?? false,
    };
  },
  'meta-tags': (data) => ({
    tagName: text(data.tagName),
    issue: text(data.issue),
    current: text(data.tagContent),
    // The customer's edit is the value the UI shows and the value autofix applies, so the
    // original AI string alone would misreport what this suggestion actually proposes.
    suggested: trimmed(data.editedSuggestion) ?? text(data.aiSuggestion),
    isEdited: bool(data.isEdited ?? data.is_edited) ?? (trimmed(data.editedSuggestion) !== null),
    aiRationale: text(data.aiRationale ?? data.rationale),
    seoImpact: text(data.seoImpact),
    seoRecommendation: text(data.seoRecommendation),
    primaryKeyword: text(data.primaryKeyword ?? data.primary_keyword),
    serpPosition: finite(data.serpPosition ?? data.serp_position),
    searchVolume: finite(data.searchVolume ?? data.search_volume),
  }),
  'missing-structured-data': (data) => ({
    entity: text(data.entity),
    rationale: text(data.rationale),
  }),
  toc: (data) => ({
    checkTitle: text(data.checkTitle),
    checkType: text(data.checkType),
    // transformRules first. Producer data carries BOTH fields on the same suggestion, with
    // `recommendedAction` a generated per-checkType sentence and `transformRules` the actual
    // proposed TOC, so stored-text-first made the anchor extraction dead code and emitted the
    // generic sentence for every row.
    ...tocContent(data),
    highImpact: bool(data.highImpact),
    explanation: text(data.explanation),
    isEdited: bool(data.isEdited) ?? false,
    isAISuggested: bool(data.isAISuggested) ?? false,
  }),
  summarization: (data) => ({
    section: text(data.title),
    // As stored, for the same reason as faq's answer: the UI's plain-text form is its CSV shape.
    summary: text(data.summarizationText),
    fullPage: bool(data.fullPage),
    keyPoints: bool(data.keyPoints),
    depthLift: finite(data.depthLift),
    // The CSS selector of the summarized section; the app links to the section through it.
    selector: text(record(data.transformRules).selector),
    isEdited: bool(data.isEdited) ?? false,
    // The operator's custom deploy text and the AI text it replaced, as stored. The app shows
    // and deploys `deployText` when set, and restores `aiGeneratedText` on revert.
    deployText: trimmed(data.summarizationDeployText),
    aiGeneratedText: trimmed(data.aiGeneratedSummarizationText),
  }),
  readability: (data) => ({
    originalText: text(data.textPreview),
    improvedText: text(data.improvedText),
    readabilityImprovement: finite(data.readabilityImprovement),
    seoImpact: text(data.seoImpact),
    category: text(data.category),
    aiRationale: text(data.aiRationale ?? data.rationale),
    aiSuggestion: text(data.aiSuggestion),
    seoRecommendation: text(data.seoRecommendation),
    isEdited: bool(data.isEdited ?? data.is_edited),
  }),
  'content-freshness': (data) => ({
    originalParagraph: text(data.original_paragraph ?? data.originalParagraph),
    suggestedParagraph: text(data.suggested_paragraph ?? data.suggestedParagraph),
    tier: tierOf(data),
    needsReviewReason: text(data.needsReviewReason ?? data.needs_review_reason),
    primaryKeyword: text(data.primaryKeyword ?? data.primary_keyword),
    daysSinceUpdate: finite(data.daysSinceUpdate ?? data.days_since_update),
    competitiveGapDays: finite(data.competitiveGapDays ?? data.competitive_gap_days),
    competitorMedianDays: finite(data.competitorMedianDays ?? data.competitor_median_days),
    productLinkUrl: safeHttpUrl(data.productLinkUrl ?? data.product_link_url),
    productLinkTitle: text(data.productLinkTitle ?? data.product_link_title),
    productLinkAlreadyPresent:
      bool(data.productLinkAlreadyPresent ?? data.product_link_already_present) ?? false,
    // Quality-routing dimensions, as the stored grades. `dimLinkFit` carries a literal 'N/A'
    // for a no-link rewrite; suppressing that one is the consumer's display rule, not a value.
    dimKeyword: text(data.dimKeyword ?? data.dim_keyword),
    dimWriting: text(data.dimWriting ?? data.dim_writing),
    dimRefresh: text(data.dimRefresh ?? data.dim_refresh),
    dimLinkFit: text(data.dimLinkFit ?? data.dim_link_fit),
    primaryKeywordRanking: finite(data.primaryKeywordRanking ?? data.primary_keyword_ranking),
    aiCitationCount: finite(data.aiCitationCount ?? data.ai_citation_count),
    // The operator's rewrite edit, stored flat on `data`. `suggestedParagraph` stays the AI
    // rewrite; the app decides which to show. `editedBaseParagraph` is the AI rewrite the edit
    // was made against, which the app compares to detect an edit gone stale after a re-scan.
    // Same rule as the deploy path (Mystique manual_edit.edited_text): the edit counts only when
    // the stored flag is true and the edit is not blank.
    isEdited: data.isEdited === true && trimmed(data.editedSuggestedParagraph) !== null,
    editedSuggestedParagraph: trimmed(data.editedSuggestedParagraph),
    editedBaseParagraph: trimmed(data.editedBaseParagraph),
    editedAt: trimmed(data.editedAt),
  }),
  'semantic-value-visibility': (data) => codeChangeContent(data),
  'multimedia-video': (data) => codeChangeContent(data),
  'generic-autofix-edge': (data) => codeChangeContent(data),
  'commerce-product-page-enrichment': (data) => commerceContent(data),
  'commerce-product-catalog-enrichment': (data) => commerceCatalogContent(data),
};

const CONFIG = {
  faq: {
    urlFields: ['url', 'pageUrl'], urlLess: 'pinned-first', headline: 'grouped', trafficFallback: 'zero',
  },
  headings: {
    urlFields: ['url', 'pageUrl'],
    urlLess: 'drop',
    headline: 'grouped',
    trafficFallback: 'host-raw',
    excluded: ['heading-multiple-h1'],
  },
  'meta-tags': {
    urlFields: ['url', 'pageUrl'],
    urlLess: 'drop',
    headline: 'active-bucket',
    trafficFallback: 'host-raw',
    statuses: [...DEFAULT_STATUSES, 'IN_PROGRESS'],
    normalize: 'meta-tags',
    duplicate: true,
    includeInProgressInFixed: true,
    currentStatusFilter: ['NEW', 'PENDING_VALIDATION'],
    edgeExtraTier: 'in-progress',
  },
  'missing-structured-data': {
    urlFields: ['pageUrl'], urlLess: 'drop', headline: 'grouped', trafficFallback: 'zero', rowEntity: true,
  },
  'semantic-value-visibility': {
    urlFields: ['url', 'pageUrl'], urlLess: 'unscoped', headline: 'grouped', trafficFallback: 'zero',
  },
  'multimedia-video': {
    urlFields: ['url', 'pageUrl'], urlLess: 'unscoped', headline: 'grouped', trafficFallback: 'zero',
  },
  'generic-autofix-edge': {
    urlFields: ['url', 'pageUrl'], urlLess: 'unscoped', headline: 'grouped', trafficFallback: 'zero',
  },
  toc: {
    urlFields: ['url', 'pageUrl'],
    urlLess: 'drop',
    headline: 'raw-loaded',
    trafficFallback: 'host-raw',
    highImpact: 'toc',
  },
  summarization: {
    // Both fields, `url` first: the UI reads `data.url || data.pageUrl`, so a suggestion
    // carrying only `pageUrl` resolved to no URL here and was dropped from rows entirely.
    urlFields: ['url', 'pageUrl'],
    urlLess: 'drop',
    headline: 'raw-loaded',
    trafficFallback: 'host-raw',
    citations: true,
    reclass: true,
    highImpact: 'summarization',
    facets: 'summarization',
  },
  readability: {
    // Both fields, `pageUrl` first: the UI reads `data.pageUrl || data.url` (grouping and the
    // traffic lookup alike), and `urlLess: 'drop'` meant a `url`-only suggestion vanished.
    urlFields: ['pageUrl', 'url'],
    urlLess: 'drop',
    headline: 'raw-loaded',
    trafficFallback: 'host-raw',
    dropEmpty: 'improvedText',
  },
  'content-freshness': {
    urlFields: ['url', 'pageUrl'],
    urlLess: 'drop',
    headline: 'raw-loaded',
    trafficFallback: 'host-raw',
    statuses: [...DEFAULT_STATUSES, 'IN_PROGRESS'],
    normalize: 'freshness',
    dropEmpty: 'freshness-rewrite',
    includeInProgressInFixed: true,
    edgeExtraTier: 'in-progress',
    rowFreshness: true,
  },
  'commerce-product-page-enrichment': {
    urlFields: ['url', 'pageUrl'],
    urlLess: 'unscoped',
    headline: 'grouped',
    trafficFallback: 'host-root',
    statuses: [...DEFAULT_STATUSES, 'OUTDATED'],
    membership: 'product-page',
    bucketUnit: 'url-group',
    grouping: 'bucket-url',
    edgeExtraTier: 'outdated',
    facets: 'commerce',
    rowProduct: true,
  },
  'commerce-product-catalog-enrichment': {
    urlFields: ['url', 'pageUrl'],
    urlLess: 'unscoped',
    headline: 'active-bucket',
    trafficFallback: 'host-root',
    statuses: [...DEFAULT_STATUSES, 'IN_PROGRESS', 'OUTDATED'],
    membership: 'catalog',
    edgeExtraTier: 'outdated',
    facets: 'commerce',
  },
};

function configOf(type) {
  const config = CONFIG[type];
  if (config === undefined) {
    throw new TypeError(`Unsupported page-suggestions type: ${String(type)}`);
  }
  return config;
}

/** The 13 raw opportunity types this view serves, in the page-family dispatch order. */
export const PAGE_TYPES = Object.freeze(Object.keys(CONFIG));

/**
 * The suggestion statuses this view loads for `type`. The caller reads exactly these, so the
 * status set stays defined once, here, beside the config that consumes it.
 */
/*
 * One config invariant, checked here rather than left to a comment.
 *
 * Buckets go unevaluable only for a reclassifying type (`reclass`, which summarization uses when
 * its experiment source fails). A type that ALSO grouped by bucket would then give every group a
 * null bucket, and the bucket branch of `orderRows` keeps only current/fixed/ignored -- so every
 * row would vanish while the headline still counted them. That is precisely the drop
 * `commerce-product-page-enrichment` suffered when a status it could not place produced no
 * memberships. Nothing structural prevents the pair; today they simply never co-occur, which is
 * a coincidence of two configs and not a property of either.
 */
const bucketGroupedReclass = Object.entries(CONFIG)
  .filter(([, config]) => config.grouping === 'bucket-url' && config.reclass)
  .map(([type]) => type);
if (bucketGroupedReclass.length) {
  throw new TypeError(
    `Bucket-grouped types cannot reclassify, because unevaluable buckets empty the rows: ${bucketGroupedReclass.join(', ')}`,
  );
}

export function pageSuggestionStatuses(type) {
  return Object.freeze([...(configOf(type).statuses ?? DEFAULT_STATUSES)]);
}

/* ------------------------------------------------------------------------------------------ */
/* Normalization, membership, edge status                                                      */
/* ------------------------------------------------------------------------------------------ */

function normalizeMetaTags(data) {
  const opp = record(data.opportunity);
  const merged = {
    ...data,
    url: opp.page_url ?? data.url ?? data.pageUrl,
    pageUrl: opp.page_url ?? data.pageUrl ?? data.url,
    tagName: opp.tag_name ?? data.tagName,
    tagContent: opp.tag_content ?? data.tagContent,
    aiSuggestion: opp.ai_suggestion ?? data.aiSuggestion,
    issue: opp.issue ?? data.issue,
    seoImpact: opp.seo_impact ?? data.seoImpact,
    seoRecommendation: opp.seo_recommendation ?? data.seoRecommendation,
    // The V2 payload nests these under `opportunity` in snake case, so reading only the flat
    // camelCase spelling would null them out on exactly the records that carry them.
    aiRationale: opp.ai_rationale ?? data.aiRationale ?? data.rationale,
    primaryKeyword: opp.primary_keyword ?? data.primaryKeyword ?? data.primary_keyword,
    serpPosition: opp.serp_position ?? data.serpPosition ?? data.serp_position,
    searchVolume: opp.search_volume ?? data.searchVolume ?? data.search_volume,
  };
  return merged;
}

function normalizeFreshness(data) {
  if (!object(data.opportunity)) {
    return data;
  }
  const opp = data.opportunity;
  const merged = { ...data };
  const fill = (key, value) => {
    if (merged[key] === undefined && value !== undefined) {
      merged[key] = value;
    }
  };
  fill('url', opp.page_url);
  fill('original_paragraph', opp.original_paragraph);
  fill('suggested_paragraph', opp.suggested_paragraph);
  fill('tier', opp.tier);
  fill('primaryKeyword', opp.primary_keyword);
  /*
   * The rest of the nested payload. Mirroring only the first five left `productLinkOf` reading
   * a product link that was present but nested, so a row with a link reported `productLink:
   * 'none'` -- a wrong value in an emitted required field, not merely a missing one.
   */
  fill('needs_review_reason', opp.needs_review_reason);
  // Every stored record nests these two, and the row's product link and staleness read them:
  // without them a row reported 'added' for a link already on the page, and no staleness.
  fill('product_link_already_present', opp.product_link_already_present);
  fill('days_since_update', opp.days_since_update);
  // `competitive_gap_days` stays nested on purpose: the app does not mirror it, so its staleness
  // column shows the days since update, and `stalenessOf` must show the same value.
  fill('primaryKeywordRanking', opp.primary_keyword_ranking);
  fill('product_link_url', opp.product_link_url);
  fill('product_link_title', opp.product_link_title);
  fill('dimKeyword', opp.dim_keyword);
  fill('dimWriting', opp.dim_writing);
  fill('dimRefresh', opp.dim_refresh);
  fill('dimLinkFit', opp.dim_link_fit);
  return merged;
}

function normalizeData(config, data) {
  if (config.normalize === 'meta-tags') {
    return normalizeMetaTags(data);
  }
  return config.normalize === 'freshness' ? normalizeFreshness(data) : data;
}

/** Non-exclusive (or, for product-page, exclusive) bucket memberships of one suggestion. */
function membershipsOf(config, suggestion) {
  const { status } = suggestion;
  const data = record(suggestion.data);
  if (config.membership === 'product-page') {
    if (status === 'FIXED' || status === 'OUTDATED') {
      return ['fixed'];
    }
    if (status === 'SKIPPED') {
      return ['ignored'];
    }
    /*
     * Everything else is pending work. This branch is exclusive, unlike the general one below,
     * and this type also groups BY bucket, so a status it failed to place produced no
     * memberships, then a null bucket, then a group the row filter dropped -- while the headline
     * had already counted it. Enumerating the pending statuses instead of defaulting to them is
     * what made adding one to the default set drop rows, so the default direction is the
     * visible one: a row that cannot be placed is still a row.
     */
    return ['current'];
  }
  const fixed = status === 'FIXED' || Boolean(data.edgeDeployed) || Boolean(data.isDeployed)
    || (config.includeInProgressInFixed && status === 'IN_PROGRESS')
    || (config.membership === 'catalog' && status === 'OUTDATED')
    || Boolean(suggestion.inExperiment);
  const ignored = status === 'SKIPPED';
  const covered = Boolean(data.coveredByDomainWide || data.coveredByPattern) && !data.edgeDeployed;
  let current = !fixed && !ignored && !covered;
  if (current && config.currentStatusFilter) {
    current = config.currentStatusFilter.includes(status);
  }
  return BUCKETS.filter((bucket) => ({ current, fixed, ignored }[bucket]));
}

function storedEdgeTier(data) {
  const stored = record(data).edgeOptimizeStatus;
  return EDGE_TIERS.find(([, value]) => stored === value)?.[0] ?? null;
}

function edgeStatusOf(config, items) {
  const tier = EDGE_TIERS.find(([label]) => items
    .some((item) => storedEdgeTier(item.data) === label));
  if (tier) {
    return tier[0];
  }
  if (config.edgeExtraTier === 'outdated' && items.some((item) => item.status === 'OUTDATED')) {
    return 'outdated';
  }
  if (config.edgeExtraTier === 'in-progress'
    && items.some((item) => item.status === 'IN_PROGRESS')) {
    return 'in-progress';
  }
  return items.some((item) => Boolean(record(item.data).edgeDeployed)) ? 'deployed' : 'marked-fixed';
}

/* ------------------------------------------------------------------------------------------ */
/* Experiment reconciliation (summarization)                                                    */
/* ------------------------------------------------------------------------------------------ */

/*
 * How far the experiment records can be used, decided once for the view: `null` for a type that
 * does not reconcile experiments; `failed` when the source failed; `unreadable` when, with the GA
 * flag off, the source could not read the records and fell back to the stored markers; else
 * `known`. Both the lock (`experimentSets`) and the bucket warning (`experimentContext`) read it.
 */
function experimentRecordsState(config, input, sources) {
  if (!config.reclass) {
    return null;
  }
  if (sources.failed('geoExperiments')) {
    return 'failed';
  }
  return record(input.sourceInputs?.geoExperiments).recordsUnavailable === true
    ? 'unreadable'
    : 'known';
}

/*
 * `null` for a type that does not reconcile experiments. Otherwise `reclassifies` says whether the
 * records re-classify suggestions (the GA flag), and `known` whether the records could be read.
 * Unknown records still lock by the stored marker: the app treats a failed experiment list as an
 * empty one, so its marker decides there too.
 */
function experimentSets(recordsState, input) {
  if (recordsState === null) {
    return null;
  }
  if (recordsState !== 'known') {
    return { reclassifies: false, known: false };
  }
  const geo = record(input.sourceInputs?.geoExperiments);
  const set = (value) => new Set(records(value).filter((id) => typeof id === 'string'));
  const inProgress = set(geo.inProgressSuggestionIds);
  const terminal = (value) => new Set([...set(value)].filter((id) => !inProgress.has(id)));
  return {
    reclassifies: geo.isGAExperience === true,
    known: true,
    inProgress,
    completed: terminal(geo.completedSuggestionIds),
    failedOrCancelled: terminal(geo.failedOrCancelledSuggestionIds),
  };
}

/**
 * Reconciles a suggestion against the experiment records, in strict precedence order:
 *
 *   1. an in-progress RECORD: the experiment is running, whatever the stored marker says;
 *   2. a terminal RECORD: the experiment finished, so the stale marker is cleared and a completed
 *      one becomes FIXED;
 *   3. the stored `EXPERIMENT_IN_PROGRESS` marker, when no record mentions this suggestion at all.
 *
 * The marker used to be checked at step 1, alongside the in-progress records, which meant a
 * suggestion whose experiment had completed but whose marker was never cleared stayed "in
 * experiment" forever and never reached FIXED. The records are the authority here: `geoExperiments`
 * reads them from the experiments table, and `sources.js` already resolves a fresh redeploy over a
 * stale terminal record before this sees them, so by the time a terminal record arrives it IS the
 * current state. The marker is a denormalised flag that nothing guarantees to clear, so it is the
 * fallback for the case the records do not cover.
 *
 * The client reaches the same result: it applies the terminal experiment records to every fetched
 * suggestion before classifying tabs (`applyTerminalExperimentStatus`), so its marker-first
 * `isSuggestionInExperiment` only ever sees reconciled suggestions. See CONTRACT.md "Experiment
 * reconciliation matches the client".
 *
 * Two results come back. `inExperiment` re-classifies (GA only: it feeds the buckets).
 * `experimentLocked` is the lock the row carries as `experiment-in-progress`:
 *
 *   - GA on: the same as `inExperiment`;
 *   - GA off: a running record, or a marker no ended record releases; status, data and buckets
 *     are left alone;
 *   - records unknown (source failed or records unreadable): the stored marker alone.
 */
function reconcile(suggestion, experiments) {
  if (!experiments) {
    return { ...suggestion, inExperiment: false, experimentLocked: false };
  }
  const { id, data } = suggestion;
  const marked = record(data).edgeOptimizeStatus === 'EXPERIMENT_IN_PROGRESS';
  if (!experiments.known) {
    return { ...suggestion, inExperiment: false, experimentLocked: marked };
  }
  if (!experiments.reclassifies) {
    // Without GA the records lock a suggestion but never re-classify it.
    const ended = experiments.completed.has(id) || experiments.failedOrCancelled.has(id);
    const locked = experiments.inProgress.has(id) || (marked && !ended);
    return { ...suggestion, inExperiment: false, experimentLocked: locked };
  }
  if (experiments.inProgress.has(id)) {
    return { ...suggestion, inExperiment: true, experimentLocked: true };
  }
  if (experiments.completed.has(id) || experiments.failedOrCancelled.has(id)) {
    // Only the in-progress marker is cleared, as in the app: a stored STALE / LAST_MOD_MISSING
    // stays, because the app still shows it as a "not served" warning.
    const rest = { ...record(data) };
    if (rest.edgeOptimizeStatus === 'EXPERIMENT_IN_PROGRESS') {
      delete rest.edgeOptimizeStatus;
    }
    return {
      ...suggestion,
      status: experiments.completed.has(id) ? 'FIXED' : suggestion.status,
      data: rest,
      inExperiment: false,
      experimentLocked: false,
    };
  }
  return { ...suggestion, inExperiment: marked, experimentLocked: marked };
}

/* ------------------------------------------------------------------------------------------ */
/* Traffic + commerce store-view scoping                                                        */
/* ------------------------------------------------------------------------------------------ */

function trafficPathOf(config, url) {
  if (typeof url !== 'string' || url === '') {
    return null;
  }
  let path;
  try {
    path = new URL(url).pathname;
  } catch {
    /*
     * `host-raw` is the UI's own fallback, byte for byte: it seeds the key with the RAW url,
     * overwrites it from this same regex when one matches, and strips the trailing slash. Four
     * types declared `zero` instead, which attempts no lookup at all, so a stored url that
     * `new URL` rejects -- a root-relative one, say -- read as no traffic rather than as the
     * traffic the hits map holds under that very key. The types that keep `zero` are the ones
     * whose UI declares its path inside the try and so has no fallback either.
     */
    if (config.trafficFallback === 'host-raw') {
      const match = url.match(/https?:\/\/[^/]+(.*)/);
      path = match ? match[1] || '/' : url;
    } else if (config.trafficFallback === 'host-root') {
      const match = url.match(/https?:\/\/[^/]+(.*)/);
      path = match ? match[1] || '/' : '/';
    } else {
      return null;
    }
  }
  return path === '/' ? path : path.replace(/\/$/, '');
}

function parsedUrl(value) {
  if (typeof value !== 'string' || value === '') {
    return null;
  }
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      ? { origin: url.origin, path: url.pathname.replace(/\/+$/, '') } : null;
  } catch {
    return null;
  }
}

function isUnder(url, base) {
  return url !== null && url.origin === base.origin
    && (base.path === '' || url.path === base.path || url.path.startsWith(`${base.path}/`));
}

function suggestionUrl(config, data) {
  let url;
  config.urlFields.forEach((field) => {
    if (url === undefined || url === null || url === '') {
      url = data[field];
    }
  });
  return typeof url === 'string' && url !== '' ? url : null;
}

/**
 * A suggestion's normalized `data` and the page it is about: the one page rule, shared by this
 * view's grouping and traffic URLs and by {@link suggestionPageUrl} (the page filter's rule), so
 * the two cannot drift apart.
 */
function normalizedPage(config, rawData) {
  const data = normalizeData(config, rawData);
  return { data, url: suggestionUrl(config, data) };
}

/**
 * Opportunity types this view does not serve whose page is still known, with the `data` fields that
 * name it, in order. `info-gain` stores it in `url` (11 of its 12 live suggestions in production on
 * 2026-10-27). With the view's own types, these are every type whose page a reader can tell.
 */
const OTHER_PAGE_URL_FIELDS = Object.freeze({
  'info-gain': Object.freeze(['url']),
});

/** Every type whose page {@link pageReferenceOf} can tell: this view's types and the others. */
export const PAGE_REFERENCE_TYPES = Object.freeze([
  ...Object.keys(CONFIG), ...Object.keys(OTHER_PAGE_URL_FIELDS),
]);

/**
 * The `data` paths any type in {@link PAGE_REFERENCE_TYPES} can name its page by: the `urlFields`
 * of every page type, the fields of the other types, and `opportunity.page_url`, which the
 * meta-tags and content-freshness normalizers read. A reader that selects only these paths, with a
 * missing value and a JSON null read alike, gets the page of every type except the
 * {@link WHOLE_DATA_PAGE_TYPES}: their rules use only `??` and the first non-empty string.
 */
export const PAGE_URL_DATA_PATHS = Object.freeze([...new Set([
  ...Object.values(CONFIG).flatMap((config) => config.urlFields),
  ...Object.values(OTHER_PAGE_URL_FIELDS).flat(),
  'opportunity.page_url',
])]);

/**
 * The normalizers proven to read only values, never whether a key exists (`??` only), so a read of
 * {@link PAGE_URL_DATA_PATHS} gives them the same page as the whole record. The page filter's
 * parity test pins each one. A normalizer not listed here is read with the whole `data`.
 */
const PATH_SAFE_NORMALIZERS = new Set(['meta-tags']);

/**
 * The page types read with their whole `data`: every type with a normalizer not in
 * {@link PATH_SAFE_NORMALIZERS}, so a new normalizer is safe by default. Today that is
 * content-freshness, which fills `url` from `opportunity.page_url` only when `url` is missing: a
 * `url` stored as JSON null names no page while a missing one takes the fallback, and only the
 * whole stored `data` tells the two apart.
 */
export const WHOLE_DATA_PAGE_TYPES = Object.freeze(Object.keys(CONFIG)
  .filter((type) => CONFIG[type].normalize !== undefined
    && !PATH_SAFE_NORMALIZERS.has(CONFIG[type].normalize)));

/**
 * The page a suggestion of a page type is about, exactly as this view groups it: the type's
 * `urlFields` in order, after the type's own normalization. `null` for a suggestion that names no
 * page (an unscoped row here), for a non-object `data`, and for a type this view does not serve.
 *
 * @param {string} type The opportunity type.
 * @param {object} data The suggestion's `data`: the whole record for a type in
 *   {@link WHOLE_DATA_PAGE_TYPES}, else at least its {@link PAGE_URL_DATA_PATHS}.
 * @returns {string|null} The stored page reference, unresolved.
 */
export function suggestionPageUrl(type, data) {
  const config = CONFIG[type];
  if (config === undefined || !object(data)) {
    return null;
  }
  return normalizedPage(config, data).url;
}

/**
 * The stored page reference of a suggestion of any type in {@link PAGE_REFERENCE_TYPES},
 * unresolved: this view's rule for its own types ({@link suggestionPageUrl}), the first non-empty
 * string field for the others. Null when the suggestion names no page (such as a topic-level FAQ)
 * and for a type whose page cannot be told.
 *
 * @param {string} type The opportunity type.
 * @param {object} data The suggestion's `data`.
 * @returns {string|null}
 */
export function pageReferenceOf(type, data) {
  const fields = OTHER_PAGE_URL_FIELDS[type];
  if (fields === undefined) {
    return suggestionPageUrl(type, data);
  }
  const field = fields.find((name) => typeof data?.[name] === 'string' && data[name] !== '');
  return field === undefined ? null : data[field];
}

/** Longest-sibling-prefix store-view scope: keep suggestions under the scope, not a child scope. */
function scopeByStoreView(config, suggestions, storeView, storeViews) {
  if (config.facets !== 'commerce' || storeView === undefined || storeView === null) {
    return suggestions;
  }
  const active = parsedUrl(storeView);
  if (active === null) {
    return [];
  }
  const siblings = storeViews
    .filter((value) => value !== storeView)
    .map(parsedUrl)
    .filter((url) => url !== null && url.origin === active.origin
      && url.path.length > active.path.length);
  return suggestions.filter((suggestion) => {
    const url = parsedUrl(suggestionUrl(config, record(suggestion.data)) ?? '');
    return isUnder(url, active) && !siblings.some((base) => isUnder(url, base));
  });
}

/* ------------------------------------------------------------------------------------------ */
/* Grouping                                                                                     */
/* ------------------------------------------------------------------------------------------ */

const HEADING_PRIORITY = {
  'heading-missing-h1': 1, 'heading-h1-length': 2, 'heading-multiple-h1': 3, 'heading-empty': 4, 'heading-order-invalid': 5,
};
const META_TAG_PRIORITY = { h1: 0, title: 1, description: 2 };
const SEO_PRIORITY = { High: 0, Medium: 1, Low: 2 };
const FRESHNESS_TIER = { 'Autofix-ready': 0, 'Needs review': 1 };

function itemPriority(type, data) {
  if (type === 'headings') {
    return HEADING_PRIORITY[data.checkType] ?? 999;
  }
  if (type === 'meta-tags') {
    return META_TAG_PRIORITY[String(data.tagName ?? '').toLowerCase()] ?? 3;
  }
  if (type === 'readability') {
    return SEO_PRIORITY[data.seoImpact] ?? 3;
  }
  if (type === 'content-freshness') {
    return FRESHNESS_TIER[tierOf(data)] ?? 2;
  }
  if (type === 'summarization') {
    if (data.fullPage !== true) {
      return 2;
    }
    return data.keyPoints === true ? 1 : 0;
  }
  return 0;
}

// Suggestion ids are unique within a group, so ending on them makes each comparator total.
function orderItems(type, items) {
  if (type === 'readability') {
    return [...items].sort((a, b) => itemPriority(type, a.data) - itemPriority(type, b.data)
      || (finite(b.data.readabilityImprovement) ?? 0)
        - (finite(a.data.readabilityImprovement) ?? 0)
      || compareText(a.id, b.id));
  }
  return [...items].sort((a, b) => itemPriority(type, a.data) - itemPriority(type, b.data)
    || compareText(a.id, b.id));
}

const HEADING_TIERS = [
  ['heading-missing-h1', 'heading-h1-length'],
  ['heading-empty'],
];

function headingRowRank(items) {
  const checkTypes = new Set(items.map((item) => item.data.checkType));
  const index = HEADING_TIERS.findIndex((tier) => tier.some((check) => checkTypes.has(check)));
  return index === -1 ? HEADING_TIERS.length : index;
}

function orderRows(type, config, groups) {
  // The Map's own order is insertion order, which is feed order: storage order, unstable across
  // reads. Every branch below is a stable sort or a partition over this baseline, so sorting on
  // the group key once here is what makes all of them total. The key is unique per group.
  let entries = [...groups.values()].sort((a, b) => compareText(a.key, b.key));
  if (type === 'headings') {
    entries = entries
      .map((group) => ({ group, rank: headingRowRank(group.items) }))
      .sort((a, b) => a.rank - b.rank)
      .map(({ group }) => group);
  } else if (config.urlLess === 'pinned-first') {
    entries = [
      ...entries.filter((group) => group.url === null),
      ...entries.filter((group) => group.url !== null),
    ];
  } else if (config.grouping === 'bucket-url') {
    entries = BUCKETS.flatMap((bucket) => entries.filter((group) => group.bucket === bucket));
  }
  return entries;
}

function dropsEmpty(config, data) {
  if (config.dropEmpty === 'improvedText') {
    return !trimmed(data.improvedText);
  }
  if (config.dropEmpty === 'freshness-rewrite') {
    return !trimmed(data.suggested_paragraph ?? data.suggestedParagraph);
  }
  return false;
}

function groupKey(type, config, url, data, bucket) {
  if (config.grouping === 'bucket-url') {
    return `bucket ${bucket ?? ''} ${url ?? ''}`;
  }
  if (config.duplicate && url !== null && text(data.issue)
    && data.issue.toLowerCase().includes('duplicate')) {
    return `dup ${url} ${data.issue} ${text(data.tagContent) ?? ''}`;
  }
  return url === null ? 'unscoped' : `page ${url}`;
}

/**
 * Builds the canonical groups of the loaded suggestions. Returns the ordered groups and
 * the tallies (`loaded` before url-less/empty drops, `eligible` after) that feed the headline.
 */
function buildGroups(type, config, suggestions, context) {
  const loaded = new Set(config.statuses ?? DEFAULT_STATUSES);
  const excluded = new Set(config.excluded ?? []);
  const groups = new Map();
  const tallies = { loaded: 0, eligible: 0 };
  suggestions.forEach((raw) => {
    if (!object(raw) || typeof raw.id !== 'string' || !raw.id.trim() || !object(raw.data)) {
      return;
    }
    const { data, url } = normalizedPage(config, raw.data);
    if (!loaded.has(raw.status)) {
      return;
    }
    tallies.loaded += 1;
    if (excluded.has(data.checkType)) {
      return;
    }
    if (url === null && config.urlLess === 'drop') {
      return;
    }
    if (dropsEmpty(config, data)) {
      return;
    }
    tallies.eligible += 1;
    const reconciled = reconcile({ ...raw, data }, context.experiments);
    const memberships = context.bucketsEvaluable ? membershipsOf(config, reconciled) : null;
    const item = {
      id: raw.id,
      status: reconciled.status,
      data: reconciled.data,
      experimentLocked: reconciled.experimentLocked,
      memberships,
      createdAt: raw.createdAt,
    };
    const bucket = config.grouping === 'bucket-url' ? (memberships?.[0] ?? null) : null;
    const key = groupKey(type, config, url, reconciled.data, bucket);
    if (!groups.has(key)) {
      groups.set(key, {
        key, url, bucket, data: reconciled.data, items: [],
      });
    }
    groups.get(key).items.push(item);
  });
  for (const group of groups.values()) {
    group.items = orderItems(type, group.items);
    group.data = group.items[0]?.data ?? group.data;
    // The group's own `data` fed presentation (product link, staleness, commerce content) and the
    // duplicate row scope, and it came from whichever suggestion happened to OPEN the group, i.e.
    // from feed order. Taking it from the sorted items makes it the primary item's data, which is
    // both deterministic and the row the presentation claims to describe. (Where the key includes
    // `issue`/`tagContent`, every member shares them, so this cannot change a row's identity.)
  }
  return { groups: orderRows(type, config, groups), tallies };
}

/* ------------------------------------------------------------------------------------------ */
/* Row + suggestion presentation                                                               */
/* ------------------------------------------------------------------------------------------ */

function rowScope(type, config, group) {
  if (config.grouping === 'bucket-url') {
    return group.url === null ? 'unscoped' : 'bucket-split';
  }
  if (group.url === null) {
    return 'unscoped';
  }
  if (config.duplicate && text(group.data.issue)
    && group.data.issue.toLowerCase().includes('duplicate')) {
    return 'duplicate';
  }
  return 'page';
}

function rowId(type, config, group) {
  const scope = rowScope(type, config, group);
  if (scope === 'unscoped') {
    return config.grouping === 'bucket-url' ? `${group.bucket ?? 'none'}:unscoped` : 'unscoped';
  }
  if (scope === 'bucket-split') {
    return `${group.bucket ?? 'none'}:${group.url}`;
  }
  if (scope === 'duplicate') {
    return `duplicate:${group.url}|${group.data.issue}|${text(group.data.tagContent) ?? ''}`;
  }
  return `page:${group.url}`;
}

/*
 * A fixed suggestion gets the full tier ladder. Any other suggestion gets only its stored edge
 * tier: the audit worker stamps STALE / LAST_MOD_MISSING on suggestions that were never
 * deployed, and the app shows those as "not served" warnings (`hasNotServedEdgeStatus`).
 */
function suggestionEdgeStatus(config, item) {
  if (item.experimentLocked) {
    return EXPERIMENT_TIER;
  }
  if (item.memberships?.includes('fixed')) {
    return edgeStatusOf(config, [item]);
  }
  return storedEdgeTier(item.data);
}

function presentSuggestion(type, config, item) {
  const base = {
    id: item.id,
    status: item.status,
    buckets: item.memberships,
    edgeStatus: suggestionEdgeStatus(config, item),
    edgeDeployed: Boolean(record(item.data).edgeDeployed),
    /*
     * The deploy path stamps `Date.now()` into `edgeDeployed`, so the normalized boolean above
     * -- which rollback eligibility leans on -- threw away a timestamp the UI renders ("Deployed
     * on {date}"). It travels as its own field rather than widening the boolean's type, so
     * neither reading is ambiguous.
     */
    edgeDeployedAt: finite(record(item.data).edgeDeployed),
    // The stale-suggestion validator's verdict (valid / outdated / unable), as stored by the
    // audit worker. The app flags an edge-deployed suggestion whose verdict is outdated.
    staleValidationVerdict: trimmed(record(record(item.data).staleness_validation).verdict)
      ?.trim() ?? null,
  };
  return { ...base, ...CONTENT[type](item.data) };
}

function aggregateBuckets(items) {
  const present = new Set(items.flatMap((item) => item.memberships));
  return BUCKETS.filter((bucket) => present.has(bucket));
}

function entityOf(items) {
  const entities = [...new Set(items
    .map((item) => text(item.data.entity))
    .filter((value) => value !== null))];
  return entities.length ? entities.join(', ') : null;
}

function stalenessOf(data) {
  const gap = finite(data.competitiveGapDays ?? data.competitive_gap_days);
  const since = finite(data.daysSinceUpdate ?? data.days_since_update);
  return gap ?? since;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When the page was last updated: the primary suggestion's creation time less its stored days
 * since update. Null when either is missing or invalid.
 */
function pageUpdatedAtOf(item) {
  const days = finite(item?.data.daysSinceUpdate ?? item?.data.days_since_update);
  const created = typeof item?.createdAt === 'string' ? Date.parse(item.createdAt) : NaN;
  if (days === null || days < 0 || !Number.isFinite(created)) {
    return null;
  }
  // A day count past the Date range gives an invalid date, whose toISOString() throws.
  const date = new Date(created - days * DAY_MS);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/*
 * A row in a running experiment is locked whatever its bucket: the app blocks selecting and
 * redeploying it, so the lock outranks every other tier. Unlike the Prerender view, which emits
 * its row tier only inside the fixed bucket, the lock is emitted in every bucket.
 */
function rowEdgeStatus(config, items, buckets) {
  if (items.some((item) => item.experimentLocked)) {
    return EXPERIMENT_TIER;
  }
  return buckets?.includes('fixed') ? edgeStatusOf(config, items) : null;
}

function presentRow(type, config, group, context) {
  const { items } = group;
  const scope = rowScope(type, config, group);
  const buckets = context.bucketsEvaluable ? aggregateBuckets(items) : null;
  const path = trafficPathOf(config, group.url);
  let traffic = null;
  if (!context.trafficFailed) {
    traffic = path === null ? 0 : context.hits.get(path) ?? 0;
  }
  const row = {
    id: rowId(type, config, group),
    scope,
    url: group.url,
    buckets,
    edgeStatus: rowEdgeStatus(config, items, buckets),
    traffic,
  };
  if (config.rowEntity) {
    row.entity = entityOf(items);
  }
  if (config.highImpact) {
    row.highImpactScore = null;
    if (config.highImpact === 'toc') {
      row.highImpactPinned = items.some((item) => record(item.data).highImpact === true);
    }
  }
  if (config.citations) {
    row.citations = context.citationsFailed ? null
      : (context.citations.get(group.url) ?? 0);
  }
  if (config.rowFreshness) {
    row.productLink = productLinkOf(group.data);
    row.staleness = stalenessOf(group.data);
    row.pageUpdatedAt = pageUpdatedAtOf(items[0]);
  }
  if (config.rowProduct) {
    const content = commerceContent(group.data);
    row.bucket = context.bucketsEvaluable ? (group.bucket ?? null) : null;
    row.product = content.product;
    row.sku = content.sku;
    row.imageUrl = content.imageUrl;
  }
  row.suggestions = items.map((item) => presentSuggestion(type, config, item));
  return row;
}

/* ------------------------------------------------------------------------------------------ */
/* High-impact score (toc, summarization) — global, parent-first                               */
/* ------------------------------------------------------------------------------------------ */

const clamp = (value) => Math.min(Math.max(value, 0), 1);

function applyHighImpact(config, rows, dataByRow) {
  const eligible = rows.filter((row) => typeof row.traffic === 'number' && row.traffic >= 20);
  if (!eligible.length) {
    return;
  }
  const toc = config.highImpact === 'toc';
  const pinned = new Set();
  const scored = [];
  eligible.forEach((row) => {
    if (toc && row.suggestions.some((s) => s.highImpact === true)) {
      pinned.add(row);
    } else {
      scored.push(row);
    }
  });
  const scoringSet = scored.length ? scored : eligible;
  const ceiling = scoringSet.reduce((max, row) => Math.max(max, row.traffic), toc ? 21 : 40);
  const normTraffic = (traffic) => clamp(Math.log2(traffic / 20) / Math.log2(ceiling / 20));
  for (const row of eligible) {
    const data = record(dataByRow.get(row)?.[0]);
    if (pinned.has(row)) {
      row.highImpactScore = null;
    } else if (!toc) {
      const depth = finite(data.depthLift);
      row.highImpactScore = 0.5 * normTraffic(row.traffic)
        + 0.5 * (depth === null ? 0 : clamp(depth));
    } else {
      const content = finite(data.contentLength);
      const headings = countListItems(record(data.transformRules).value);
      const tierOffset = headings >= 4 ? 2 : Number(headings >= 2);
      const traffic = normTraffic(row.traffic);
      row.highImpactScore = tierOffset
        + (content === null ? traffic : 0.5 * traffic + 0.5 * clamp((content - 500) / 9500));
    }
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Summary, facets, warnings                                                                    */
/* ------------------------------------------------------------------------------------------ */

function bucketCounts(config, rows) {
  const counts = { current: 0, fixed: 0, ignored: 0 };
  const tally = (memberships) => (memberships ?? []).forEach((bucket) => {
    counts[bucket] += 1;
  });
  if (config.bucketUnit === 'url-group') {
    rows.forEach((row) => tally(row.buckets));
  } else {
    rows.forEach((row) => row.suggestions.forEach((s) => tally(s.buckets)));
  }
  return counts;
}

function summaryOf(type, config, rows, tallies, bucketsEvaluable) {
  let items;
  if (config.headline === 'raw-loaded') {
    items = tallies.loaded;
  } else if (config.headline === 'active-bucket') {
    items = rows.reduce((sum, row) => sum
      + row.suggestions.filter((s) => s.buckets?.includes('current')).length, 0);
  } else {
    items = tallies.eligible;
  }
  const summary = {
    urls: rows.length,
    items,
    buckets: bucketsEvaluable ? bucketCounts(config, rows) : null,
  };
  /*
   * `urls` is one per ROW, which equals one per URL for every type but the one that splits a
   * URL across rows: meta-tags opens a separate row per duplicate tag issue, so a page holding
   * two duplicate titles occupies two rows. Measured against prod, that reported 912 where the
   * page's own headline counts 579 distinct pages, so a consumer rendering "N pages" from
   * `urls` overstated it by half. The distinct count travels alongside rather than replacing
   * `urls`, because the other types' headlines really are per-row -- faq's own label is "URL
   * groups" and counts its unscoped group among them.
   */
  if (config.duplicate) {
    summary.pages = new Set(rows.map((row) => row.url).filter((url) => url !== null)).size;
  }
  return summary;
}

/**
 * Facet options, carrying the count the source computed where there is one.
 *
 * The citations source counts category and region rows exactly, and the schema documents the
 * count as populated for the summarization selectors, but the dimension reader below used to
 * flatten each entry to its bare value and this rebuilt `{ value }` from it, so a computed and
 * documented number was discarded between the two. Platform and channel are built without
 * counts by that source, and keep none here.
 */
function facetOptions(entries) {
  return entries.map((entry) => (typeof entry.count === 'number'
    ? { value: entry.value, count: entry.count }
    : { value: entry.value }));
}

function facetsOf(config, input, sources) {
  if (config.facets === 'commerce') {
    if (sources.failed('commerceConfig') || !sources.storeViews.length) {
      return undefined;
    }
    return {
      storeView: facetOptions([...sources.storeViews].sort().map((value) => ({ value }))),
    };
  }
  if (config.facets === 'summarization') {
    if (sources.failed('citationsSheet')) {
      return undefined;
    }
    // `citationsOptions`, the key `loadViewSources` sets: the citations source returns
    // `{ value, options }` and the loader spreads those into two sibling inputs. Reading
    // `.options` ON the citations value instead meant these facets could never be emitted
    // through the real pipeline, since that value is a bare Map.
    const options = record(input.sourceInputs?.[CITATIONS_OPTIONS_INPUT]);
    const dim = (key) => records(options[key])
      .map((entry) => (object(entry) ? entry : { value: entry }))
      .filter(({ value }) => typeof value === 'string' && value !== '');
    if (!['platform', 'category', 'region', 'channel'].some((key) => dim(key).length)) {
      return undefined;
    }
    return {
      platform: facetOptions(dim('platform')),
      category: facetOptions(dim('category')),
      region: facetOptions(dim('region')),
      channel: facetOptions(dim('channel')),
    };
  }
  return undefined;
}

/*
 * Only an OUTAGE of a stored source reaches a builder: a denial fails the whole view closed in
 * the controller, so there is no `citations-not-authorized` or `store-views-not-authorized` to
 * emit, and the published enum does not advertise one. Agentic hits are the exception, because
 * they are loaded after that check and so can arrive denied.
 */
function warningsOf(config, sources, experimentWarning) {
  const codes = [];
  const traffic = sources.state('agenticHits');
  if (traffic === 'not-authorized') {
    codes.push('traffic-not-authorized');
  } else if (traffic === 'unavailable') {
    codes.push('traffic-unavailable');
  }
  if (config.citations && sources.failed('citationsSheet')) {
    codes.push('citations-unavailable');
  }
  if (experimentWarning) {
    codes.push(experimentWarning);
  }
  if (config.facets === 'commerce' && sources.failed('commerceConfig')) {
    codes.push('store-views-unavailable');
  }
  return codes;
}

/* ------------------------------------------------------------------------------------------ */
/* Source state + hits plumbing                                                                 */
/* ------------------------------------------------------------------------------------------ */

function asMap(value) {
  if (value instanceof Map) {
    return value;
  }
  return object(value) ? new Map(Object.entries(value)) : new Map();
}

function sourcesOf(input) {
  const states = record(input.sourceStates);
  const state = (id) => states[id] ?? 'ok';
  const failed = (id) => state(id) === 'unavailable' || state(id) === 'not-authorized';
  const config = record(input.sourceInputs?.commerceConfig);
  const storeViews = failed('commerceConfig') ? []
    : Object.keys(config).filter((url) => parsedUrl(url) !== null);
  const citationsInput = record(input.sourceInputs?.[CITATIONS_INPUT]);
  // The loader delivers the citations map directly; `.citations` is only the shape a direct
  // builder call may use, and is kept so a caller composing the pair by hand still works.
  return {
    state,
    failed,
    storeViews,
    hits: failed('agenticHits') ? new Map() : asMap(input.sourceInputs?.agenticHits),
    citations: asMap(citationsInput.citations ?? input.sourceInputs?.[CITATIONS_INPUT]),
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Public API                                                                                   */
/* ------------------------------------------------------------------------------------------ */

function scopedSuggestions(type, config, input, sources) {
  const suggestions = records(input.suggestions);
  if (config.facets !== 'commerce') {
    return suggestions;
  }
  const { storeView } = record(input.query);
  if (storeView === undefined || storeView === null) {
    return suggestions;
  }
  if (sources.failed('commerceConfig') || !sources.storeViews.includes(storeView)) {
    // Reachable only for an UNKNOWN store view on a healthy config: a selector asked for while the
    // config is down never gets here, because the handler fails that request closed
    // (`unresolvedScope`) rather than let an empty row set read as "nothing to fix". Do not
    // "fix" this branch to report an outage; it is the wrong layer for it.
    return [];
  }
  return scopeByStoreView(config, suggestions, storeView, sources.storeViews);
}

/**
 * Whether summarization bucket memberships can be evaluated, and the warning code for the
 * experiment records, from `experimentRecordsState`:
 *
 *   - `failed` (the source failed): the memberships are UNKNOWN rather than guessed, because
 *     unknown is never "off", and the view warns `experiments-unavailable`;
 *   - `unreadable` (GA off, the records could not be read): the buckets stay evaluable, because
 *     without GA the records only lock suggestions and never re-classify them; the view still
 *     warns `experiments-unavailable`, and the lock falls back to the stored marker;
 *   - `known`, or a type that does not reconcile experiments: evaluable, no warning.
 *
 * The source itself resolves the GA flag to a real boolean or fails, so there is no third "flag
 * present but indeterminate" state to report.
 */
function experimentContext(recordsState) {
  if (recordsState === 'failed') {
    return { evaluable: false, warning: 'experiments-unavailable' };
  }
  if (recordsState === 'unreadable') {
    return { evaluable: true, warning: 'experiments-unavailable' };
  }
  return { evaluable: true, warning: null };
}

function contextOf(input, sources, recordsState, experiment) {
  const experiments = experimentSets(recordsState, input);
  return {
    experiments,
    bucketsEvaluable: experiment.evaluable,
    trafficFailed: sources.failed('agenticHits'),
    citationsFailed: sources.failed('citationsSheet'),
    hits: sources.hits,
    citations: sources.citations,
  };
}

/**
 * Pure projection of an authorized page-suggestions opportunity into the `LeanOpportunityPageView`
 * contract. Input: `{ opportunity: { id, type, data?, updatedAt?, createdAt? }, suggestions,
 * site: { id, baseUrl?, organizationId? }, query?, sourceInputs?: { agenticHits?, citationsSheet?,
 * geoExperiments?, commerceConfig? }, sourceStates? }`. The opportunity type selects
 * the ruleset; `query` carries only the server-side selectors (commerce `storeView`; summarization
 * `platform`/`category`/`region`/`channel`/`citationWindow`). Rows are emitted in domain default
 * order with all suggestions nested; the client tabs, searches, sorts and pages.
 */
export function buildPageSuggestionsView(input) {
  if (!object(input) || !object(input.opportunity)) {
    throw new TypeError('Page-suggestions input needs an opportunity object');
  }
  const { type } = input.opportunity;
  const config = configOf(type);
  const sources = sourcesOf(input);
  const recordsState = experimentRecordsState(config, input, sources);
  const experiment = experimentContext(recordsState);
  const context = contextOf(input, sources, recordsState, experiment);
  const scoped = scopedSuggestions(type, config, input, sources);
  const { groups, tallies } = buildGroups(type, config, scoped, context);
  const dataByRow = new WeakMap();
  const rows = groups.map((group) => {
    const row = presentRow(type, config, group, context);
    if (config.highImpact) {
      dataByRow.set(row, group.items.map((item) => item.data));
    }
    return row;
  });
  if (config.highImpact) {
    applyHighImpact(config, rows, dataByRow);
  }
  const view = {
    type,
    opportunityId: input.opportunity.id,
    asOf: recordedAsOf(input.opportunity, records(input.suggestions)),
    opportunityUpdatedAt: opportunityUpdatedAt(input.opportunity),
    opportunityStatus: opportunityStatus(input.opportunity),
    summary: summaryOf(type, config, rows, tallies, context.bucketsEvaluable),
  };
  const facets = facetsOf(config, input, sources);
  if (facets !== undefined) {
    view.facets = facets;
  }
  const warnings = warningsOf(config, sources, experiment.warning);
  if (warnings.length) {
    view.warnings = warnings;
  }
  view.rows = rows;
  return view;
}

/** An already-absolute URL unchanged, else resolved against `base`; null when neither works. */
function resolveAbsolute(url, base) {
  if (safeHttpUrl(url) !== null) {
    return url;
  }
  if (base === null) {
    return null;
  }
  try {
    return new URL(url, base).href;
  } catch {
    return null;
  }
}

/**
 * The authorized traffic URLs of a page-suggestions opportunity, resolved to absolute hrefs against
 * `site.baseUrl` and scoped by the commerce `storeView` selector. Returned so a caller can fetch
 * agentic hits for exactly these pages before building the view; hits are keyed by traffic path
 * (the URL pathname with one trailing slash stripped, except the root).
 */
export function collectPageTrafficUrls(input) {
  if (!object(input) || !object(input.opportunity)) {
    throw new TypeError('Page-suggestions input needs an opportunity object');
  }
  const { type } = input.opportunity;
  const config = configOf(type);
  const sources = sourcesOf(input);
  const loaded = new Set(config.statuses ?? DEFAULT_STATUSES);
  const excluded = new Set(config.excluded ?? []);
  const base = trimmed(input.site?.baseUrl);
  const seen = new Set();
  const urls = [];
  scopedSuggestions(type, config, input, sources).forEach((raw) => {
    if (!object(raw) || typeof raw.id !== 'string' || !object(raw.data) || !loaded.has(raw.status)) {
      return;
    }
    const { data, url } = normalizedPage(config, raw.data);
    if (url === null || excluded.has(data.checkType) || dropsEmpty(config, data)) {
      return;
    }
    const absolute = resolveAbsolute(url, base);
    if (absolute !== null && !seen.has(absolute)) {
      seen.add(absolute);
      urls.push(absolute);
    }
  });
  return urls;
}
