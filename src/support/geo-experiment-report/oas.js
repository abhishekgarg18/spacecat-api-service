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

// Mirrors project-elmo-ui src/utils/oasInsights.ts:39-56.
export const OAS_METRIC_KEYS = [
  'searchClicks', 'searchImpressions', 'searchCtr', 'averagePosition', 'estimatedTraffic',
];
const ALL_METRIC_KEYS = [
  ...OAS_METRIC_KEYS, 'promptCitationRate', 'relatedCitationRate', 'overallCitationRate',
];
const ADDITIVE_METRIC_KEYS = new Set(['searchClicks', 'searchImpressions', 'estimatedTraffic']);
const isNum = (value) => typeof value === 'number' && Number.isFinite(value);
const roundTo = (value, places = 4) => Number(value.toFixed(places));

// Mirrors project-elmo-ui src/utils/oasInsights.ts:75-78.
export const getAvailableOasMetricKeys = (doc, order = ALL_METRIC_KEYS) => order
  .filter((key) => doc?.metrics?.[key] && typeof doc.metrics[key] === 'object');

// Mirrors project-elmo-ui src/utils/oasInsights.ts:104-115.
export const buildOasMetric = (key, value, baseline, comparable = true) => {
  const change = comparable && value != null && baseline != null
    ? roundTo(value - baseline) : null;
  const flat = change == null || change === 0;
  const better = key === 'averagePosition' ? -1 : 1;
  let direction = 'flat';
  if (!flat) {
    direction = change > 0 ? 'up' : 'down';
  }
  return {
    value,
    baseline,
    change,
    changePct: change != null && baseline
      ? roundTo((change / Math.abs(baseline)) * 100, 2) : null,
    improved: flat ? null : change * better > 0,
    direction,
  };
};

// Mirrors project-elmo-ui src/utils/oasInsights.ts:121-145.
export const combineAcrossPages = (key, perPage) => {
  const values = perPage.map((page) => page[key]).filter(isNum);
  if (values.length === 0) {
    return null;
  }
  const sum = values.reduce((a, b) => a + b, 0);
  if (ADDITIVE_METRIC_KEYS.has(key)) {
    return roundTo(sum);
  }
  const impressions = (page) => (isNum(page.searchImpressions) ? page.searchImpressions : 0);
  if (key === 'searchCtr') {
    const rated = perPage.filter((page) => isNum(page.searchCtr));
    const everyRatedHasCounts = rated
      .every((page) => isNum(page.searchClicks) && impressions(page) > 0);
    if (everyRatedHasCounts) {
      const clicks = rated.reduce((a, page) => a + page.searchClicks, 0);
      const shown = rated.reduce((a, page) => a + impressions(page), 0);
      if (shown > 0) {
        return roundTo((clicks / shown) * 100);
      }
    }
    return roundTo(sum / values.length);
  }
  if (key === 'averagePosition') {
    const weighted = perPage
      .filter((page) => isNum(page.averagePosition) && impressions(page) > 0);
    const shown = weighted.reduce((a, page) => a + impressions(page), 0);
    if (shown > 0) {
      return roundTo(weighted.reduce((a, page) => a
        + page.averagePosition * impressions(page), 0) / shown);
    }
  }
  return roundTo(sum / values.length);
};

// Mirrors project-elmo-ui src/utils/oasInsights.ts:147-159.
const valuesOf = (metrics) => Object.fromEntries(
  ALL_METRIC_KEYS.map((key) => [key, metrics?.[key]?.value]),
);
const postPointsOf = (section, docTakenAt) => {
  const fallbackAt = section.takenAt ?? docTakenAt;
  if (Array.isArray(section.series) && section.series.length) {
    return section.series.map((point) => ({
      day: point.day, takenAt: point.takenAt ?? fallbackAt, values: point.values,
    }));
  }
  return [{
    day: isNum(section.day) ? section.day : 1,
    takenAt: fallbackAt,
    values: valuesOf(section.metrics),
  }];
};

