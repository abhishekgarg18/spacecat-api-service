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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { expect } from 'chai';
import {
  SEO_CONTAINER_ELEMENT_IDS, SEO_ELEMENT_IDS as IDS, SEO_LINE_ELEMENT_IDS, SEO_TABLE_ELEMENT_IDS,
} from '../../../../src/support/seo/element-ids.js';
import { SEO_OPERATIONS } from '../../../../src/support/seo/operations/index.js';
import { SEGMENT_ID } from '../seo-fixtures.js';
import { BRAND_PROJECT, DATES, execute } from './operation-harness.js';

const DASHBOARD_LINES = new Set([IDS.DASHBOARD_SOV_LINE, IDS.DASHBOARD_TRAFFIC_LINE, IDS.DASHBOARD_POSITION_LINE]);
const DASHBOARD_TABLES = new Set([IDS.DASHBOARD_SOV_TABLE, IDS.DASHBOARD_TRAFFIC_TABLE, IDS.DASHBOARD_POSITION_TABLE]);
const FILTER_ELEMENTS = new Set([IDS.TARGET_FILTER, IDS.TAG_FILTER]);

const keysDeep = (value, out = new Set()) => {
  if (Array.isArray(value)) {
    value.forEach((v) => keysDeep(v, out));
  } else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => {
      out.add(k);
      keysDeep(v, out);
    });
  }
  return out;
};

/** Every query that exercises a different branch of the request grammar, per operation. */
const SCENARIOS = {
  filters: ['', BRAND_PROJECT],
  portfolio: [DATES, `${DATES}&view=trend`, `${DATES}&view=trend&${BRAND_PROJECT}`, `${DATES}&${BRAND_PROJECT}`],
  trends: [
    `${BRAND_PROJECT}&${DATES}`,
    `${BRAND_PROJECT}&${DATES}&granularity=date&serpFeatures=AIO&tags=loans&segmentId=${SEGMENT_ID}&domain=competitor-b.com`,
  ],
  'keyword-summary': [
    `${BRAND_PROJECT}&${DATES}`,
    `${BRAND_PROJECT}&${DATES}&intents=commercial&serpFeatures=GEO&tags=loans&segmentId=${SEGMENT_ID}`,
  ],
  'keyword-rankings': [
    `${BRAND_PROJECT}&${DATES}`,
    `${BRAND_PROJECT}&${DATES}&compareDomain=competitor-b.com&serpFeatures=AIO&tags=loans&segmentId=${SEGMENT_ID}`,
  ],
  'landing-page-summary': [
    `${BRAND_PROJECT}&${DATES}`,
    `${BRAND_PROJECT}&${DATES}&intents=commercial&urlContains=/b&tags=loans`,
    `${BRAND_PROJECT}&${DATES}&urlEquals=https://x/y`,
  ],
  'landing-pages': [`${BRAND_PROJECT}&${DATES}`, `${BRAND_PROJECT}&${DATES}&urlEquals=https://x/y&tags=loans&serpFeatures=HOT`],
  'traffic-potential': [
    `${BRAND_PROJECT}&${DATES}`,
    `${BRAND_PROJECT}&${DATES}&groupBy=tag&tags=loans&segmentId=${SEGMENT_ID}&domain=competitor-b.com`,
  ],
};

