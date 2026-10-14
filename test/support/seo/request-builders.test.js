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
  buildDashboardLinePayload, buildDashboardTablePayload, buildElementPayload, buildLinePayload,
  buildTagFilterPayload, buildTargetFilterPayload,
} from '../../../src/support/seo/request-builders.js';
import {
  SEO_CONTAINER_ELEMENT_IDS, SEO_ELEMENT_IDS as IDS, SEO_LINE_ELEMENT_IDS, SEO_TABLE_ELEMENT_IDS,
} from '../../../src/support/seo/element-ids.js';

const scope = (overrides = {}) => ({
  projectId: 'pj-1',
  targetId: 'tg-1',
  domain: 'example-bank.com',
  startDate: '2026-09-15',
  endDate: '2026-10-13',
  serpFeatures: [],
  tags: [],
  segmentId: null,
  intents: [],
  urlEquals: null,
  urlContains: null,
  ...overrides,
});

const FORBIDDEN_KEYS = ['render_data', 'pagination', 'sort_columns', 'statistics'];
const deepKeys = (value, keys = new Set()) => {
  if (Array.isArray(value)) {
    value.forEach((v) => deepKeys(v, keys));
  } else if (value && typeof value === 'object') {
    Object.entries(value).forEach(([k, v]) => {
      keys.add(k);
      deepKeys(v, keys);
    });
  }
  return keys;
};