// Mirrors project-elmo-ui src/utils/oasInsights.ts:178-360, including baseline seeding.
export const pageImpactToOasDocs = (insights) => {
  const baselineDoc = insights.find((doc) => doc?.stage === 'baseline');
  const postDoc = insights.find((doc) => doc?.stage === 'post');
  const baselinePages = baselineDoc?.pages ?? {};
  const postPages = postDoc?.pages ?? {};
  const urls = [...new Set([...Object.keys(baselinePages), ...Object.keys(postPages)])];
  const multiPage = urls.length > 1;
  const baselineValues = (url) => valuesOf(baselinePages[url]?.metrics);
  const sectionFor = (url) => (Object.hasOwn(postPages, url) ? postPages[url] : undefined)
    ?? (Object.hasOwn(baselinePages, url) ? baselinePages[url] : undefined);
  const hasNumericMetric = (values) => !!values
    && ALL_METRIC_KEYS.some((key) => isNum(values[key]));
  const numericOnly = (values) => {
    const result = {};
    for (const key of ALL_METRIC_KEYS) {
      const value = values?.[key];
      if (isNum(value)) {
        result[key] = value;
      }
    }
    return result;
  };

  const buildDoc = (day, takenAt, byPage, measuredByPage) => {
    const pageUrls = [...byPage.keys()];
    const nowOf = (url) => byPage.get(url) ?? {};
    const measuredOf = (url) => measuredByPage.get(url) ?? {};
    const baseOf = (url) => (day === 0 ? nowOf(url) : baselineValues(url));
    const metrics = {};
    for (const key of ALL_METRIC_KEYS) {
      const matched = pageUrls.filter((url) => isNum(nowOf(url)[key]) && isNum(baseOf(url)[key]));
      let value = null;
      let baseline = null;
      let comparable = true;
      if (matched.length) {
        value = combineAcrossPages(key, matched.map(nowOf));
        baseline = combineAcrossPages(key, matched.map(baseOf));
      } else {
        comparable = false;
        const nowHavers = pageUrls.filter((url) => isNum(nowOf(url)[key]));
        const baseHavers = pageUrls.filter((url) => isNum(baseOf(url)[key]));
        if (nowHavers.length) {
          value = combineAcrossPages(key, nowHavers.map(nowOf));
        }
        if (baseHavers.length) {
          baseline = combineAcrossPages(key, baseHavers.map(baseOf));
        }
      }
      if (value != null || baseline != null) {
        metrics[key] = buildOasMetric(key, value, baseline, comparable);
      }
    }
    const suggestions = multiPage ? pageUrls.map((url) => {
      const values = measuredOf(url);
      const pageMetrics = {};
      for (const key of ALL_METRIC_KEYS) {
        if (isNum(values[key])) {
          const base = baseOf(url)[key];
          pageMetrics[key] = buildOasMetric(key, values[key], isNum(base) ? base : null);
        }
      }
      const measured = Object.keys(pageMetrics).length > 0
        && sectionFor(url)?.source !== 'unavailable';
      return {
        suggestionId: url,
        url,
        keyword: null,
        level: 'page',
        status: measured ? 'ok' : 'no_data',
        metrics: measured ? pageMetrics : {},
      };
    }) : undefined;
    const usableUrls = pageUrls.filter((url) => hasNumericMetric(measuredOf(url)));
    const definedSource = usableUrls.map((url) => sectionFor(url)?.source)
      .find((source) => typeof source === 'string' && source !== 'unavailable');
    const source = usableUrls.length ? (definedSource ?? 'unknown') : 'unavailable';
    const reason = usableUrls.length ? undefined
      : pageUrls.map((url) => sectionFor(url)?.reason).find((item) => typeof item === 'string');
    return {
      type: day === 0 ? 'baseline' : 'post',
      day,
      takenAt,
      source,
      ...(reason ? { reason } : {}),
      metrics,
      ...(suggestions ? { suggestions } : {}),
    };
  };

  const pointsByDay = new Map();
  const measuredKeys = new Map();
  for (const url of Object.keys(postPages)) {
    for (const point of postPointsOf(postPages[url], postDoc?.takenAt)) {
      const values = numericOnly(point.values);
      const entry = pointsByDay.get(point.day) ?? { takenAt: '', byPage: new Map() };
      entry.byPage.set(url, { ...entry.byPage.get(url), ...values });
      if ((point.takenAt ?? '') > entry.takenAt) {
        entry.takenAt = point.takenAt;
      }
      pointsByDay.set(point.day, entry);
      const keys = measuredKeys.get(url) ?? new Set();
      for (const key of Object.keys(values)) {
        keys.add(key);
      }
      measuredKeys.set(url, keys);
    }
  }
  const seedFor = (url) => {
    const base = baselineValues(url);
    const seeded = {};
    for (const key of measuredKeys.get(url) ?? []) {
      if (isNum(base[key])) {
        seeded[key] = base[key];
      }
    }
    return seeded;
  };
  const postDocs = [];
  const lastSeen = new Map(urls.map((url) => [url, seedFor(url)]));
  const lastMeasured = new Map(urls.map((url) => [url, {}]));
  let lastTakenAt = '';
  for (const day of [...pointsByDay.keys()].sort((a, b) => a - b)) {
    const entry = pointsByDay.get(day);
    for (const [url, values] of entry.byPage) {
      lastSeen.set(url, { ...lastSeen.get(url), ...values });
      lastMeasured.set(url, { ...lastMeasured.get(url), ...values });
    }
    if (entry.takenAt > lastTakenAt) {
      lastTakenAt = entry.takenAt;
    }
    postDocs.push(buildDoc(
      day,
      entry.takenAt || lastTakenAt,
      new Map(lastSeen),
      new Map(lastMeasured),
    ));
  }
  const docs = [];
  const baselineByPage = new Map(
    Object.keys(baselinePages).length ? urls.map((url) => [url, baselineValues(url)]) : [],
  );
  if (baselineByPage.size) {
    const baselineDay0 = buildDoc(0, baselineDoc?.takenAt ?? '', baselineByPage, baselineByPage);
    const latestPostDoc = postDocs[postDocs.length - 1];
    if (latestPostDoc) {
      const pinned = {};
      for (const key of ALL_METRIC_KEYS) {
        const latestMetric = latestPostDoc.metrics?.[key];
        if (latestMetric && isNum(latestMetric.baseline) && isNum(latestMetric.change)) {
          pinned[key] = buildOasMetric(key, latestMetric.baseline, latestMetric.baseline, true);
        }
      }
      baselineDay0.metrics = pinned;
    }
    docs.push(baselineDay0);
  }
  docs.push(...postDocs);
  return docs.sort((a, b) => a.day - b.day);
};

