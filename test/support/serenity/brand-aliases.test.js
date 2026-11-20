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

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  collectAliasNames,
  syncBrandAliasesAcrossMarkets,
} from '../../../src/support/serenity/brand-aliases.js';
import { SerenityTransportError } from '../../../src/support/serenity/rest-transport.js';

use(chaiAsPromised);
use(sinonChai);

const WS = 'ws-1';

describe('brand-aliases helpers', () => {
  const sandbox = sinon.createSandbox();
  afterEach(() => sandbox.restore());

  describe('collectAliasNames', () => {
    it('ignores configuration regions and trims/de-dupes all valid names', () => {
      const aliases = [
        { name: 'Global', regions: [] }, // region-less → all markets
        { name: 'WW', regions: ['ww'] }, // worldwide → all markets
        { name: 'US only', regions: ['us'] },
        { name: 'DE only', regions: ['de'] },
        { name: ' Global ', regions: ['us'] }, // dup of Global (trim + case)
      ];
      expect(collectAliasNames(aliases)).to.deep.equal(['Global', 'WW', 'US only', 'DE only']);
    });

    it('treats bare string aliases as region-less (apply to every market)', () => {
      expect(collectAliasNames(['Acme', ' Acme ', 'DDG'])).to.deep.equal(['Acme', 'DDG']);
    });

    it('returns [] for non-array input', () => {
      expect(collectAliasNames(null)).to.deep.equal([]);
    });
  });

  describe('syncBrandAliasesAcrossMarkets', () => {
    function projectWith(id, country, { domain = 'brand.com', brandNames = ['Brand'] } = {}) {
      return {
        id,
        domain,
        settings: { ai: { country: { code: country }, brand_names: brandNames, brand_name_display: 'Brand' } },
      };
    }

    function makeTransport(projects, benchmarksByProject) {
      return {
        listProjects: sandbox.stub().resolves({ items: projects }),
        updateProject: sandbox.stub().resolves({}),
        listBenchmarks: sandbox.stub().callsFake((ws, pid) => Promise.resolve({
          aio_benchmarks: benchmarksByProject[pid] || [],
        })),
        updateBenchmark: sandbox.stub().resolves(null),
        publishProject: sandbox.stub().resolves({}),
      };
    }

    it('PATCHes brand_names and PUTs benchmark brand_aliases when drifted, then republishes', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      const aliases = [{ name: 'Acme', regions: [] }, { name: 'Acme Inc', regions: ['us'] }];

      const result = await syncBrandAliasesAcrossMarkets(transport, aliases, 'Brand', WS, undefined);

      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'p-us', {
        type: 'ai',
        brand_name_display: 'Brand',
        brand_names: ['Brand', 'Acme', 'Acme Inc'],
      });
      // Every name the project tracks, lowercased — the same set as brand_names
      // above. One spelling per alias, which is the only spelling we get to choose
      // (a later PUT cannot re-case an alias upstream already stores).
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'brand.com',
        primary_url: 'brand.com',
        brand_aliases: ['brand', 'acme', 'acme inc'],
      });
      // The benchmark diff reads the DRAFT view — writes act on the draft.
      expect(transport.listBenchmarks).to.have.been.calledWith(WS, 'p-us', { draft: true });
      expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'p-us');
      expect(result).to.deep.equal({
        markets: 1, projectsUpdated: 1, benchmarksUpdated: 1, rejected: [],
      });
    });

    it('keeps alias writes staged and reports publishPending on a competing publish', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us')],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      transport.publishProject.rejects(new SerenityTransportError(409, 'running'));
      transport.getPublishStatus = sandbox.stub().resolves({ status: 'running' });
      const error = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme' }],
        'Brand',
        WS,
        undefined,
        { publishSettle: { firstCheckMs: 0, intervalMs: 0, checks: 3 } },
      ).catch((e) => e);
      expect(error).to.include({ status: 409, code: 'publishPending' });
      expect(transport.updateProject).to.have.been.calledOnce;
      expect(transport.publishProject).to.have.been.calledOnce;
      const conflictProbeAndSettleChecks = 1 + 3;
      expect(transport.getPublishStatus).to.have.callCount(conflictProbeAndSettleChecks);
    });

    it('stages the second market even when the first publish conflicts', async () => {
      const projects = [projectWith('p-us', 'us'), projectWith('p-de', 'de')];
      const own = {
        id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
      };
      const transport = makeTransport(projects, { 'p-us': [own], 'p-de': [own] });
      transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
      transport.getPublishStatus = sandbox.stub().resolves({ status: 'running' });
      const error = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme' }],
        'Brand',
        WS,
        undefined,
        { publishSettle: { firstCheckMs: 0, intervalMs: 0, checks: 1 } },
      ).catch((e) => e);
      expect(error).to.include({ status: 409, code: 'publishPending' });
      expect(transport.updateProject.getCalls().map((call) => call.args[1])).to.deep.equal(['p-us', 'p-de']);
      expect(transport.publishProject.getCalls().map((call) => call.args[1])).to.deep.equal(['p-us', 'p-de']);
    });

    it('falls back to the project brand_name_display when no display name is passed, and logs a summary', async () => {
      const info = sandbox.stub();
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      // projectWith sets brand_name_display: 'Brand'; pass display = null so the
      // sync falls back to it.
      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        null,
        WS,
        { info, warn: () => {} },
      );

      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'p-us', {
        type: 'ai',
        brand_name_display: 'Brand',
        brand_names: ['Brand', 'Acme'],
      });
      expect(info).to.have.been.calledWithMatch(
        'brand-aliases: re-synced across markets',
        sinon.match({ workspaceId: WS, markets: 1 }),
      );
      expect(result.projectsUpdated).to.equal(1);
    });

    it('propagates region-tagged aliases onto a different market', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      const aliases = [{ name: 'DE Marke', regions: ['de'] }];

      const result = await syncBrandAliasesAcrossMarkets(transport, aliases, 'Brand', WS, undefined);

      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'p-us', {
        type: 'ai', brand_name_display: 'Brand', brand_names: ['Brand', 'DE Marke'],
      });
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand', domain: 'brand.com', primary_url: 'brand.com', brand_aliases: ['brand', 'de marke'],
      });
      expect(result.projectsUpdated).to.equal(1);
      expect(result.benchmarksUpdated).to.equal(1);
    });

    it('is a no-op when neither brand_names nor benchmark aliases drift', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Acme'] })],
        {
          // Already carries every alias the sync wants (spelling is upstream's to
          // keep), so there is nothing to add.
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: ['Acme', 'brand'],
          }],
        },
      );
      const aliases = [{ name: 'Acme', regions: [] }];

      const result = await syncBrandAliasesAcrossMarkets(transport, aliases, 'Brand', WS, undefined);

      expect(transport.updateProject).to.not.have.been.called;
      expect(transport.updateBenchmark).to.not.have.been.called;
      expect(transport.publishProject).to.not.have.been.called;
      expect(result).to.deep.equal({
        markets: 1, projectsUpdated: 0, benchmarksUpdated: 0, rejected: [],
      });
    });

    it('captures rejected_brand_aliases from the own-brand benchmark', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      // After the PUT, the re-read surfaces the rejected alias.
      transport.listBenchmarks.onSecondCall().resolves({
        aio_benchmarks: [{
          id: 'own',
          main_brand: true,
          domain: 'brand.com',
          brand_name: 'Brand',
          rejected_brand_aliases: ['bogus'],
        }],
      });
      const aliases = [{ name: 'Acme', regions: [] }, { name: 'bogus', regions: [] }];

      const result = await syncBrandAliasesAcrossMarkets(transport, aliases, 'Brand', WS, undefined);

      expect(result.rejected).to.deep.equal([
        {
          projectId: 'p-us', market: 'us', name: 'Brand', domain: 'brand.com', aliases: ['bogus'],
        },
      ]);
    });

    it('matches the own-brand benchmark by domain when no main_brand flag is set', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'bench-x', main_brand: false, domain: 'www.brand.com', brand_aliases: [],
          }],
        },
      );
      const aliases = [{ name: 'Acme', regions: [] }];

      await syncBrandAliasesAcrossMarkets(transport, aliases, 'Brand', WS, undefined);

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'bench-x');
    });

    it('omits brand_name_display and skips the benchmark when there is no display and no own benchmark', async () => {
      const transport = makeTransport(
        // Raw project: no brand_names, no brand_name_display, no benchmarks.
        [{ id: 'p-us', domain: 'brand.com', settings: { ai: { country: { code: 'us' } } } }],
        { 'p-us': [] },
      );

      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        null,
        WS,
        undefined,
      );

      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'p-us', {
        type: 'ai',
        brand_names: ['Acme'], // no brand_name_display key
      });
      expect(transport.updateBenchmark).to.not.have.been.called;
      expect(result).to.deep.equal({
        markets: 1, projectsUpdated: 1, benchmarksUpdated: 0, rejected: [],
      });
    });

    it('removes the alias this edit dropped, and keeps the derived form, when the desired set is empty', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Old'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: ['Old', 'old'],
          }],
        },
      );

      // 'Old' was the brand's alias before this edit and is gone from it now, so it
      // (and the lowercase form derived from it) leaves the benchmark too.
      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [],
        'Brand',
        WS,
        undefined,
        { previousAliases: [{ name: 'Old', regions: [] }] },
      );

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand', domain: 'brand.com', primary_url: 'brand.com', brand_aliases: ['brand'],
      });
      expect(result.benchmarksUpdated).to.equal(1);
    });

    it('carries the values Semrush added forward instead of replacing them', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Bass Pro'] })],
        {
          'p-us': [{
            id: 'own',
            main_brand: true,
            domain: 'brand.com',
            // 'bass pro shops' is Semrush's enrichment — a value we cannot derive.
            brand_aliases: ['Bass Pro', 'brand', 'bass pro shops'],
          }],
        },
      );

      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Bass Pro', regions: [] }, { name: 'Outdoor World', regions: [] }],
        'Brand',
        WS,
        undefined,
      );

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'brand.com',
        primary_url: 'brand.com',
        brand_aliases: ['Bass Pro', 'brand', 'bass pro shops', 'outdoor world'],
      });
      expect(result.benchmarksUpdated).to.equal(1);
    });

    it('drops an alias a competitor benchmark in the same project already owns', async () => {
      // Upstream enforces alias uniqueness across every benchmark in the project,
      // case-insensitively, and refuses a duplicate with a 409 that fails the whole
      // write. So an alias owned elsewhere is never offered.
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Acme'] })],
        {
          'p-us': [
            {
              id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: ['brand'],
            },
            {
              id: 'rival', main_brand: false, domain: 'rival.com', brand_name: 'ACME',
            },
          ],
        },
      );

      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        'Brand',
        WS,
        undefined,
      );

      // 'acme' belongs to the rival benchmark's name, so it is left out and the
      // benchmark needs no write at all.
      expect(transport.updateBenchmark).to.not.have.been.called;
      expect(result.benchmarksUpdated).to.equal(0);
    });

    it('does not re-offer an alias Semrush has already rejected', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Chevrolet Canada'] })],
        {
          'p-us': [{
            id: 'own',
            main_brand: true,
            domain: 'brand.com',
            brand_aliases: ['Chevrolet Canada'],
            // Semrush refused the lowercase form; re-sending it every sync would
            // rewrite and republish the project for nothing.
            rejected_brand_aliases: ['chevrolet canada'],
          }],
        },
      );

      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Chevrolet Canada', regions: [] }],
        'Chevrolet Canada',
        WS,
        undefined,
      );

      expect(transport.updateBenchmark).to.not.have.been.called;
      expect(result.benchmarksUpdated).to.equal(0);
    });

    it('keeps the benchmark own brand_name + domain when present', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, brand_name: 'Existing Brand', domain: 'existing.com', brand_aliases: [],
          }],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [{ name: 'Acme', regions: [] }], 'Brand', WS, undefined);

      // Both names are covered: the display name the project tracks, and the
      // benchmark's own name, which upstream folds against and differs here.
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Existing Brand',
        domain: 'existing.com',
        primary_url: 'existing.com',
        brand_aliases: ['brand', 'acme', 'existing brand'],
      });
    });

    it('renames the own-brand benchmark on an explicit rename, keeping its domain and old names as aliases', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, brand_name: 'Existing Brand', domain: 'existing.com', brand_aliases: [],
          }],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [{ name: 'Acme', regions: [] }], 'Brand', WS, undefined, {
        renameBenchmark: true, keepPreviousNames: true, previousName: 'Old Brand',
      });

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'existing.com',
        primary_url: 'existing.com',
        brand_aliases: ['brand', 'acme', 'existing brand', 'old brand'],
      });
    });

    it('removes the old names from the benchmark on a rename that does not keep them', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Old Brand', 'Acme'] })],
        {
          'p-us': [{
            id: 'own',
            main_brand: true,
            brand_name: 'Existing Brand',
            domain: 'existing.com',
            brand_aliases: ['existing brand', 'old brand', 'acme', 'enriched'],
          }],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [{ name: 'Acme', regions: [] }], 'Brand', WS, undefined, {
        renameBenchmark: true, previousName: 'Old Brand',
      });

      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'p-us', {
        type: 'ai',
        brand_name_display: 'Brand',
        brand_names: ['Brand', 'Acme'],
      });
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'existing.com',
        primary_url: 'existing.com',
        brand_aliases: ['acme', 'enriched', 'brand'],
      });
    });

    it('keeps an old name that is still one of the brand aliases on a rename that does not keep old names', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Old Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, brand_name: 'Old Brand', domain: 'old.com', brand_aliases: ['old brand'],
          }],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [{ name: 'Old Brand', regions: [] }], 'Brand', WS, undefined, {
        renameBenchmark: true, previousName: 'Old Brand',
      });

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'old.com',
        primary_url: 'old.com',
        brand_aliases: ['old brand', 'brand'],
      });
    });

    it('updates the project display name on a rename even when the tracked names do not change', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Acme'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, brand_name: 'Brand', domain: 'brand.com', brand_aliases: ['brand', 'acme'],
          }],
        },
      );
      const aliases = [{ name: 'Acme', regions: [] }, { name: 'Brand', regions: [] }];

      const result = await syncBrandAliasesAcrossMarkets(transport, aliases, 'Acme', WS, undefined, {
        renameBenchmark: true, previousName: 'Brand',
      });

      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'p-us', {
        type: 'ai',
        brand_name_display: 'Acme',
        brand_names: ['Acme', 'Brand'],
      });
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Acme',
        domain: 'brand.com',
        primary_url: 'brand.com',
        brand_aliases: ['brand', 'acme'],
      });
      expect(result).to.include({ projectsUpdated: 1, benchmarksUpdated: 1 });
    });

    it('does not keep an old name on rename when another benchmark owns it or the edit removed it', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Old Brand'] })],
        {
          'p-us': [
            {
              id: 'own', main_brand: true, brand_name: 'Existing Brand', domain: 'existing.com', brand_aliases: [],
            },
            {
              id: 'rival', main_brand: false, domain: 'rival.com', brand_name: 'Rival', brand_aliases: ['existing brand'],
            },
          ],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [], 'Brand', WS, undefined, {
        renameBenchmark: true,
        keepPreviousNames: true,
        previousName: 'Old Brand',
        previousAliases: [{ name: 'Old Brand', regions: [] }],
      });

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'existing.com',
        primary_url: 'existing.com',
        brand_aliases: ['brand'],
      });
    });

    it('keeps the display name on the benchmark when the edit removes an alias spelled the same', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Extra'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, brand_name: 'Brand', domain: 'brand.com', brand_aliases: ['brand', 'extra'],
          }],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [], 'Brand', WS, undefined, {
        previousAliases: [{ name: 'Brand', regions: [] }, { name: 'Extra', regions: [] }],
      });

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'brand.com',
        primary_url: 'brand.com',
        brand_aliases: ['brand'],
      });
    });

    it('renames a stale own-brand benchmark (Foxchase still named "AIR") on an explicit rename even when no alias drifts', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Foxchase'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, brand_name: 'AIR', domain: 'brand.com', brand_aliases: ['foxchase', 'air'],
          }],
        },
      );
      transport.listProjects.resolves({
        items: [{
          id: 'p-us',
          domain: 'brand.com',
          settings: { ai: { country: { code: 'us' }, brand_names: ['Foxchase'], brand_name_display: 'Foxchase' } },
        }],
      });

      const result = await syncBrandAliasesAcrossMarkets(transport, [], 'Foxchase', WS, undefined, {
        renameBenchmark: true, keepPreviousNames: true,
      });

      expect(transport.updateProject).to.not.have.been.called;
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Foxchase',
        domain: 'brand.com',
        primary_url: 'brand.com',
        brand_aliases: ['foxchase', 'air'],
      });
      expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'p-us');
      expect(result.benchmarksUpdated).to.equal(1);
    });

    it('keeps the benchmark name when another benchmark already owns the display name', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [
            {
              id: 'own', main_brand: true, brand_name: 'Existing Brand', domain: 'brand.com', brand_aliases: ['existing brand'],
            },
            {
              id: 'rival', main_brand: false, domain: 'rival.com', brand_name: 'BRAND',
            },
          ],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [], 'Brand', WS, undefined, { renameBenchmark: true });

      expect(transport.updateBenchmark).to.not.have.been.called;
    });

    it('keeps a stale own-brand benchmark name when the edit is not a rename', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Foxchase'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, brand_name: 'AIR', domain: 'brand.com', brand_aliases: ['foxchase', 'air'],
          }],
        },
      );

      const result = await syncBrandAliasesAcrossMarkets(transport, [], 'Foxchase', WS, undefined);

      expect(transport.updateBenchmark).to.not.have.been.called;
      expect(result.benchmarksUpdated).to.equal(0);
    });

    it('keeps a benchmark on its subpath url when only an alias changes', async () => {
      // domain and primary_url are ONE value upstream: a body carrying a host-only
      // domain resets a benchmark that tracks a subpath, re-scoping the brand to
      // its parent site as a side effect of renaming an alias.
      const transport = makeTransport(
        [projectWith('p-us', 'us', { domain: 'nba.com', brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own',
            main_brand: true,
            brand_name: 'Brand',
            domain: 'nba.com/lakers',
            root_domain: 'nba.com',
            brand_aliases: [],
          }],
        },
      );

      await syncBrandAliasesAcrossMarkets(transport, [{ name: 'Acme', regions: [] }], 'Brand', WS, undefined);

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'nba.com/lakers',
        primary_url: 'nba.com/lakers',
        brand_aliases: ['brand', 'acme'],
      });
    });

    it('falls back to display + project domain when the benchmark lacks brand_name/domain', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        { 'p-us': [{ id: 'own', main_brand: true }] }, // no brand_name, no domain
      );

      await syncBrandAliasesAcrossMarkets(transport, [{ name: 'Acme', regions: [] }], 'Brand', WS, undefined);

      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'brand.com',
        primary_url: 'brand.com',
        brand_aliases: ['brand', 'acme'],
      });
    });

    it('syncs unknown-geography projects and skips only id-less projects', async () => {
      const transport = makeTransport(
        [
          { id: 'p-x', settings: { ai: {} } },
          { settings: { ai: { country: { code: 'us' } } } }, // no id → skipped
        ],
        {},
      );
      const result = await syncBrandAliasesAcrossMarkets(transport, [{ name: 'A' }], 'Brand', WS, undefined);
      expect(result.markets).to.equal(1);
      expect(transport.listBenchmarks).to.have.been.calledOnceWith(WS, 'p-x', { draft: true });
      expect(transport.updateProject).to.have.been.calledOnceWith(WS, 'p-x', {
        type: 'ai', brand_name_display: 'Brand', brand_names: ['Brand', 'A'],
      });
    });

    it('logs the failing market and rethrows (hard-fail) when a project update throws', async () => {
      const error = sandbox.stub();
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      transport.updateProject.rejects(new SerenityTransportError(502, 'boom'));

      await expect(syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        'Brand',
        WS,
        { error, info: () => {}, warn: () => {} },
      )).to.be.rejectedWith('boom');
      expect(error).to.have.been.calledWithMatch('brand-aliases: market sync failed', {
        workspaceId: WS, projectId: 'p-us', market: 'us', status: 502,
      });
    });

    describe('across many markets', () => {
      const ownBenchmark = () => [{
        id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
      }];
      const marketsOf = (codes) => codes.map((c) => projectWith(`p-${c}`, c));
      const benchmarksFor = (codes) => Object.fromEntries(codes.map((c) => [`p-${c}`, ownBenchmark()]));
      const sync = (transport, log, publishRetryDelaysMs = [0, 0]) => syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        'Brand',
        WS,
        log,
        { publishRetryDelaysMs },
      );

      it('retries a transient publish failure and then succeeds', async () => {
        const warn = sandbox.stub();
        const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
        transport.publishProject.onFirstCall().rejects(new SerenityTransportError(502, 'bad gateway'));

        const result = await sync(transport, { warn, info: () => {}, error: () => {} });

        expect(transport.publishProject).to.have.been.calledTwice;
        expect(result.projectsUpdated).to.equal(1);
        expect(warn).to.have.been.calledWithMatch('brand-aliases: transient publish failure, retrying', {
          projectId: 'p-au', market: 'au', status: 502,
        });
      });

      it('gives up on a publish after the retries run out', async () => {
        const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
        transport.publishProject.rejects(new SerenityTransportError(503, 'unavailable'));

        await expect(sync(transport, { warn: () => {}, info: () => {}, error: () => {} }))
          .to.be.rejectedWith('unavailable');
        expect(transport.publishProject).to.have.been.calledThrice;
      });

      it('does not retry a publish that fails with a client error', async () => {
        const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
        transport.publishProject.rejects(new SerenityTransportError(400, 'bad request'));

        await expect(sync(transport, { warn: () => {}, info: () => {}, error: () => {} }))
          .to.be.rejectedWith('bad request');
        expect(transport.publishProject).to.have.been.calledOnce;
      });

      it('syncs the other markets after one fails, then rethrows the first failure in market order', async () => {
        const error = sandbox.stub();
        const codes = ['ae', 'ar', 'au', 'br', 'ca', 'cl', 'de'];
        const transport = makeTransport(marketsOf(codes), benchmarksFor(codes));
        transport.updateBenchmark.callsFake(async (ws, pid) => {
          if (pid === 'p-au') {
            await new Promise((resolve) => {
              setTimeout(resolve, 5);
            });
          }
          if (['p-au', 'p-cl'].includes(pid)) {
            throw new SerenityTransportError(500, `failed ${pid}`);
          }
          return null;
        });

        await expect(sync(transport, { error, warn: () => {}, info: () => {} }))
          .to.be.rejectedWith('failed p-au');
        expect(transport.publishProject).to.have.callCount(5);
        expect(error).to.have.been.calledWithMatch('brand-aliases: markets left out of sync', {
          workspaceId: WS, failedMarkets: ['au', 'cl'],
        });
      });

      it('syncs at most ten markets at a time', async () => {
        const codes = Array.from({ length: 12 }, (_, i) => `m${i}`);
        const transport = makeTransport(marketsOf(codes), benchmarksFor(codes));
        let inFlight = 0;
        let maxInFlight = 0;
        transport.updateProject.callsFake(async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((resolve) => {
            setTimeout(resolve, 5);
          });
          inFlight -= 1;
        });

        const result = await sync(transport, { warn: () => {}, info: () => {}, error: () => {} });

        expect(result.markets).to.equal(12);
        expect(maxInFlight).to.equal(10);
      });

      describe('when another publish of the market is already running', () => {
        const quietLog = () => ({ warn: sandbox.stub(), info: () => {}, error: () => {} });
        const noWaitSettle = { firstCheckMs: 0, intervalMs: 0, checks: 3 };
        const syncWaiting = (transport, log, extraOptions = {}) => (
          syncBrandAliasesAcrossMarkets(
            transport,
            [{ name: 'Acme', regions: [] }],
            'Brand',
            WS,
            log,
            { publishRetryDelaysMs: [0, 0], publishSettle: noWaitSettle, ...extraOptions },
          )
        );

        it('waits for it to finish, then publishes again', async () => {
          const log = quietLog();
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
          transport.getPublishStatus = sandbox.stub();
          transport.getPublishStatus.onFirstCall().resolves({ status: 'running' });
          transport.getPublishStatus.onSecondCall().resolves({ status: 'done' });

          const result = await syncWaiting(transport, log);

          expect(result.projectsUpdated).to.equal(1);
          expect(transport.publishProject).to.have.been.calledTwice;
          expect(log.warn).to.have.been.calledWithMatch(
            'brand-aliases: another publish is running, waiting for it to finish',
            { workspaceId: WS, projectId: 'p-au', market: 'au' },
          );
        });

        it('publishes again after the running publish fails', async () => {
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
          transport.getPublishStatus = sandbox.stub();
          transport.getPublishStatus.onFirstCall().resolves({ status: 'running' });
          transport.getPublishStatus.onSecondCall().resolves({ status: 'failed' });

          await syncWaiting(transport, quietLog());

          expect(transport.publishProject).to.have.been.calledTwice;
        });

        it('keeps waiting through a status it cannot read', async () => {
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
          transport.getPublishStatus = sandbox.stub();
          transport.getPublishStatus.onFirstCall().resolves({ status: 'running' });
          transport.getPublishStatus.onSecondCall().rejects(new SerenityTransportError(502, 'bad gateway'));
          transport.getPublishStatus.onThirdCall().resolves({ status: 'done' });
          const log = quietLog();

          await syncWaiting(transport, log);

          expect(transport.publishProject).to.have.been.calledTwice;
          expect(log.warn).to.have.been.calledWithMatch('pollProjectPublished: status read failed', {
            projectId: 'p-au',
          });
        });

        it('retries a transient failure of the second publish', async () => {
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
          transport.publishProject.onSecondCall().rejects(new SerenityTransportError(503, 'unavailable'));
          transport.getPublishStatus = sandbox.stub();
          transport.getPublishStatus.onFirstCall().resolves({ status: 'running' });
          transport.getPublishStatus.onSecondCall().resolves({ status: 'done' });

          const result = await syncWaiting(transport, quietLog());

          expect(result.projectsUpdated).to.equal(1);
          expect(transport.publishProject).to.have.been.calledThrice;
        });

        it('fails the edit, not reports pending, when the second publish is rejected', async () => {
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
          transport.publishProject.onSecondCall().rejects(new SerenityTransportError(400, 'bad request'));
          transport.getPublishStatus = sandbox.stub();
          transport.getPublishStatus.onFirstCall().resolves({ status: 'running' });
          transport.getPublishStatus.onSecondCall().resolves({ status: 'done' });

          const error = await syncWaiting(transport, quietLog()).catch((e) => e);

          expect(error).to.include({ status: 400 });
          expect(error.code).to.not.equal('publishPending');
        });

        it('clears a market from the shared pending set once its publish succeeds', async () => {
          const transport = makeTransport(marketsOf(['au', 'de']), benchmarksFor(['au', 'de']));
          transport.publishProject.onFirstCall().rejects(new SerenityTransportError(409, 'running'));
          transport.getPublishStatus = sandbox.stub();
          transport.getPublishStatus.onFirstCall().resolves({ status: 'running' });
          transport.getPublishStatus.onSecondCall().resolves({ status: 'done' });
          const pendingProjects = new Set(['p-au', 'p-de', 'p-other']);

          await syncWaiting(transport, quietLog(), { pendingProjects });

          expect([...pendingProjects]).to.deep.equal(['p-other']);
        });

        it('keeps a market in the shared pending set when it is still running', async () => {
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.rejects(new SerenityTransportError(409, 'running'));
          transport.getPublishStatus = sandbox.stub().resolves({ status: 'running' });
          const pendingProjects = new Set();

          await syncWaiting(transport, quietLog(), { pendingProjects });

          expect([...pendingProjects]).to.deep.equal(['p-au']);
        });

        it('reports publishPending when a new publish is running again by the time it retries', async () => {
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.rejects(new SerenityTransportError(409, 'running'));
          transport.getPublishStatus = sandbox.stub().resolves({ status: 'running' });
          transport.getPublishStatus.onSecondCall().resolves({ status: 'done' });

          const error = await syncWaiting(transport, quietLog()).catch((e) => e);

          expect(error).to.include({ status: 409, code: 'publishPending' });
          expect(transport.publishProject).to.have.been.calledTwice;
        });

        it('checks after 1s, 3s and 5s by default before giving up', async () => {
          const clock = sandbox.useFakeTimers();
          const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
          transport.publishProject.rejects(new SerenityTransportError(409, 'running'));
          transport.getPublishStatus = sandbox.stub().resolves({ status: 'running' });

          const done = syncBrandAliasesAcrossMarkets(
            transport,
            [{ name: 'Acme', regions: [] }],
            'Brand',
            WS,
            quietLog(),
          ).catch((e) => e);
          await clock.tickAsync(999);
          expect(transport.getPublishStatus).to.have.been.calledOnce;
          await clock.tickAsync(1);
          expect(transport.getPublishStatus).to.have.been.calledTwice;
          await clock.tickAsync(1999);
          expect(transport.getPublishStatus).to.have.been.calledTwice;
          await clock.tickAsync(1);
          expect(transport.getPublishStatus).to.have.been.calledThrice;
          await clock.tickAsync(1999);
          expect(transport.getPublishStatus).to.have.been.calledThrice;
          await clock.tickAsync(1);
          expect(await done).to.include({ code: 'publishPending' });
          expect(transport.getPublishStatus).to.have.callCount(4);
          expect(transport.publishProject).to.have.been.calledOnce;
        });
      });

      it('waits 500ms then 1500ms between publish retries by default', async () => {
        const clock = sandbox.useFakeTimers();
        const transport = makeTransport(marketsOf(['au']), benchmarksFor(['au']));
        transport.publishProject.onFirstCall().rejects(new SerenityTransportError(504, 'timeout'));
        transport.publishProject.onSecondCall().rejects(new SerenityTransportError(504, 'timeout'));

        const done = syncBrandAliasesAcrossMarkets(
          transport,
          [{ name: 'Acme', regions: [] }],
          'Brand',
          WS,
          { warn: () => {}, info: () => {}, error: () => {} },
        );
        await clock.tickAsync(499);
        expect(transport.publishProject).to.have.been.calledOnce;
        await clock.tickAsync(1);
        expect(transport.publishProject).to.have.been.calledTwice;
        await clock.tickAsync(1499);
        expect(transport.publishProject).to.have.been.calledTwice;
        await clock.tickAsync(1);
        await done;
        expect(transport.publishProject).to.have.been.calledThrice;
      });
    });

    it('PUTs the benchmark when ONLY the alias set drifts (brand_names unchanged), then republishes', async () => {
      // brand_names already match the desired set (display + 'Acme'), so no PATCH;
      // the own-brand benchmark's brand_aliases are empty, so the PUT must still
      // fire on its own. Exercises the benchmark-only drift path in isolation.
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand', 'Acme'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );

      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        'Brand',
        WS,
        undefined,
      );

      expect(transport.updateProject).to.not.have.been.called;
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: 'Brand',
        domain: 'brand.com',
        primary_url: 'brand.com',
        brand_aliases: ['brand', 'acme'],
      });
      expect(transport.publishProject).to.have.been.calledOnceWith(WS, 'p-us');
      expect(result).to.deep.equal({
        markets: 1, projectsUpdated: 0, benchmarksUpdated: 1, rejected: [],
      });
    });

    it('logs the failing market and rethrows (hard-fail) when the benchmark PUT throws', async () => {
      const error = sandbox.stub();
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      // The PATCH succeeds; the benchmark PUT throws — the catch must still name
      // the market and rethrow so the brand edit hard-fails.
      transport.updateBenchmark.rejects(new SerenityTransportError(409, 'benchmark conflict'));

      await expect(syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        'Brand',
        WS,
        { error, info: () => {}, warn: () => {} },
      )).to.be.rejectedWith('benchmark conflict');
      expect(transport.updateProject).to.have.been.calledOnce;
      expect(error).to.have.been.calledWithMatch('brand-aliases: market sync failed', {
        workspaceId: WS, projectId: 'p-us', market: 'us', status: 409,
      });
    });

    it('reuses a pre-fetched project listing instead of calling listProjects', async () => {
      const transport = makeTransport(
        [], // listProjects would return no projects if called
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      const prefetched = [projectWith('p-us', 'us', { brandNames: ['Brand'] })];

      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        'Brand',
        WS,
        undefined,
        { prefetchedProjects: prefetched },
      );

      expect(transport.listProjects).to.not.have.been.called;
      expect(result.markets).to.equal(1);
      expect(transport.updateProject).to.have.been.calledOnce;
    });

    it('treats a non-array listBenchmarks response as no benchmarks (skips the PUT)', async () => {
      // brand_names drift forces the PATCH; the benchmark listing comes back in a
      // non-array shape, so the own-brand lookup sees [] and the PUT never fires.
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {},
      );
      transport.listBenchmarks.resolves({ aio_benchmarks: null });

      const result = await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        'Brand',
        WS,
        undefined,
      );

      expect(transport.updateProject).to.have.been.calledOnce;
      expect(transport.updateBenchmark).to.not.have.been.called;
      expect(result).to.deep.equal({
        markets: 1, projectsUpdated: 1, benchmarksUpdated: 0, rejected: [],
      });
    });

    it('uses brand_name = "" when the benchmark, display, and project domain are all absent', async () => {
      // No display passed and no ai.brand_name_display → display stays null. The
      // own benchmark (main_brand, no domain) lacks brand_name, and the project
      // carries no domain → the brand_name fallback chain bottoms out at ''.
      const transport = makeTransport(
        [{ id: 'p-us', settings: { ai: { country: { code: 'us' } } } }], // no domain
        { 'p-us': [{ id: 'own', main_brand: true, brand_aliases: [] }] },
      );

      await syncBrandAliasesAcrossMarkets(
        transport,
        [{ name: 'Acme', regions: [] }],
        null,
        WS,
        undefined,
      );

      // brand_name is '' → no name spelling to add, so only the alias itself.
      expect(transport.updateBenchmark).to.have.been.calledOnceWith(WS, 'p-us', 'own', {
        brand_name: '',
        domain: undefined,
        brand_aliases: ['acme'],
      });
    });

    it('treats a non-array re-read after the PUT as no benchmarks (no rejected captured)', async () => {
      const transport = makeTransport(
        [projectWith('p-us', 'us', { brandNames: ['Brand'] })],
        {
          'p-us': [{
            id: 'own', main_brand: true, domain: 'brand.com', brand_aliases: [],
          }],
        },
      );
      // The post-PUT re-read surfaces a non-array body → list falls back to [].
      transport.listBenchmarks.onSecondCall().resolves({ aio_benchmarks: 'oops' });
      const aliases = [{ name: 'Acme', regions: [] }];

      const result = await syncBrandAliasesAcrossMarkets(transport, aliases, 'Brand', WS, undefined);

      expect(transport.listBenchmarks).to.have.been.calledTwice;
      expect(result.benchmarksUpdated).to.equal(1);
      expect(result.rejected).to.deep.equal([]);
    });

    it('treats a non-array listProjects response as no projects', async () => {
      const transport = {
        listProjects: sandbox.stub().resolves({}),
        updateProject: sandbox.stub(),
        listBenchmarks: sandbox.stub(),
        updateBenchmark: sandbox.stub(),
        publishProject: sandbox.stub(),
      };
      const result = await syncBrandAliasesAcrossMarkets(transport, [{ name: 'A' }], 'Brand', WS, undefined);
      expect(result).to.deep.equal({
        markets: 0, projectsUpdated: 0, benchmarksUpdated: 0, rejected: [],
      });
    });
  });
});