describe('seo request builders', () => {
  describe('buildElementPayload (numerics, bars, tables)', () => {
    it('sends project_id and target_id at the TOP LEVEL plus typed_simple.project_id (G1)', () => {
      const body = buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope());
      expect(body.project_id).to.equal('pj-1');
      expect(body.target_id).to.equal('tg-1');
      expect(body.filters.typed_simple.project_id).to.deep.equal({ type: 'string', val: 'pj-1' });
      expect(body.filters.typed_simple).to.not.have.property('target_id');
    });

    it('sends both dates as {type:"date", val} (G3)', () => {
      const { typed_simple: typed } = buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope()).filters;
      expect(typed.start_date).to.deep.equal({ type: 'date', val: '2026-09-15' });
      expect(typed.end_date).to.deep.equal({ type: 'date', val: '2026-10-13' });
    });

    it('sends any_domain, and main_domain ONLY for Search Volume a77e851d (G2)', () => {
      const all = Object.values(IDS)
        .filter((id) => !SEO_LINE_ELEMENT_IDS.has(id))
        .filter((id) => ![IDS.TARGET_FILTER, IDS.TAG_FILTER].includes(id));
      all.forEach((id) => {
        const { typed_simple: typed } = buildElementPayload(id, scope()).filters;
        if (id === IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME) {
          expect(typed.main_domain, id).to.deep.equal({ type: 'string', val: 'example-bank.com' });
          expect(typed, id).to.not.have.property('any_domain');
        } else {
          expect(typed.any_domain, id).to.deep.equal({ type: 'string', val: 'example-bank.com' });
          expect(typed, id).to.not.have.property('main_domain');
        }
      });
      expect(IDS.TRAFFIC_POTENTIAL_SEARCH_VOLUME).to.match(/^a77e851d-/);
    });

    it('sends the SERP selector only when features are asked for, as a string_array (G16)', () => {
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope()).filters.typed_simple)
        .to.not.have.property('CBF_sf_selector');
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope({ serpFeatures: ['AIO', 'GEO'] }))
        .filters.typed_simple.CBF_sf_selector).to.deep.equal({ type: 'string_array', val: ['AIO', 'GEO'] });
    });

    it('never sends an empty advanced filter (G6) and ORs the tags otherwise', () => {
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope()).filters).to.not.have.property('advanced');
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope({ tags: [] })).filters).to.not.have.property('advanced');
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope({ tags: ['a', 'b'] })).filters.advanced).to.deep.equal({
        op: 'or',
        filters: [
          { op: 'eq', col: 'CBF_tags', val: 'a' },
          { op: 'eq', col: 'CBF_tags', val: 'b' },
        ],
      });
    });

    it('sends a segment by id only', () => {
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope()).filters).to.not.have.property('segment');
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope({ segmentId: 'sg-1' })).filters.segment)
        .to.deep.equal({ id: 'sg-1' });
    });

    it('sends the intent filter as enumerable or-children to numerics and bars (G7)', () => {
      const numericOrBar = [
        IDS.KEYWORD_RANKING_COUNT, IDS.KEYWORD_MOVEMENT, IDS.KEYWORD_POSITION_SPREAD_HISTORY,
        IDS.KEYWORD_INTENT_TRAFFIC_HISTORY, IDS.KEYWORD_INTENT_BY_POSITION,
        IDS.LANDING_PAGE_URL_RANKINGS, IDS.LANDING_PAGE_AVERAGE_POSITION,
        IDS.LANDING_PAGE_URL_SPREAD, IDS.LANDING_PAGE_MOVEMENT,
      ];
      numericOrBar.forEach((id) => {
        expect(buildElementPayload(id, scope({ intents: ['commercial', 'transactional'] })).filters.enumerable, id)
          .to.deep.equal({ op: 'or', children: [{ key: 'commercial' }, { key: 'transactional' }] });
      });
      expect(buildElementPayload(IDS.KEYWORD_RANKING_COUNT, scope()).filters).to.not.have.property('enumerable');
    });

    it('refuses to send the intent filter to ANY table element (G7)', () => {
      expect(SEO_TABLE_ELEMENT_IDS.size).to.equal(9);
      SEO_TABLE_ELEMENT_IDS.forEach((id) => {
        expect(() => buildElementPayload(id, scope({ intents: ['commercial'] })), id)
          .to.throw(/intent filter must not be sent to table/);
        expect(buildElementPayload(id, scope()).filters, id).to.not.have.property('enumerable');
      });
    });

    it('sends dynamic.url as eq or contains, and nothing when there is no URL filter', () => {
      expect(buildElementPayload(IDS.LANDING_PAGE_URL_RANKINGS, scope()).filters).to.not.have.property('dynamic');
      expect(buildElementPayload(IDS.LANDING_PAGE_URL_RANKINGS, scope({ urlEquals: 'https://x/a' })).filters.dynamic)
        .to.deep.equal({ url: { op: 'eq', val: 'https://x/a' } });
      expect(buildElementPayload(IDS.LANDING_PAGE_URL_RANKINGS, scope({ urlContains: '/biz' })).filters.dynamic)
        .to.deep.equal({ url: { op: 'contains', val: '/biz' } });
    });

    it('never sends auto_bucketing, render_data, pagination, sort_columns or statistics', () => {
      Object.values(IDS).forEach((id) => {
        if (SEO_LINE_ELEMENT_IDS.has(id) || [IDS.TARGET_FILTER, IDS.TAG_FILTER].includes(id)) {
          return;
        }
        const body = buildElementPayload(id, scope({ serpFeatures: ['AIO'], tags: ['t'], segmentId: 's' }));
        const keys = deepKeys(body);
        [...FORBIDDEN_KEYS, 'auto_bucketing'].forEach((k) => expect(keys.has(k), `${id} ${k}`).to.equal(false));
      });
    });
  });

  describe('buildLinePayload (Search Performance lines)', () => {
    it('carries auto_bucketing, top-level ids and both dates, but no domain', () => {
      const body = buildLinePayload(scope({ serpFeatures: ['AIO'], tags: ['t'], segmentId: 's' }), 'week');
      expect(body).to.include({ project_id: 'pj-1', target_id: 'tg-1', auto_bucketing: 'week' });
      expect(body.filters.typed_simple).to.have.all.keys('start_date', 'end_date', 'project_id', 'CBF_sf_selector');
      expect(body.filters.advanced.filters).to.have.length(1);
      expect(body.filters.segment).to.deep.equal({ id: 's' });
      expect(deepKeys(body)).to.not.include.any.keys('any_domain', 'main_domain', 'enumerable', ...FORBIDDEN_KEYS);
    });

    it('omits the optional filters when they are empty', () => {
      const body = buildLinePayload(scope(), 'date');
      expect(body.filters).to.have.all.keys('typed_simple');
    });
  });

  describe('Dashboard payloads', () => {
    it('ALWAYS requests the Dashboard lines daily, with both dates (G3, G4)', () => {
      const body = buildDashboardLinePayload({ startDate: '2026-09-15', endDate: '2026-10-13' });
      expect(body.auto_bucketing).to.equal('date');
      expect(body.filters.typed_simple).to.deep.equal({
        start_date: { type: 'date', val: '2026-09-15' },
        end_date: { type: 'date', val: '2026-10-13' },
      });
      expect(body).to.not.have.property('project_id');
    });

    it('narrows the Dashboard lines and tables with the top-level project_id (G17)', () => {
      expect(buildDashboardLinePayload({ projectId: 'pj-1', startDate: 'a', endDate: 'b' }).project_id).to.equal('pj-1');
      expect(buildDashboardTablePayload({ projectId: 'pj-1', endDate: 'b' }).project_id).to.equal('pj-1');
    });

    it('sends end_date only to the Dashboard tables', () => {
      const body = buildDashboardTablePayload({ endDate: '2026-10-13' });
      expect(body).to.deep.equal({ filters: { typed_simple: { end_date: { type: 'date', val: '2026-10-13' } } } });
      expect(deepKeys(body)).to.not.include.any.keys(...FORBIDDEN_KEYS, 'auto_bucketing', 'start_date');
    });
  });

  describe('filter element payloads', () => {
    it('asks the Target filter for the whole workspace, or one project', () => {
      expect(buildTargetFilterPayload()).to.deep.equal({});
      expect(buildTargetFilterPayload({ projectId: 'pj-1' })).to.deep.equal({ project_id: 'pj-1' });
    });

    it('asks the Tag filter with the top-level project and target', () => {
      expect(buildTagFilterPayload({ projectId: 'pj-1', targetId: 'tg-1' }))
        .to.deep.equal({ project_id: 'pj-1', target_id: 'tg-1' });
    });
  });

  describe('element ids', () => {
    it('are full 36-character UUIDs', () => {
      Object.values(IDS).forEach((id) => expect(id).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/));
    });

    it('lists the three multiChart/multiTable containers as uncallable and not as data elements (G13)', () => {
      expect(SEO_CONTAINER_ELEMENT_IDS.size).to.equal(3);
      SEO_CONTAINER_ELEMENT_IDS.forEach((id) => expect(Object.values(IDS)).to.not.include(id));
    });

    it('identifies exactly the six line charts', () => {
      expect(SEO_LINE_ELEMENT_IDS.size).to.equal(6);
    });
  });
});