// The authoritative experiment type when known, else the shape of the stored documents.
const isPageImpact = (insights, experimentType) => (experimentType != null
  ? experimentType === 'page_impact'
  : Array.isArray(insights) && insights.some((doc) => doc && typeof doc === 'object'
    && 'pages' in doc && !('metrics' in doc)));

// Mirrors project-elmo-ui src/utils/oasInsights.ts:364-377 and src/types/experiments.ts:660-684.
export const getOasDocs = (insights, experimentType) => {
  if (isPageImpact(insights, experimentType)) {
    return Array.isArray(insights) ? pageImpactToOasDocs(insights) : [];
  }
  return Array.isArray(insights) ? [...insights].sort((a, b) => a.day - b.day) : [];
};

const PROMPT_SCOPES = ['own', 'related'];

const promptRowsOf = (section) => (Array.isArray(section?.prompts) ? section.prompts : [])
  .filter((row) => row && typeof row.prompt === 'string' && row.prompt.trim()
    && PROMPT_SCOPES.includes(row.scope));

const promptChange = (citedBefore, citedNow) => {
  if (citedBefore === null || citedNow === null) {
    return 'unknown';
  }
  if (citedBefore === citedNow) {
    return 'unchanged';
  }
  return citedNow ? 'gained' : 'lost';
};

/**
 * The measured content-coverage prompts of a page_impact experiment, one row per page and prompt,
 * pairing the baseline row with the latest post row as stored. Own prompts come first, then
 * related prompts, each in the engine's order. Empty for other experiments and for pages without
 * prompt rows. Mirrors project-elmo-ui src/utils/oasInsights.ts:380-439 (b5c50ee6d).
 */