describe('seo request invariants (every Semrush call of every operation)', () => {
  const captured = [];

  before(async () => {
    expect(Object.keys(SCENARIOS)).to.deep.equal(Object.keys(SEO_OPERATIONS));
    for (const [operation, queries] of Object.entries(SCENARIOS)) {
      for (const query of queries) {
        // eslint-disable-next-line no-await-in-loop
        const { upstream } = await execute(operation, query);
        upstream.elementCalls().forEach((call) => captured.push({ operation, query, call }));
      }
    }
  });

  it('exercises every element the surface can call', () => {
    const used = new Set(captured.map(({ call }) => call.elementId));
    Object.values(IDS).forEach((id) => expect(used.has(id), id).to.equal(true));
  });

  it('never calls a multiChart/multiTable container (G13)', () => {
    captured.forEach(({ call }) => expect(SEO_CONTAINER_ELEMENT_IDS.has(call.elementId)).to.equal(false));
  });

  it('never sends render_data, pagination, sort_columns or statistics (G9, G10, Mode A)', () => {
    captured.forEach(({ call }) => {
      const keys = keysDeep(call.body);
      ['render_data', 'pagination', 'sort_columns', 'statistics'].forEach((k) => expect(keys.has(k), `${call.elementId} ${k}`).to.equal(false));
    });
  });

  it('sends the top-level project_id and target_id (plus typed_simple.project_id) to every project-scoped element (G1)', () => {
    captured
      .filter(({ call }) => !DASHBOARD_LINES.has(call.elementId) && !DASHBOARD_TABLES.has(call.elementId) && !FILTER_ELEMENTS.has(call.elementId))
      .forEach(({ call }) => {
        expect(call.body.project_id, call.elementId).to.match(/^10000000-/);
        expect(call.body.target_id, call.elementId).to.match(/^20000000-/);
        expect(call.body.filters.typed_simple.project_id.val, call.elementId).to.equal(call.body.project_id);
        expect(call.body.filters.typed_simple, call.elementId).to.not.have.property('target_id');
      });
  });

  it('sends auto_bucketing only to line elements, and always "date" to the Dashboard lines (G5)', () => {
    captured.forEach(({ call }) => {
      if (!SEO_LINE_ELEMENT_IDS.has(call.elementId)) {
        expect(call.body, call.elementId).to.not.have.property('auto_bucketing');
      } else if (DASHBOARD_LINES.has(call.elementId)) {
        expect(call.body.auto_bucketing, call.elementId).to.equal('date');
      } else {
        expect(['date', 'week', 'month'], call.elementId).to.include(call.body.auto_bucketing);
      }
    });
  });

  it('sends both dates to every Search Performance element and the Dashboard lines, end_date only to the Dashboard tables (G3)', () => {
    captured.forEach(({ call }) => {
      if (FILTER_ELEMENTS.has(call.elementId)) {
        return;
      }
      const typed = call.body.filters.typed_simple;
      expect(typed.end_date, call.elementId).to.deep.equal({ type: 'date', val: '2026-10-13' });
      if (DASHBOARD_TABLES.has(call.elementId)) {
        expect(typed, call.elementId).to.not.have.property('start_date');
      } else {
        expect(typed.start_date, call.elementId).to.deep.equal({ type: 'date', val: '2026-09-15' });
      }
    });
  });

  it('never sends an empty advanced filter (G6)', () => {
    captured.forEach(({ call }) => {
      if (call.body.filters?.advanced) {
        expect(call.body.filters.advanced.filters.length, call.elementId).to.be.greaterThan(0);
      }
    });
  });

  it('sends the intent filter to numerics and bars only, never to a table or a line (G7)', () => {
    let sent = 0;
    captured.forEach(({ call }) => {
      if (call.body.filters?.enumerable) {
        sent += 1;
        expect(SEO_TABLE_ELEMENT_IDS.has(call.elementId), call.elementId).to.equal(false);
        expect(SEO_LINE_ELEMENT_IDS.has(call.elementId), call.elementId).to.equal(false);
      }
    });
    expect(sent).to.be.greaterThan(0);
  });

  it('sends main_domain only to Search Volume a77e851d and any_domain to the other domain-aware elements (G2)', () => {
    captured.forEach(({ call }) => {
      const typed = call.body.filters?.typed_simple ?? {};
      if (call.elementId === IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME) {
        expect(typed.main_domain, call.elementId).to.be.an('object');
        expect(typed, call.elementId).to.not.have.property('any_domain');
      } else {
        expect(typed, call.elementId).to.not.have.property('main_domain');
        const domainAware = !SEO_LINE_ELEMENT_IDS.has(call.elementId) && !DASHBOARD_TABLES.has(call.elementId) && !FILTER_ELEMENTS.has(call.elementId);
        expect(typed.any_domain !== undefined, call.elementId).to.equal(domainAware);
      }
    });
  });

  it('sends the url filter only as dynamic.url, with eq or contains', () => {
    captured.forEach(({ call }) => {
      const dynamic = call.body.filters?.dynamic;
      if (dynamic) {
        expect(Object.keys(dynamic)).to.deep.equal(['url']);
        expect(['eq', 'contains']).to.include(dynamic.url.op);
      }
    });
    const tableWithUrl = captured.filter(({ call }) => call.elementId === IDS.LANDING_PAGES_TABLE && call.body.filters.dynamic);
    tableWithUrl.forEach(({ call }) => expect(call.body.filters.dynamic.url.op).to.equal('eq'));
  });

  it('never sends a workspace id in a request body', () => {
    captured.forEach(({ call }) => expect(JSON.stringify(call.body)).to.not.include('99999999-8888'));
  });
});
