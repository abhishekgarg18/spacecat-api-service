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

import { runLegs } from '../leg-runner.js';
import { buildElementPayload, buildLinePayload } from '../request-builders.js';
import {
  normalizeDailyForDomain, normalizeDomainSeries, normalizePeriodDeltas, normalizeStartEnd,
} from '../normalizers.js';
import { sameDomain } from '../domain-utils.js';
import { SEO_ELEMENT_IDS } from '../element-ids.js';
import { dateRange, elementScope } from './common.js';

/**
 * `trends`: how are organic Share of Voice, average position and traffic trending against the
 * competitors, for one project, target and analysed domain?
 *
 * Source elements: the three Search Performance lines (every domain: they ignore `any_domain`),
 * the period-delta table, the two start/end numerics (which DO honour `any_domain`) and, when
 * the series are weekly or monthly, one extra daily Traffic line - bucketed values are means,
 * not the snapped start-day value.
 */

/**
 * Parameters: project, target, domain, dates, granularity, metrics and the shared filters. No
 * intent filter (the series and deltas have none): `intents` answers 400 instead of being ignored.
 */
export const spec = Object.freeze({
  project: 'default',
  target: true,
  dates: true,
  domain: true,
  granularity: true,
  metrics: true,
  serpFeatures: true,
  tags: true,
  segment: true,
  intents: 'reject',
});

const LINES = Object.freeze({
  shareOfVoice: SEO_ELEMENT_IDS.SOV_LINE,
  averagePosition: SEO_ELEMENT_IDS.POSITION_LINE,
  traffic: SEO_ELEMENT_IDS.TRAFFIC_LINE,
});

export async function run({
  session, query, resolved, log, reqCtx,
}) {
  const { elements } = session;
  const scope = elementScope(query, resolved);
  const { metrics, granularity } = query;
  const wants = (metric) => metrics.includes(metric);

  const legs = metrics.map((metric) => ({
    block: `series.${metric}`,
    run: async () => normalizeDomainSeries(
      await elements.fetch(LINES[metric], buildLinePayload(scope, granularity)),
    ),
  }));
  legs.push({
    block: 'periodDeltas',
    run: async () => normalizePeriodDeltas(
      await elements.fetch(
        SEO_ELEMENT_IDS.PERIOD_DELTAS_TABLE,
        buildElementPayload(SEO_ELEMENT_IDS.PERIOD_DELTAS_TABLE, scope),
      ),
      metrics,
    ),
  });
  if (wants('shareOfVoice')) {
    legs.push({
      block: 'shareOfVoiceStartEnd',
      run: async () => normalizeStartEnd(await elements.fetch(
        SEO_ELEMENT_IDS.SOV_START_END,
        buildElementPayload(SEO_ELEMENT_IDS.SOV_START_END, scope),
      )),
    });
  }
  if (wants('averagePosition')) {
    legs.push({
      block: 'averagePositionStartEnd',
      run: async () => normalizeStartEnd(await elements.fetch(
        SEO_ELEMENT_IDS.POSITION_START_END,
        buildElementPayload(SEO_ELEMENT_IDS.POSITION_START_END, scope),
      )),
    });
  }
  if (wants('traffic') && granularity !== 'date') {
    legs.push({
      block: 'trafficDaily',
      run: async () => normalizeDailyForDomain(
        await elements.fetch(SEO_ELEMENT_IDS.TRAFFIC_LINE, buildLinePayload(scope, 'date')),
        scope.domain,
      ),
    });
  }

  const { values, errors } = await runLegs(legs, { log, reqCtx });

  const series = {
    shareOfVoice: values['series.shareOfVoice'] ?? null,
    averagePosition: values['series.averagePosition'] ?? null,
    traffic: values['series.traffic'] ?? null,
  };

  // The days the data source snapped to: the first and last point of a daily series of the
  // analysed domain. The weekly/monthly points are bucket starts, which reveal nothing.
  let effective = null;
  if (values.trafficDaily) {
    effective = dateRange(values.trafficDaily);
  } else if (granularity === 'date') {
    const daily = Object.values(series).find((points) => points?.length > 0) ?? [];
    const own = daily.filter((point) => sameDomain(point.domain, scope.domain));
    effective = dateRange(own.length > 0 ? own : daily);
  }

  return {
    blocks: {
      series,
      periodDeltas: values.periodDeltas ?? null,
      shareOfVoiceStartEnd: values.shareOfVoiceStartEnd ?? null,
      averagePositionStartEnd: values.averagePositionStartEnd ?? null,
      trafficDaily: values.trafficDaily ?? null,
    },
    errors,
    effective,
    granularity,
  };
}