export const getPageImpactPromptRows = (insights, experimentType) => {
  if (!isPageImpact(insights, experimentType) || !Array.isArray(insights)) {
    return [];
  }
  const baselinePages = insights.find((doc) => doc?.stage === 'baseline')?.pages ?? {};
  const postPages = insights.find((doc) => doc?.stage === 'post')?.pages ?? {};
  const urls = [...new Set([...Object.keys(baselinePages), ...Object.keys(postPages)])];
  const keyOf = (row) => `${row.scope}|${row.prompt}`;
  // A listed prompt whose `cited` is not `true` counts as not cited, as in the UI
  // (oasInsights.ts:423-424, 9c543179b). Null means only that the run did not list the prompt.
  const citedByKey = (rows) => new Map(rows.map((row) => [keyOf(row), row.cited === true]));

  return urls.flatMap((url) => {
    const before = promptRowsOf(Object.hasOwn(baselinePages, url) ? baselinePages[url] : undefined);
    const after = promptRowsOf(Object.hasOwn(postPages, url) ? postPages[url] : undefined);
    const beforeByKey = citedByKey(before);
    const afterByKey = citedByKey(after);
    const seen = new Set();
    const ordered = [...before, ...after].filter((row) => {
      if (seen.has(keyOf(row))) {
        return false;
      }
      seen.add(keyOf(row));
      return true;
    });
    // Stable sort, as the UI's: own prompts first, each scope in the engine's order.
    ordered.sort((a, b) => Number(a.scope !== 'own') - Number(b.scope !== 'own'));
    return ordered.map((row) => {
      const key = keyOf(row);
      const citedBefore = beforeByKey.has(key) ? beforeByKey.get(key) : null;
      const citedNow = afterByKey.has(key) ? afterByKey.get(key) : null;
      return {
        key: `${url}|${key}`,
        url,
        prompt: row.prompt,
        scope: row.scope,
        citedBefore,
        citedNow,
        change: promptChange(citedBefore, citedNow),
      };
    });
  });
};

// Mirrors project-elmo-ui src/utils/oasInsights.ts:398-405; caller supplies day-ordered docs.
export const buildOasTrendSeries = (docs, key) => docs.flatMap((doc) => {
  const value = doc.metrics?.[key]?.value;
  return typeof value === 'number' ? [{ day: doc.day, takenAt: doc.takenAt, value }] : [];
});

// Mirrors OasResultsPanel.tsx:254-261, 382-388 and src/utils/oasInsights.ts:460-469.
// Loading/error are transport states, not states of this pure report projection.
export const buildOasResults = (insightsDocs, experimentType) => {
  const docs = getOasDocs(insightsDocs, experimentType);
  const latest = docs.reduce((previous, doc) => (
    !previous || doc.day > previous.day ? doc : previous
  ), null);
  const metricKeys = getAvailableOasMetricKeys(latest);
  let state = 'empty';
  if (latest?.source === 'unavailable') {
    state = 'unavailable';
  } else if (latest && docs.some((doc) => doc.type === 'post' || doc.day > 0)) {
    state = 'results';
  }
  return {
    state,
    latest: latest ? {
      day: latest.day,
      takenAt: latest.takenAt,
      type: latest.type,
      source: latest.source,
      metrics: latest.metrics,
      // The explanation the UI shows for an unavailable snapshot (getOasUnavailableReason).
      ...(typeof latest.reason === 'string' && latest.reason.trim()
        ? { reason: latest.reason.trim() } : {}),
    } : null,
    metricKeys,
    metrics: Object.fromEntries(metricKeys.map((key) => [key, latest.metrics[key]])),
    trends: Object.fromEntries(metricKeys.map((key) => [key, buildOasTrendSeries(docs, key)])),
    ...(state === 'results' && latest.suggestions?.length
      ? { pages: latest.suggestions } : {}),
    docCount: docs.length,
    // Every row, as the UI table and the other OAS lists (no paged route serves this table).
    promptRows: getPageImpactPromptRows(insightsDocs, experimentType),
  };
};
