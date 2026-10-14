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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { SEO_ELEMENT_IDS as IDS } from '../../../../src/support/seo/element-ids.js';
import { SeoError } from '../../../../src/support/seo/errors.js';
import {
  PROJECT_BRAND, PROJECT_DRAFT, PROJECT_EMPTY, PROJECT_FAVOURITE, PROJECT_UPDATES, TARGETS, TARGET_DESKTOP, TARGET_OTHER, TARGET_LABEL,
  dashboardTableRow, filterValues, lines, makeProjectItems, projectItem, table,
} from '../seo-fixtures.js';
import {
  BRAND_PROJECT, DATES, bodyFor, calledIds, execute, httpError,
} from './operation-harness.js';

use(chaiAsPromised);

describe('seo operations: filters', () => {
  it('lists the selectable projects in upstream order with their flags', async () => {
    const { result } = await execute('filters', '');
    const { projects } = result.blocks;
    expect(projects.map((p) => p.projectId)).to.deep.equal([PROJECT_FAVOURITE, PROJECT_BRAND, PROJECT_UPDATES]);
    expect(projects.map((p) => [p.matchesBrand, p.isFavorite, p.isDefault])).to.deep.equal([
      [false, true, true], [true, false, false], [false, false, false],
    ]);
    expect(projects[1]).to.deep.include({
      projectId: PROJECT_BRAND, title: 'Example Bank Business', domain: 'example-bank.com', keywordsCount: 120, targetsCount: 2,
    });
  });

  it('carries the full targets only for the addressed project, and a default target and count for the others (A18)', async () => {
    const { result } = await execute('filters', BRAND_PROJECT);
    const { projects } = result.blocks;
    expect(projects[1].targets).to.deep.equal([
      {
        targetId: TARGET_DESKTOP, engine: 'google', device: 'desktop', location: 'United Kingdom', language: 'English/en', database: 'gb', keywordsCount: 80, benchmarksCount: 2, isDefault: true,
      },
      {
        targetId: '20000000-0000-4000-8000-000000000002', engine: 'google', device: 'phone', location: 'United Kingdom', language: 'English/en', database: 'gb', keywordsCount: 40, benchmarksCount: 1, isDefault: false,
      },
    ]);
    expect(projects.map((p) => p.targets === null)).to.deep.equal([true, false, true]);
    expect(projects[0]).to.deep.include({ projectId: PROJECT_FAVOURITE, targetsCount: 1, targets: null });
    expect(projects[0].defaultTarget).to.deep.equal({
      targetId: TARGET_OTHER, engine: 'google', device: 'desktop', location: 'United Kingdom', language: 'English/en', database: 'gb',
    });
    expect(projects[1].defaultTarget.targetId).to.equal(TARGET_DESKTOP);
  });

  it('describes the default target of every project, addressed or not, with exactly the contract fields', async () => {
    const { result } = await execute('filters', '');
    result.blocks.projects.forEach((p) => {
      expect(Object.keys(p.defaultTarget), p.projectId).to.have.members(['targetId', 'engine', 'device', 'location', 'language', 'database']);
    });
  });

  it('gives a project whose list item carries no default target a null defaultTarget', async () => {
    const items = makeProjectItems();
    items[4].targets_stats.target = null;
    const { result } = await execute('filters', '', { upstreamOptions: { projectItems: items } });
    expect(result.blocks.projects.find((p) => p.projectId === PROJECT_UPDATES)).to.deep.include({ defaultTarget: null, targetsCount: 1 });
  });

  it('makes exactly one targets GET however many projects the workspace has (A18)', async () => {
    const many = Array.from({ length: 120 }, (_, i) => projectItem(
      `50000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      `Synthetic Project ${i}`,
      `synthetic-${i}.example`,
      { keywords: 10 + i, targets: 2, defaultTarget: `60000000-0000-4000-8000-${String(i).padStart(12, '0')}` },
    ));
    const items = [...makeProjectItems().slice(0, 3), ...many];
    const { result, upstream } = await execute('filters', BRAND_PROJECT, { upstreamOptions: { projectItems: items } });
    expect(result.blocks.projects).to.have.length(122);
    expect(result.blocks.projects.filter((p) => p.targets !== null).map((p) => p.projectId)).to.deep.equal([PROJECT_BRAND]);
    expect(result.blocks.projects.every((p) => p.targetsCount >= 1 && p.defaultTarget !== null)).to.equal(true);
    const targetCalls = upstream.metadataCalls().filter((c) => /\/targets$/.test(c.pathname));
    expect(targetCalls).to.have.length(1);
    expect(targetCalls[0].pathname).to.include(`/projects/${PROJECT_BRAND}/targets`);
    // The project list pages (3 of 50) and nothing else but the benchmarks and segments of the project.
    expect(upstream.metadataCalls().filter((c) => c.pathname.endsWith('/projects'))).to.have.length(3);
    expect(upstream.metadataCalls()).to.have.length(3 + 1 + 1 + 1);
  });

  it('uses the default project (the first selectable one) when none is given, and reports it', async () => {
    const { result, resolved } = await execute('filters', '');
    expect(resolved.project.id).to.equal(PROJECT_FAVOURITE);
    expect(resolved.projectDefaulted).to.equal(true);
    expect(result.blocks.projects.map((p) => p.targets === null)).to.deep.equal([false, true, true]);
    expect(result.blocks.projects[0].targets.map((t) => t.targetId)).to.deep.equal([TARGET_OTHER]);
  });

  it('without a project is the workspace overview: no benchmarks, tags or segments leg for the defaulted project, no element call', async () => {
    const { result, upstream } = await execute('filters', '');
    expect(result.blocks).to.deep.include({ benchmarks: null, tags: null, segments: null });
    expect(result.errors).to.deep.equal([]);
    expect(result.blocks.projects).to.have.length(3);
    expect(result.blocks.serpFeatures).to.have.length(3);
    expect(result.blocks.intents).to.have.length(4);
    expect(upstream.elementCalls()).to.deep.equal([]);
    // The projects list, and the defaulted project's targets (the addressed project's `targets[]`): nothing else.
    expect(upstream.metadataCalls().map((c) => c.pathname.replace(/^.*\/(projects|targets|benchmarks|segments)$/, '$1'))).to.deep.equal(['projects', 'targets']);
    expect(upstream.metadataCalls()[1].pathname).to.include(`/projects/${PROJECT_FAVOURITE}/targets`);
  });

  it('lists only the selectable projects, the brand\'s own when the workspace is shared, with the brand project as the default', async () => {
    const { result, resolved, upstream } = await execute('filters', '', { limitToBrand: true });
    expect(result.blocks.projects.map((p) => [p.projectId, p.matchesBrand, p.isDefault])).to.deep.equal([[PROJECT_BRAND, true, true]]);
    expect(resolved.project.id).to.equal(PROJECT_BRAND);
    expect(result.blocks.projects[0].targets).to.have.length(2);
    expect(upstream.elementCalls()).to.deep.equal([]);
  });

  it('answers 404 projectNotAllowed for another brand\'s project of a shared workspace, and seoNotAvailable when none is the brand\'s', async () => {
    await expect(execute('filters', `projectId=${PROJECT_FAVOURITE}`, { limitToBrand: true }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'projectNotAllowed' });
    const noBrandProject = makeProjectItems().filter((i) => i.domain !== 'example-bank.com');
    await expect(execute('filters', '', { limitToBrand: true, upstreamOptions: { projectItems: noBrandProject } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'seoNotAvailable' });
  });

  it('reads the per-project blocks when the project is named, even when it is the default one', async () => {
    const { result, resolved, upstream } = await execute('filters', `projectId=${PROJECT_FAVOURITE}`);
    expect(resolved.project.id).to.equal(PROJECT_FAVOURITE);
    expect(resolved.projectDefaulted).to.equal(false);
    expect(result.blocks.benchmarks).to.deep.equal([{ domain: 'competitor-b.com' }, { domain: 'northwind-markets.com/business-banking' }]);
    expect(result.blocks.segments).to.deep.equal([{ segmentId: '30000000-0000-4000-8000-000000000001', name: 'Business pages' }]);
    expect(calledIds(upstream)).to.deep.equal([IDS.TAG_FILTER]);
  });

  it('returns the benchmarks (slash stripped), tags and segments of an explicit project and target', async () => {
    const { result, upstream } = await execute('filters', `${BRAND_PROJECT}&targetId=20000000-0000-4000-8000-000000000002`);
    expect(result.blocks.tags).to.deep.equal([{ tag: 'loans', keywordCount: 54 }, { tag: 'loans__business', keywordCount: 20 }]);
    const benchmarks = upstream.metadataCalls().find((c) => c.pathname.endsWith('/benchmarks'));
    expect(benchmarks.pathname).to.include('/targets/20000000-0000-4000-8000-000000000002/');
    expect(bodyFor(upstream, IDS.TAG_FILTER)).to.deep.equal({ project_id: PROJECT_BRAND, target_id: '20000000-0000-4000-8000-000000000002' });
  });

  it('serves the SERP features and intents statically, with no element call for them (A9)', async () => {
    const { result, upstream } = await execute('filters', BRAND_PROJECT);
    expect(result.blocks.serpFeatures).to.deep.equal([
      { code: 'AIO', label: 'AI Overview' }, { code: 'GEO', label: 'Local pack' }, { code: 'HOT', label: 'Hotels' },
    ]);
    expect(result.blocks.intents).to.deep.equal(['informational', 'navigational', 'commercial', 'transactional']);
    expect(calledIds(upstream)).to.deep.equal([IDS.TAG_FILTER]);
  });

  it('answers 404 seoNotAvailable on a workspace with no selectable project', async () => {
    await expect(execute('filters', '', { upstreamOptions: { projectItems: [] } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'seoNotAvailable' });
    await expect(execute('filters', '', { upstreamOptions: { projectItems: [makeProjectItems()[1], makeProjectItems()[3]] } }))
      .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'seoNotAvailable' });
  });

  it('answers a project with no live target without a targetNotInProject: its targets are empty and its target blocks null', async () => {
    const { result, upstream } = await execute('filters', BRAND_PROJECT, {
      upstreamOptions: { targets: { ...TARGETS, [PROJECT_BRAND]: [] } },
    });
    expect(result.errors).to.deep.equal([]);
    expect(result.blocks.projects.find((p) => p.projectId === PROJECT_BRAND).targets).to.deep.equal([]);
    expect(result.blocks).to.deep.include({ benchmarks: null, tags: null });
    expect(result.blocks.segments).to.have.length(1);
    expect(upstream.elementCalls()).to.deep.equal([]);
  });

  it('answers the overview of a workspace whose default project has no live target, without a targetNotInProject', async () => {
    const { result } = await execute('filters', '', {
      upstreamOptions: { targets: { ...TARGETS, [PROJECT_FAVOURITE]: [] } },
    });
    expect(result.blocks.projects).to.have.length(3);
    expect(result.blocks.projects[0].targets).to.deep.equal([]);
    expect(result.blocks).to.deep.include({ benchmarks: null, tags: null, segments: null });
  });

  it('reports a failed block as partial and keeps the others', async () => {
    const { result } = await execute('filters', BRAND_PROJECT, {
      upstreamOptions: { elements: { [IDS.TAG_FILTER]: httpError(500) } },
    });
    expect(result.blocks.tags).to.equal(null);
    expect(result.blocks.projects).to.have.length(3);
    expect(result.errors).to.deep.equal([{
      block: 'tags', code: 'upstreamError', status: 500, message: 'The data source request failed',
    }]);
  });

  it('fails the operation when the addressed project\'s targets cannot be read (there is no scope without them)', async () => {
    await expect(execute('filters', BRAND_PROJECT, {
      upstreamOptions: { targets: { [PROJECT_FAVOURITE]: TARGETS[PROJECT_FAVOURITE] } },
    })).to.be.rejected;
  });

  it('does not need the targets of the other projects: only the addressed project\'s are read', async () => {
    const { result, upstream } = await execute('filters', BRAND_PROJECT, {
      upstreamOptions: { targets: { [PROJECT_BRAND]: TARGETS[PROJECT_BRAND] } },
    });
    expect(result.errors).to.deep.equal([]);
    expect(result.blocks.projects).to.have.length(3);
    expect(upstream.metadataCalls().some((c) => c.pathname.includes(`/projects/${PROJECT_FAVOURITE}/targets`))).to.equal(false);
  });

  it('stays partial (not an error) while at least one block is served', async () => {
    const { result } = await execute('filters', BRAND_PROJECT, {
      upstreamOptions: { elements: { [IDS.TAG_FILTER]: httpError(500) } },
    });
    expect(result.errors.map((e) => e.block)).to.deep.equal(['tags']);
    expect(result.blocks.projects).to.have.length(3);
    expect(result.blocks.benchmarks).to.have.length(2);
  });

  it('is not date-bound: it reads no dates and reports no effective window', async () => {
    const { result } = await execute('filters', `${BRAND_PROJECT}&${DATES}`);
    expect(result.effective).to.equal(null);
    expect(result.granularity).to.equal(null);
  });
});

describe('seo operations: portfolio', () => {
  const lineFor = (value) => lines([
    { x: '2026-10-12T00:00:00Z', y: value, legend: TARGET_LABEL },
    { x: '2026-10-13T00:00:00Z', y: value + 1, legend: TARGET_LABEL },
    { x: '2026-10-14T00:00:00Z', y: 0, legend: TARGET_LABEL },
  ]);

  describe('snapshot view', () => {
    it('is workspace-wide by default: the three Dashboard tables, end_date only, no project', async () => {
      const { result, upstream } = await execute('portfolio', DATES);
      expect(calledIds(upstream)).to.deep.equal([IDS.DASHBOARD_SOV_TABLE, IDS.DASHBOARD_TRAFFIC_TABLE, IDS.DASHBOARD_POSITION_TABLE].sort());
      upstream.elementCalls().forEach((call) => {
        expect(call.body).to.deep.equal({ filters: { typed_simple: { end_date: { type: 'date', val: '2026-10-13' } } } });
      });
      expect(result.blocks.trend).to.equal(null);
      expect(result.blocks.snapshot.shareOfVoice[0]).to.deep.equal({
        projectId: PROJECT_BRAND,
        projectTitle: 'Example Bank Business',
        domain: 'example-bank.com',
        targetId: TARGET_DESKTOP,
        target: 'desktop__google__United Kingdom__English/en',
        current: 10.5,
        d3: 1.1,
        d14: 2.2,
        d30: 3.3,
      });
      expect(result.blocks.snapshot.traffic[0]).to.include({ current: 1790.09, d365: 7.7 });
      expect(result.blocks.snapshot.averagePosition[0]).to.include({ current: 14.7, d60: 4.4 });
      expect(result.effective).to.equal(null);
      expect(result.granularity).to.equal(null);
    });

    it('has no default project and no brand filter: it carries projects that do not match the brand', async () => {
      const { result, resolved } = await execute('portfolio', DATES);
      expect(resolved.project).to.equal(null);
      expect(resolved.projectDefaulted).to.equal(false);
      const rows = [dashboardTableRow({ project_id: PROJECT_FAVOURITE, domain: 'competitor-a.com' }), dashboardTableRow()];
      const again = await execute('portfolio', DATES, { upstreamOptions: { elements: { [IDS.DASHBOARD_SOV_TABLE]: table(rows) } } });
      expect(again.result.blocks.snapshot.shareOfVoice.map((r) => r.projectId)).to.have.members([PROJECT_FAVOURITE, PROJECT_BRAND]);
      expect(result.blocks.snapshot.shareOfVoice).to.have.length(1);
    });

    it('drops rows of projects that are not selectable in the workspace', async () => {
      const rows = [dashboardTableRow(), dashboardTableRow({ project_id: '10000000-0000-4000-8000-0000000000ff' })];
      const { result } = await execute('portfolio', DATES, { upstreamOptions: { elements: { [IDS.DASHBOARD_SOV_TABLE]: table(rows) } } });
      expect(result.blocks.snapshot.shareOfVoice.map((r) => r.projectId)).to.deep.equal([PROJECT_BRAND]);
    });

    it('limits the snapshot rows to the brand\'s projects on a shared workspace, also when no projectId is given', async () => {
      const rows = [dashboardTableRow({ project_id: PROJECT_FAVOURITE, domain: 'competitor-a.com' }), dashboardTableRow()];
      const elements = { [IDS.DASHBOARD_SOV_TABLE]: table(rows) };
      const shared = await execute('portfolio', DATES, { limitToBrand: true, upstreamOptions: { elements } });
      expect(shared.result.blocks.snapshot.shareOfVoice.map((r) => r.projectId)).to.deep.equal([PROJECT_BRAND]);
      const own = await execute('portfolio', DATES, { upstreamOptions: { elements } });
      expect(own.result.blocks.snapshot.shareOfVoice.map((r) => r.projectId)).to.have.members([PROJECT_FAVOURITE, PROJECT_BRAND]);
    });

    it('requests the brand\'s own workspace once per metric, workspace-wide, however many projects are selectable', async () => {
      const { upstream, resolved } = await execute('portfolio', DATES);
      expect(resolved.selectable.length).to.be.greaterThan(1);
      expect(resolved.projectsLimitedToBrand).to.equal(false);
      expect(upstream.elementCalls()).to.have.length(3);
      upstream.elementCalls().forEach((call) => expect(call.body).to.not.have.property('project_id'));
    });

    it('answers 404 projectNotAllowed for another brand\'s project of a shared workspace', async () => {
      await expect(execute('portfolio', `${DATES}&projectId=${PROJECT_FAVOURITE}`, { limitToBrand: true }))
        .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'projectNotAllowed' });
    });

    it('sorts the snapshot rows deterministically (title, project id, target, target id), a missing value last', async () => {
      const rows = [
        dashboardTableRow({ project_name: 'Zeta', project_id: PROJECT_BRAND }),
        dashboardTableRow({
          project_name: 'Alpha', project_id: PROJECT_BRAND, target: 'phone__google', target_id: '',
        }),
        dashboardTableRow({
          project_name: 'Alpha', project_id: PROJECT_BRAND, target: 'desktop__google', target_id: TARGET_DESKTOP,
        }),
        dashboardTableRow({ project_name: null, project_id: PROJECT_BRAND }),
      ];
      const { result } = await execute('portfolio', DATES, { upstreamOptions: { elements: { [IDS.DASHBOARD_SOV_TABLE]: table(rows) } } });
      expect(result.blocks.snapshot.shareOfVoice.map((r) => [r.projectTitle, r.target])).to.deep.equal([
        ['Alpha', 'desktop__google'], ['Alpha', 'phone__google'], ['Zeta', rows[0].target], [null, rows[3].target],
      ]);
      const reversed = await execute('portfolio', DATES, { upstreamOptions: { elements: { [IDS.DASHBOARD_SOV_TABLE]: table([...rows].reverse()) } } });
      expect(reversed.result.blocks.snapshot.shareOfVoice).to.deep.equal(result.blocks.snapshot.shareOfVoice);
    });

    it('narrows with the top-level project_id when a project is given (G17)', async () => {
      const { upstream, resolved } = await execute('portfolio', `${DATES}&${BRAND_PROJECT}`);
      expect(resolved.project.id).to.equal(PROJECT_BRAND);
      upstream.elementCalls().forEach((call) => expect(call.body.project_id).to.equal(PROJECT_BRAND));
    });

    it('calls only the requested metrics and leaves the others null', async () => {
      const { result, upstream } = await execute('portfolio', `${DATES}&metrics=traffic`);
      expect(calledIds(upstream)).to.deep.equal([IDS.DASHBOARD_TRAFFIC_TABLE]);
      expect(result.blocks.snapshot.shareOfVoice).to.equal(null);
      expect(result.blocks.snapshot.averagePosition).to.equal(null);
      expect(result.blocks.snapshot.traffic).to.have.length(1);
    });

    it('answers 404 seoNotAvailable, like every other operation, on a workspace with no selectable project', async () => {
      for (const projectItems of [[], [makeProjectItems()[1]], [makeProjectItems()[3]]]) {
        for (const query of [DATES, `${DATES}&view=trend`]) {
          // eslint-disable-next-line no-await-in-loop
          await expect(execute('portfolio', query, { upstreamOptions: { projectItems } }))
            .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'seoNotAvailable' });
        }
      }
    });

    it('rejects a project that is not selectable with 404 projectNotAllowed', async () => {
      await expect(execute('portfolio', `${DATES}&projectId=10000000-0000-4000-8000-000000000003`))
        .to.be.rejectedWith(SeoError).and.eventually.include({ status: 404, code: 'projectNotAllowed' });
    });
  });

  describe('snapshot view on a workspace shared with other brands: the tables are requested per selectable project, never filtered', () => {
    const FOREIGN_ID = '10000000-0000-4000-8000-0000000000f1';
    const idOf = (n) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
    const onBrand = (id, title) => projectItem(id, title, 'example-bank.com');
    const elsewhere = (id, title) => projectItem(id, title, 'competitor-a.com');
    const rowOf = (id, title, overrides = {}) => dashboardTableRow({
      project_id: id, project_name: title, ...overrides,
    });
    /** The SOV table answers per `project_id`; a workspace-wide call would get `everything` (the leak). */
    const answering = (byProject, everything) => (body) => table(
      body.project_id === undefined ? everything : (byProject[body.project_id] ?? []),
    );
    const snapshot = (items, byProject, everything, {
      query = '', metrics = 'shareOfVoice', upstreamOptions = {}, elements,
    } = {}) => execute(
      'portfolio',
      `${DATES}&metrics=${metrics}${query}`,
      {
        limitToBrand: true,
        upstreamOptions: {
          projectItems: items,
          elements: elements ?? { [IDS.DASHBOARD_SOV_TABLE]: answering(byProject, everything) },
          ...upstreamOptions,
        },
      },
    );
    const requested = (upstream, id = IDS.DASHBOARD_SOV_TABLE) => upstream.elementCalls()
      .filter((c) => c.elementId === id).map((c) => c.body.project_id);

    it('requests every metric\'s table once per selectable project with the top-level project_id, and never workspace-wide', async () => {
      const second = idOf(20);
      const items = [onBrand(PROJECT_BRAND, 'Acme'), elsewhere(FOREIGN_ID, 'Elsewhere'), onBrand(second, 'Acme Two')];
      const { result, upstream, resolved } = await execute('portfolio', DATES, { limitToBrand: true, upstreamOptions: { projectItems: items } });
      expect(resolved.projectsLimitedToBrand).to.equal(true);
      [IDS.DASHBOARD_SOV_TABLE, IDS.DASHBOARD_TRAFFIC_TABLE, IDS.DASHBOARD_POSITION_TABLE].forEach((id) => {
        const calls = upstream.elementCalls().filter((c) => c.elementId === id);
        expect(calls.map((c) => c.body.project_id), id).to.have.members([PROJECT_BRAND, second]);
        calls.forEach((call) => expect(call.body, id).to.deep.equal({
          project_id: call.body.project_id,
          filters: { typed_simple: { end_date: { type: 'date', val: '2026-10-13' } } },
        }));
      });
      expect(upstream.elementCalls()).to.have.length(6);
      expect(upstream.elementCalls().filter((c) => c.body.project_id === undefined)).to.deep.equal([]);
      expect(result.errors).to.deep.equal([]);
    });

    it('never makes a workspace-wide table call, even when another brand\'s rows are all the workspace has', async () => {
      const { result, upstream } = await snapshot(
        [onBrand(PROJECT_BRAND, 'Acme')],
        { [PROJECT_BRAND]: [rowOf(PROJECT_BRAND, 'Acme', { metric_today: 1 })] },
        [rowOf(PROJECT_BRAND, 'Acme', { metric_today: 1 }), rowOf(FOREIGN_ID, 'Elsewhere', { metric_today: 1000, domain: 'competitor-a.com' })],
      );
      expect(requested(upstream)).to.deep.equal([PROJECT_BRAND]);
      expect(result.blocks.snapshot.shareOfVoice.map((r) => [r.projectId, r.current])).to.deep.equal([[PROJECT_BRAND, 1]]);
    });

    it('does not request another brand\'s project, whatever its title', async () => {
      const items = [elsewhere(FOREIGN_ID, 'Acme'), onBrand(PROJECT_BRAND, 'Acme')];
      const { result, upstream } = await snapshot(
        items,
        { [PROJECT_BRAND]: [rowOf(PROJECT_BRAND, 'Acme', { metric_today: 1 })], [FOREIGN_ID]: [rowOf(FOREIGN_ID, 'Acme', { metric_today: 1000 })] },
        [],
      );
      expect(requested(upstream)).to.deep.equal([PROJECT_BRAND]);
      expect(result.blocks.snapshot.shareOfVoice.map((r) => r.current)).to.deep.equal([1]);
    });

    it('drops a row that is not of the project its call asked for, so an upstream that ignored project_id cannot widen the answer or duplicate rows', async () => {
      const second = idOf(20);
      const items = [onBrand(PROJECT_BRAND, 'Acme'), onBrand(second, 'Acme Two')];
      const everything = [
        rowOf(PROJECT_BRAND, 'Acme', { metric_today: 1 }),
        rowOf(second, 'Acme Two', { metric_today: 2 }),
        rowOf(FOREIGN_ID, 'Elsewhere', { metric_today: 1000, domain: 'competitor-a.com' }),
      ];
      const { result, upstream } = await snapshot(items, {}, [], { elements: { [IDS.DASHBOARD_SOV_TABLE]: table(everything) } });
      expect(requested(upstream)).to.have.members([PROJECT_BRAND, second]);
      expect(result.blocks.snapshot.shareOfVoice.map((r) => [r.projectId, r.current])).to.deep.equal([[PROJECT_BRAND, 1], [second, 2]]);
    });

    it('matches the project of a row whatever the case of its id', async () => {
      const lettered = '10000000-0000-4000-8000-0000000000ab';
      const { result } = await snapshot(
        [onBrand(lettered, 'Acme')],
        { [lettered]: [rowOf(lettered.toUpperCase(), 'Acme')] },
        [],
      );
      expect(result.blocks.snapshot.shareOfVoice).to.have.length(1);
    });

    it('merges the rows of several selectable projects in one deterministic order, whatever the order they answer in', async () => {
      const second = idOf(20);
      const items = [onBrand(PROJECT_BRAND, 'Zeta'), onBrand(second, 'Alpha')];
      const byProject = { [PROJECT_BRAND]: [rowOf(PROJECT_BRAND, 'Zeta')], [second]: [rowOf(second, 'Alpha')] };
      const { result } = await snapshot(items, byProject, []);
      expect(result.blocks.snapshot.shareOfVoice.map((r) => r.projectTitle)).to.deep.equal(['Alpha', 'Zeta']);
      const reversed = await snapshot([...items].reverse(), byProject, []);
      expect(reversed.result.blocks.snapshot.shareOfVoice).to.deep.equal(result.blocks.snapshot.shareOfVoice);
    });

    it('reads only the projects of a truncated list: a project beyond the page cap is neither requested nor credited', async () => {
      // pageSize 1 with 21 projects: the walk stops at the 20-page cap with the last one unread.
      const items = [
        onBrand(PROJECT_BRAND, 'Acme'),
        ...Array.from({ length: 19 }, (_, i) => elsewhere(idOf(i + 30), `Filler ${i}`)),
        onBrand(idOf(70), 'Acme Beyond The Cap'),
      ];
      const { result, resolved, upstream } = await snapshot(
        items,
        { [PROJECT_BRAND]: [rowOf(PROJECT_BRAND, 'Acme', { metric_today: 1 })], [idOf(70)]: [rowOf(idOf(70), 'Beyond', { metric_today: 77 })] },
        [],
        { upstreamOptions: { pageSize: 1 } },
      );
      expect(resolved.projectsTruncated).to.equal(true);
      expect(requested(upstream)).to.deep.equal([PROJECT_BRAND]);
      expect(result.blocks.snapshot.shareOfVoice.map((r) => r.current)).to.deep.equal([1]);
    });

    it('narrows to the requested project only, as a single call', async () => {
      const { result, upstream } = await snapshot(
        [onBrand(PROJECT_BRAND, 'Acme'), onBrand(idOf(20), 'Acme Two')],
        { [PROJECT_BRAND]: [rowOf(PROJECT_BRAND, 'Acme', { metric_today: 3 })] },
        [],
        { query: `&${BRAND_PROJECT}` },
      );
      expect(requested(upstream)).to.deep.equal([PROJECT_BRAND]);
      expect(result.blocks.snapshot.shareOfVoice.map((r) => r.current)).to.deep.equal([3]);
      expect(result.errors).to.deep.equal([]);
    });

    it('answers a project with no rows with an empty block, not an error', async () => {
      const { result } = await snapshot([onBrand(PROJECT_BRAND, 'Acme')], {}, []);
      expect(result.blocks.snapshot.shareOfVoice).to.deep.equal([]);
      expect(result.errors).to.deep.equal([]);
    });

    describe('the cap on the projects requested', () => {
      const MANY = Array.from({ length: 12 }, (_, i) => onBrand(idOf(i + 1), `Brand Market ${String(i + 1).padStart(2, '0')}`));
      const byProject = Object.fromEntries(MANY.map((p) => [p.id, [rowOf(p.id, p.title)]]));

      it('requests the first 10 selectable projects in upstream order and says so with an errors[] entry', async () => {
        const { result, upstream } = await snapshot(MANY, byProject, []);
        expect(requested(upstream)).to.have.members(MANY.slice(0, 10).map((p) => p.id));
        expect(requested(upstream)).to.have.length(10);
        expect(result.blocks.snapshot.shareOfVoice.map((r) => r.projectTitle)).to.deep.equal(MANY.slice(0, 10).map((p) => p.title));
        expect(result.errors).to.deep.equal([{
          block: 'snapshot.projects',
          code: 'projectsCapped',
          status: null,
          message: 'The snapshot covers only the first 10 projects of the brand; pass projectId to read the others',
        }]);
      });

      it('caps every metric the same way', async () => {
        const { upstream } = await snapshot(MANY, {}, [], { metrics: 'shareOfVoice&metrics=traffic&metrics=averagePosition', elements: {} });
        [IDS.DASHBOARD_SOV_TABLE, IDS.DASHBOARD_TRAFFIC_TABLE, IDS.DASHBOARD_POSITION_TABLE].forEach((id) => {
          expect(requested(upstream, id), id).to.have.members(MANY.slice(0, 10).map((p) => p.id));
        });
        expect(upstream.elementCalls()).to.have.length(30);
      });

      it('counts only SELECTABLE projects toward the cap (another brand\'s projects, in between, do not use it up)', async () => {
        const mixed = [elsewhere(FOREIGN_ID, 'Elsewhere'), ...MANY.slice(0, 10)];
        const { result, upstream } = await snapshot(mixed, byProject, []);
        expect(requested(upstream)).to.have.length(10);
        expect(requested(upstream)).to.not.include(FOREIGN_ID);
        expect(result.errors).to.deep.equal([]);
      });

      it('adds no entry when the brand has exactly 10 selectable projects', async () => {
        const { result, upstream } = await snapshot(MANY.slice(0, 10), byProject, []);
        expect(requested(upstream)).to.have.length(10);
        expect(result.errors).to.deep.equal([]);
      });

      it('does not cap a request that names a project', async () => {
        const { result, upstream } = await snapshot(MANY, byProject, [], { query: `&projectId=${MANY[11].id}` });
        expect(requested(upstream)).to.deep.equal([MANY[11].id]);
        expect(result.errors).to.deep.equal([]);
      });

      it('keeps the note out of the response when every leg failed (the operation fails instead)', async () => {
        await expect(snapshot(MANY, {}, [], { elements: { [IDS.DASHBOARD_SOV_TABLE]: httpError(500) } }))
          .to.be.rejectedWith(SeoError).and.eventually.include({ code: 'upstreamError' });
      });
    });

    it('fails a metric\'s block when the table of one of its projects cannot be read, never returning a block that silently misses a project', async () => {
      const second = idOf(20);
      const items = [onBrand(PROJECT_BRAND, 'Acme'), onBrand(second, 'Acme Two')];
      const trafficFor = (body) => (body.project_id === second ? httpError(500) : table([rowOf(PROJECT_BRAND, 'Acme')]));
      const { result, upstream } = await snapshot(items, {}, [], {
        metrics: 'shareOfVoice&metrics=traffic',
        elements: {
          [IDS.DASHBOARD_SOV_TABLE]: answering({ [PROJECT_BRAND]: [rowOf(PROJECT_BRAND, 'Acme')], [second]: [rowOf(second, 'Acme Two')] }, []),
          [IDS.DASHBOARD_TRAFFIC_TABLE]: trafficFor,
        },
      });
      expect(result.blocks.snapshot.shareOfVoice).to.have.length(2);
      expect(result.blocks.snapshot.traffic).to.equal(null);
      expect(result.errors.map((e) => [e.block, e.code, e.status])).to.deep.equal([['snapshot.traffic', 'upstreamError', 500]]);
      expect(requested(upstream, IDS.DASHBOARD_TRAFFIC_TABLE)).to.have.members([PROJECT_BRAND, second]);
    });

    it('fails the operation when every metric\'s block failed', async () => {
      const failing = { [IDS.DASHBOARD_SOV_TABLE]: httpError(502), [IDS.DASHBOARD_TRAFFIC_TABLE]: httpError(502), [IDS.DASHBOARD_POSITION_TABLE]: httpError(502) };
      await expect(execute('portfolio', DATES, { limitToBrand: true, upstreamOptions: { elements: failing } }))
        .to.be.rejectedWith(SeoError).and.eventually.include({ code: 'upstreamError' });
    });
  });

  describe('trend view', () => {
    const elements = {
      [IDS.DASHBOARD_SOV_LINE]: lineFor(10),
      [IDS.DASHBOARD_TRAFFIC_LINE]: lineFor(1700),
      [IDS.DASHBOARD_POSITION_LINE]: lineFor(14),
    };

    it('requests the lines daily with both dates, drops zero-filled points and maps legends to targets', async () => {
      const { result, upstream } = await execute('portfolio', `${DATES}&view=trend&granularity=month`, { upstreamOptions: { elements } });
      [IDS.DASHBOARD_SOV_LINE, IDS.DASHBOARD_TRAFFIC_LINE, IDS.DASHBOARD_POSITION_LINE].forEach((id) => {
        expect(bodyFor(upstream, id)).to.deep.equal({
          auto_bucketing: 'date',
          filters: { typed_simple: { start_date: { type: 'date', val: '2026-09-15' }, end_date: { type: 'date', val: '2026-10-13' } } },
        });
      });
      expect(result.blocks.snapshot).to.equal(null);
      expect(result.blocks.trend.shareOfVoice).to.deep.equal([
        {
          targetId: TARGET_DESKTOP, label: TARGET_LABEL, date: '2026-10-12', value: 10,
        },
        {
          targetId: TARGET_DESKTOP, label: TARGET_LABEL, date: '2026-10-13', value: 11,
        },
      ]);
      expect(result.blocks.trend.traffic).to.have.length(2);
      expect(result.granularity).to.equal('date');
      expect(result.effective).to.deep.equal({ start: '2026-10-12', end: '2026-10-13' });
    });

    it('fetches the workspace-wide Target filter once for all metrics (A2)', async () => {
      const { upstream } = await execute('portfolio', `${DATES}&view=trend`, { upstreamOptions: { elements } });
      const filterCalls = upstream.elementCalls().filter((c) => c.elementId === IDS.TARGET_FILTER);
      expect(filterCalls).to.have.length(1);
      expect(filterCalls[0].body).to.deep.equal({});
    });

    it('keeps the Target filter workspace-wide even when the lines are narrowed to a project', async () => {
      const { upstream } = await execute('portfolio', `${DATES}&view=trend&${BRAND_PROJECT}`, { upstreamOptions: { elements } });
      expect(upstream.elementCalls().find((c) => c.elementId === IDS.TARGET_FILTER).body).to.deep.equal({});
      expect(bodyFor(upstream, IDS.DASHBOARD_SOV_LINE).project_id).to.equal(PROJECT_BRAND);
    });

    it('leaves the target id null for a legend that no target (or several) carries', async () => {
      const filter = filterValues([
        { label: TARGET_LABEL, value: TARGET_DESKTOP },
        { label: TARGET_LABEL, value: TARGET_OTHER },
      ]);
      const { result } = await execute('portfolio', `${DATES}&view=trend&metrics=shareOfVoice`, {
        upstreamOptions: { elements: { ...elements, [IDS.TARGET_FILTER]: filter } },
      });
      expect(result.blocks.trend.shareOfVoice.map((p) => p.targetId)).to.deep.equal([null, null]);
    });

    describe('selectable projects only', () => {
      const legend = (title, device = 'desktop') => `${title}-United Kingdom-${device}-English/en`;
      const point = (title, y, device) => ({ x: '2026-10-13T00:00:00Z', y: y ?? 5, legend: legend(title, device) });
      const filter = filterValues([
        { label: TARGET_LABEL, value: TARGET_DESKTOP },
        { label: legend('Empty Shell'), value: '20000000-0000-4000-8000-0000000000e1' },
      ]);
      const withLegends = (points) => ({
        [IDS.DASHBOARD_SOV_LINE]: lines(points),
        [IDS.DASHBOARD_TRAFFIC_LINE]: lines(points),
        [IDS.DASHBOARD_POSITION_LINE]: lines(points),
        [IDS.TARGET_FILTER]: filter,
      });
      const run = (points, items = makeProjectItems()) => execute('portfolio', `${DATES}&view=trend&metrics=shareOfVoice`, {
        upstreamOptions: { projectItems: items, elements: withLegends(points) },
      });

      it('drops a series of a project that is not selectable (an empty shell, an unpublished draft)', async () => {
        const { result } = await run([
          point('Example Bank Business'),
          point('Empty Shell'),
          point('Unpublished Draft', 7, 'phone'),
          point('Northwind Markets', 3),
        ]);
        expect(result.blocks.trend.shareOfVoice.map((p) => p.label)).to.deep.equal([
          legend('Example Bank Business'), legend('Northwind Markets'),
        ]);
      });

      it('attributes a legend to the project with the LONGEST title that prefixes it', async () => {
        const items = [
          projectItem(PROJECT_EMPTY, 'Example', 'example.test', { keywords: 0, targets: 0 }),
          projectItem(PROJECT_BRAND, 'Example Bank Business', 'example-bank.com', { keywords: 120, targets: 1 }),
          projectItem(PROJECT_DRAFT, 'Example Bank', 'example-bank.test', { status: 'unpublished' }),
        ];
        const { result } = await run([point('Example Bank Business'), point('Example Bank'), point('Example')], items);
        expect(result.blocks.trend.shareOfVoice.map((p) => p.label)).to.deep.equal([legend('Example Bank Business')]);
      });

      it('keeps a series no project claims, with a null target id, rather than losing data to a legend format it does not know', async () => {
        const { result } = await run([point('Mystery Co'), { x: '2026-10-13T00:00:00Z', y: 2, legend: 'no-separator' }]);
        expect(result.blocks.trend.shareOfVoice).to.have.length(2);
        expect(result.blocks.trend.shareOfVoice.every((p) => p.targetId === null)).to.equal(true);
      });

      it('keeps a series no project claims on the brand\'s own workspace; a shared workspace never reads a workspace-wide answer', async () => {
        const points = [point('Example Bank Business'), point('Mystery Co'), point('Northwind Markets', 3)];
        const own = await run(points);
        expect(own.result.blocks.trend.shareOfVoice.map((p) => p.label)).to.have.members([legend('Example Bank Business'), legend('Mystery Co'), legend('Northwind Markets')]);
        expect(own.upstream.elementCalls().filter((c) => c.elementId === IDS.DASHBOARD_SOV_LINE).map((c) => c.body.project_id)).to.deep.equal([undefined]);
        const shared = await execute('portfolio', `${DATES}&view=trend&metrics=shareOfVoice`, {
          limitToBrand: true, upstreamOptions: { projectItems: makeProjectItems(), elements: withLegends(points) },
        });
        expect(shared.upstream.elementCalls().filter((c) => c.elementId === IDS.DASHBOARD_SOV_LINE).map((c) => c.body.project_id)).to.deep.equal([PROJECT_BRAND]);
      });

      it('computes the effective window from the series it keeps', async () => {
        const { result } = await run([
          { x: '2026-09-01T00:00:00Z', y: 5, legend: legend('Empty Shell') },
          point('Example Bank Business'),
        ]);
        expect(result.effective).to.deep.equal({ start: '2026-10-13', end: '2026-10-13' });
      });

      it('reuses the projects list of the scope resolution: no extra Users API call', async () => {
        const { upstream } = await run([point('Example Bank Business')]);
        expect(upstream.metadataCalls().filter((c) => c.pathname.endsWith('/projects'))).to.have.length(1);
      });

      it('ignores a project with no title when attributing legends', async () => {
        const items = makeProjectItems();
        items[1].title = null;
        const { result } = await run([point('Example Bank Business')], items);
        expect(result.blocks.trend.shareOfVoice).to.have.length(1);
      });
    });

    describe('a workspace shared with other brands: lines are requested per selectable project, never attributed by legend', () => {
      const legend = (title) => `${title}-United Kingdom-desktop-English/en`;
      const series = (title, y) => ({ x: '2026-10-13T00:00:00Z', y, legend: legend(title) });
      const FOREIGN_ID = '10000000-0000-4000-8000-0000000000f1';
      const idOf = (n) => `10000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;
      const onBrand = (id, title) => projectItem(id, title, 'example-bank.com');
      const elsewhere = (id, title) => projectItem(id, title, 'competitor-a.com');
      /** The SOV line answers per `project_id`; a workspace-wide call would get `everything` (the leak). */
      const answering = (byProject, everything) => (body) => lines(
        body.project_id === undefined ? everything : (byProject[body.project_id] ?? []),
      );
      const trend = (items, byProject, everything, { query = '', upstreamOptions = {} } = {}) => execute(
        'portfolio',
        `${DATES}&view=trend&metrics=shareOfVoice${query}`,
        {
          limitToBrand: true,
          upstreamOptions: { projectItems: items, elements: { [IDS.DASHBOARD_SOV_LINE]: answering(byProject, everything) }, ...upstreamOptions },
        },
      );
      const requested = (upstream) => upstream.elementCalls()
        .filter((c) => c.elementId === IDS.DASHBOARD_SOV_LINE).map((c) => c.body.project_id);

      it('requests every metric\'s lines once per selectable project with the top-level project_id, and never workspace-wide', async () => {
        const { result, upstream } = await execute('portfolio', `${DATES}&view=trend`, { limitToBrand: true, upstreamOptions: { elements } });
        [IDS.DASHBOARD_SOV_LINE, IDS.DASHBOARD_TRAFFIC_LINE, IDS.DASHBOARD_POSITION_LINE].forEach((id) => {
          const calls = upstream.elementCalls().filter((c) => c.elementId === id);
          expect(calls.map((c) => c.body.project_id), id).to.deep.equal([PROJECT_BRAND]);
          expect(calls[0].body, id).to.deep.equal({
            project_id: PROJECT_BRAND,
            auto_bucketing: 'date',
            filters: { typed_simple: { start_date: { type: 'date', val: '2026-09-15' }, end_date: { type: 'date', val: '2026-10-13' } } },
          });
        });
        expect(result.blocks.trend.shareOfVoice).to.have.length(2);
        expect(result.errors).to.deep.equal([]);
      });

      it('returns only the selectable project\'s series when another brand\'s project has the SAME title', async () => {
        const items = [elsewhere(FOREIGN_ID, 'Acme'), onBrand(PROJECT_BRAND, 'Acme')];
        const { result, upstream } = await trend(
          items,
          { [PROJECT_BRAND]: [series('Acme', 1)], [FOREIGN_ID]: [series('Acme', 1000)] },
          [series('Acme', 1), series('Acme', 1000)],
        );
        expect(result.blocks.trend.shareOfVoice.map((p) => p.value)).to.deep.equal([1]);
        expect(requested(upstream)).to.deep.equal([PROJECT_BRAND]);
      });

      it('returns only the selectable project\'s series on a title prefix collision ("Acme" vs "Acme-US"), whichever is selectable', async () => {
        const cases = [
          // the selectable title is the longer one: the other brand's legend `Acme-US-...` is prefixed by it
          [onBrand(PROJECT_BRAND, 'Acme-US'), elsewhere(FOREIGN_ID, 'Acme'), 'Acme-US-desktop-English/en'],
          // the selectable title is the shorter one: the other brand's project is longer and its legend begins with it
          [onBrand(PROJECT_BRAND, 'Acme'), elsewhere(FOREIGN_ID, 'Acme-US'), legend('Acme-US')],
        ];
        for (const [own, other, foreignLegend] of cases) {
          const mine = series(own.title, 1);
          const leak = { x: '2026-10-13T00:00:00Z', y: 1000, legend: foreignLegend };
          // eslint-disable-next-line no-await-in-loop
          const { result } = await trend([other, own], { [PROJECT_BRAND]: [mine], [FOREIGN_ID]: [leak] }, [mine, leak]);
          expect(result.blocks.trend.shareOfVoice.map((p) => p.value), own.title).to.deep.equal([1]);
        }
      });

      it('merges the series of several selectable projects in one deterministic order, whatever the order they answer in', async () => {
        const second = idOf(20);
        const items = [onBrand(PROJECT_BRAND, 'Zeta'), onBrand(second, 'Alpha')];
        const byProject = { [PROJECT_BRAND]: [series('Zeta', 1)], [second]: [series('Alpha', 2)] };
        const { result, upstream } = await trend(items, byProject, []);
        expect(requested(upstream)).to.have.members([PROJECT_BRAND, second]);
        expect(result.blocks.trend.shareOfVoice.map((p) => p.label)).to.deep.equal([legend('Alpha'), legend('Zeta')]);
      });

      it('reads only the projects of a truncated list: a project beyond the page cap is neither requested nor credited', async () => {
        // pageSize 1 with 21 projects: the walk stops at the 20-page cap with the last one unread.
        const items = [
          onBrand(PROJECT_BRAND, 'Acme'),
          ...Array.from({ length: 19 }, (_, i) => elsewhere(idOf(i + 30), `Filler ${i}`)),
          onBrand(idOf(70), 'Acme Beyond The Cap'),
        ];
        const { result, resolved, upstream } = await trend(
          items,
          { [PROJECT_BRAND]: [series('Acme', 1)], [idOf(70)]: [series('Acme Beyond The Cap', 77)] },
          [series('Acme', 1), series('Acme Beyond The Cap', 77)],
          { upstreamOptions: { pageSize: 1 } },
        );
        expect(resolved.projectsTruncated).to.equal(true);
        expect(requested(upstream)).to.deep.equal([PROJECT_BRAND]);
        expect(result.blocks.trend.shareOfVoice.map((p) => p.value)).to.deep.equal([1]);
      });

      it('narrows to the requested project only, keeping its series whatever its legend looks like', async () => {
        const { result, upstream } = await trend(
          [onBrand(PROJECT_BRAND, 'Acme'), onBrand(idOf(20), 'Acme Two')],
          { [PROJECT_BRAND]: [{ x: '2026-10-13T00:00:00Z', y: 3, legend: 'a legend with no known format' }] },
          [],
          { query: `&${BRAND_PROJECT}` },
        );
        expect(requested(upstream)).to.deep.equal([PROJECT_BRAND]);
        expect(result.blocks.trend.shareOfVoice.map((p) => p.value)).to.deep.equal([3]);
        expect(result.errors).to.deep.equal([]);
      });

      describe('the cap on the projects requested', () => {
        const MANY = Array.from({ length: 12 }, (_, i) => onBrand(idOf(i + 1), `Brand Market ${String(i + 1).padStart(2, '0')}`));
        const byProject = Object.fromEntries(MANY.map((p) => [p.id, [series(p.title, 1)]]));

        it('requests the first 10 selectable projects in upstream order and says so with an errors[] entry', async () => {
          const { result, upstream } = await trend(MANY, byProject, []);
          expect(requested(upstream)).to.have.members(MANY.slice(0, 10).map((p) => p.id));
          expect(requested(upstream)).to.have.length(10);
          expect(result.blocks.trend.shareOfVoice.map((p) => p.label)).to.deep.equal(MANY.slice(0, 10).map((p) => legend(p.title)));
          expect(result.errors).to.deep.equal([{
            block: 'trend.projects',
            code: 'projectsCapped',
            status: null,
            message: 'The trend covers only the first 10 projects of the brand; pass projectId to read the others',
          }]);
        });

        it('counts only SELECTABLE projects toward the cap (another brand\'s projects, in between, do not use it up)', async () => {
          const mixed = [elsewhere(FOREIGN_ID, 'Elsewhere'), ...MANY.slice(0, 10)];
          const { result, upstream } = await trend(mixed, byProject, []);
          expect(requested(upstream)).to.have.length(10);
          expect(result.errors).to.deep.equal([]);
        });

        it('adds no entry when the brand has exactly 10 selectable projects', async () => {
          const { result, upstream } = await trend(MANY.slice(0, 10), byProject, []);
          expect(requested(upstream)).to.have.length(10);
          expect(result.errors).to.deep.equal([]);
        });

        it('does not cap a request that names a project', async () => {
          const { result, upstream } = await trend(MANY, byProject, [], { query: `&projectId=${MANY[11].id}` });
          expect(requested(upstream)).to.deep.equal([MANY[11].id]);
          expect(result.errors).to.deep.equal([]);
        });

        it('keeps the note out of the response when every leg failed (the operation fails instead)', async () => {
          const failing = { [IDS.DASHBOARD_SOV_LINE]: httpError(500) };
          await expect(execute('portfolio', `${DATES}&view=trend&metrics=shareOfVoice`, {
            limitToBrand: true, upstreamOptions: { projectItems: MANY, elements: failing },
          })).to.be.rejectedWith(SeoError).and.eventually.include({ code: 'upstreamError' });
        });
      });

      it('fails a metric\'s block when the lines of one of its projects cannot be read, never returning a block that silently misses a project', async () => {
        const second = idOf(20);
        const items = [onBrand(PROJECT_BRAND, 'Acme'), onBrand(second, 'Acme Two')];
        const trafficFor = (body) => (body.project_id === second ? httpError(500) : lines([series('Acme', 1)]));
        const { result } = await execute('portfolio', `${DATES}&view=trend&metrics=shareOfVoice&metrics=traffic`, {
          limitToBrand: true,
          upstreamOptions: { projectItems: items, elements: { [IDS.DASHBOARD_SOV_LINE]: answering({ [PROJECT_BRAND]: [series('Acme', 1)], [second]: [series('Acme Two', 2)] }, []), [IDS.DASHBOARD_TRAFFIC_LINE]: trafficFor } },
        });
        expect(result.blocks.trend.shareOfVoice).to.have.length(2);
        expect(result.blocks.trend.traffic).to.equal(null);
        expect(result.errors.map((e) => [e.block, e.code, e.status])).to.deep.equal([['trend.traffic', 'upstreamError', 500]]);
      });

      it('does not list the workspace\'s projects a second time: it needs no legend attribution', async () => {
        const { upstream } = await trend([onBrand(PROJECT_BRAND, 'Acme')], { [PROJECT_BRAND]: [series('Acme', 1)] }, []);
        expect(upstream.metadataCalls().filter((c) => c.pathname.endsWith('/projects'))).to.have.length(1);
      });
    });

    it('reports one failed line as a partial result named after the view and metric', async () => {
      const { result } = await execute('portfolio', `${DATES}&view=trend`, {
        upstreamOptions: { elements: { ...elements, [IDS.DASHBOARD_TRAFFIC_LINE]: httpError(500) } },
      });
      expect(result.blocks.trend.traffic).to.equal(null);
      expect(result.blocks.trend.shareOfVoice).to.have.length(2);
      expect(result.errors.map((e) => e.block)).to.deep.equal(['trend.traffic']);
    });

    it('isolates a Target filter failure: the series are still returned with a null targetId and the failure is its own errors[] entry', async () => {
      const { result, log } = await execute('portfolio', `${DATES}&view=trend`, { upstreamOptions: { elements: { ...elements, [IDS.TARGET_FILTER]: httpError(500) } } });
      expect(result.blocks.trend.shareOfVoice).to.have.length(2);
      expect(result.blocks.trend.traffic).to.have.length(2);
      expect(result.blocks.trend.averagePosition).to.have.length(2);
      ['shareOfVoice', 'traffic', 'averagePosition'].forEach((metric) => {
        expect(result.blocks.trend[metric].every((point) => point.targetId === null), metric).to.equal(true);
      });
      expect(result.errors).to.deep.equal([{
        block: 'trend.targetIds', code: 'upstreamError', status: 500, message: 'The data source request failed',
      }]);
      expect(log.error).to.have.been.calledOnce;
    });

    it('isolates a Target filter that answers a shape it does not know the same way', async () => {
      const { result } = await execute('portfolio', `${DATES}&view=trend`, { upstreamOptions: { elements: { ...elements, [IDS.TARGET_FILTER]: '<html>maintenance</html>' } } });
      expect(result.blocks.trend.traffic).to.have.length(2);
      expect(result.errors.map((e) => [e.block, e.code])).to.deep.equal([['trend.targetIds', 'upstreamError']]);
    });

    it('still fails the operation when every metric line fails, whether or not the Target filter does', async () => {
      const failing = {
        ...elements, [IDS.DASHBOARD_SOV_LINE]: httpError(500), [IDS.DASHBOARD_TRAFFIC_LINE]: httpError(500), [IDS.DASHBOARD_POSITION_LINE]: httpError(500),
      };
      await expect(execute('portfolio', `${DATES}&view=trend`, { upstreamOptions: { elements: failing } }))
        .to.be.rejectedWith(SeoError).and.eventually.include({ code: 'upstreamError' });
      await expect(execute('portfolio', `${DATES}&view=trend`, { upstreamOptions: { elements: { ...failing, [IDS.TARGET_FILTER]: httpError(500) } } }))
        .to.be.rejectedWith(SeoError).and.eventually.include({ code: 'upstreamError' });
    });

    it('has no effective window when there are no points', async () => {
      const empty = lines([]);
      const { result } = await execute('portfolio', `${DATES}&view=trend`, {
        upstreamOptions: { elements: { [IDS.DASHBOARD_SOV_LINE]: empty, [IDS.DASHBOARD_TRAFFIC_LINE]: empty, [IDS.DASHBOARD_POSITION_LINE]: empty } },
      });
      expect(result.effective).to.equal(null);
    });
  });
});
