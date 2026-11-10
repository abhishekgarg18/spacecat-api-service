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

import { expect } from 'chai';
import { planCompetitorImport } from '../../../src/support/serenity/competitor-import-preview.js';

const makeBrand = () => ({
  id: 'brand',
  organizationId: 'org',
  workspaceId: 'workspace',
  name: 'Coca-Cola',
  aliases: ['Coke'],
  urls: ['https://www.coca-cola.com'],
});
const makeBenchmark = (overrides = {}) => ({
  id: 'benchmark-1',
  brand_name: 'Pepsi',
  primary_url: 'https://pepsi.com',
  brand_aliases: ['PepsiCo'],
  main_brand: false,
  ...overrides,
});
const makeStored = (overrides = {}) => ({
  id: 'stored-1',
  name: 'Pepsi',
  url: 'https://pepsi.com',
  aliases: ['Old alias'],
  source: 'customer',
  status: 'active',
  ...overrides,
});
const project = (benchmarks, projectId = 'project-1') => ({ projectId, benchmarks });
const plan = (benchmarks, competitors = [], brand = makeBrand()) => (
  planCompetitorImport(brand, competitors, [project(benchmarks)])
);

describe('Single-brand competitor import planner', () => {
  it('proposes an active AI-generated insert with published benchmark evidence', () => {
    const result = plan([makeBenchmark()]);
    expect(result.complete).to.equal(true);
    expect(result.inserts).to.deep.equal([{
      name: 'Pepsi',
      url: 'https://pepsi.com',
      aliases: ['PepsiCo'],
      source: 'ai_generated',
      status: 'active',
      evidence: [{
        projectId: 'project-1',
        benchmarkId: 'benchmark-1',
        name: 'Pepsi',
        url: 'https://pepsi.com',
      }],
    }]);
    expect(result.projects).to.deep.equal([{
      projectId: 'project-1', benchmarkCount: 1, view: 'published',
    }]);
  });

  it('only proposes missing aliases, retaining customer identity, URL, source and lifecycle', () => {
    const existing = makeStored({
      name: 'Customer Pepsi', aliases: ['PepsiCo', 'Old alias'],
    });
    const before = structuredClone(existing);
    const result = plan([makeBenchmark({
      brand_aliases: [' PEPSICO ', 'New alias', 'Customer Pepsi', ''],
    })], [existing]);
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges).to.have.length(1);
    expect(result.aliasMerges[0]).to.include({
      competitorId: existing.id,
      name: 'Customer Pepsi',
      url: existing.url,
      source: 'customer',
      status: 'active',
    });
    expect(result.aliasMerges[0].aliasesBefore).to.deep.equal(['PepsiCo', 'Old alias']);
    expect(result.aliasMerges[0].addedAliases).to.deep.equal(['New alias']);
    expect(result.aliasMerges[0].aliasesAfter).to.deep.equal(['PepsiCo', 'Old alias', 'New alias']);
    expect(existing).to.deep.equal(before);
  });

  it('preserves AI provenance on existing active rows', () => {
    const result = plan([makeBenchmark()], [makeStored({ source: 'ai_generated' })]);
    expect(result.aliasMerges[0].source).to.equal('ai_generated');
  });

  it('does not propose no-op alias merges for an already synchronized active competitor', () => {
    const result = plan([makeBenchmark()], [makeStored({ aliases: ['PepsiCo'] })]);
    expect(result.complete).to.equal(true);
    expect(result.conflicts).to.deep.equal([]);
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges).to.deep.equal([]);
  });

  it('unions observations across markets into one deterministic proposal without mutating inputs', () => {
    const brand = makeBrand();
    const projects = [
      project([makeBenchmark({ id: 'benchmark-b', brand_aliases: ['B', 'PepsiCo'] })], 'project-b'),
      project([makeBenchmark({ id: 'benchmark-a', brand_aliases: ['A', 'pepsico'] })], 'project-a'),
    ];
    const before = structuredClone({ brand, projects });
    const result = planCompetitorImport(brand, [], projects);
    expect(result.inserts).to.have.length(1);
    expect(result.inserts[0].aliases).to.deep.equal(['A', 'B', 'pepsico']);
    expect(result.inserts[0].evidence.map((item) => item.projectId))
      .to.deep.equal(['project-a', 'project-b']);
    expect(planCompetitorImport(brand, [], [...projects].reverse())).to.deep.equal(result);
    expect(planCompetitorImport(brand, [], projects)).to.deep.equal(result);
    expect({ brand, projects }).to.deep.equal(before);
  });

  it('accumulates aliases and evidence from distinct candidates matching one stored competitor', () => {
    const existing = makeStored({ aliases: ['Pepsi A', 'Pepsi B'] });
    const projects = [
      project([makeBenchmark({
        id: 'benchmark-a', brand_name: 'Pepsi A', brand_aliases: ['Alias A'],
      })], 'project-a'),
      project([makeBenchmark({
        id: 'benchmark-b', brand_name: 'Pepsi B', brand_aliases: ['Alias B'],
      })], 'project-b'),
    ];
    const result = planCompetitorImport(makeBrand(), [existing], projects);
    expect(result.complete).to.equal(true);
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges).to.have.length(1);
    expect(result.aliasMerges[0].competitorId).to.equal('stored-1');
    expect(result.aliasMerges[0].addedAliases).to.deep.equal(['Alias A', 'Alias B']);
    expect(result.aliasMerges[0].aliasesAfter)
      .to.deep.equal(['Pepsi A', 'Pepsi B', 'Alias A', 'Alias B']);
    expect(result.aliasMerges[0].evidence).to.deep.equal([
      {
        projectId: 'project-a',
        benchmarkId: 'benchmark-a',
        name: 'Pepsi A',
        url: 'https://pepsi.com',
      },
      {
        projectId: 'project-b',
        benchmarkId: 'benchmark-b',
        name: 'Pepsi B',
        url: 'https://pepsi.com',
      },
    ]);
  });

  it('excludes Coca-Cola self-brand only with both a matching host and name/alias', () => {
    const result = plan([makeBenchmark({
      brand_name: 'coke',
      primary_url: 'https://coca-cola.com/products',
      brand_aliases: ['Coca-Cola', 'Coca Cola', 'COKE'],
    })]);
    expect(result.complete).to.equal(true);
    expect(result.inserts).to.deep.equal([]);
    expect(result.selfBrandExclusions).to.have.length(1);
    expect(result.brandAliases).to.deep.equal({
      before: ['Coke'], added: ['Coca Cola'], after: ['Coke', 'Coca Cola'],
    });
  });

  it('does not exclude a distinct brand on the same host', () => {
    const result = plan([makeBenchmark({
      brand_name: 'Fanta', primary_url: 'https://coca-cola.com/fanta',
    })]);
    expect(result.inserts.map((row) => row.name)).to.deep.equal(['Fanta']);
    expect(result.selfBrandExclusions).to.deep.equal([]);
  });

  it('does not exclude a matching name on a different host', () => {
    const result = plan([makeBenchmark({ brand_name: 'Coke' })]);
    expect(result.inserts).to.have.length(1);
  });

  it('preserves multiple new same-host brands and their sibling paths', () => {
    const result = plan([
      makeBenchmark({
        id: 'suns', brand_name: 'Suns', primary_url: 'https://nba.com/suns', brand_aliases: [],
      }),
      makeBenchmark({
        id: 'kings', brand_name: 'Kings', primary_url: 'https://nba.com/kings', brand_aliases: [],
      }),
    ]);
    expect(result.complete).to.equal(true);
    expect(result.inserts.map((row) => row.url))
      .to.deep.equal(['https://nba.com/kings', 'https://nba.com/suns']);
  });

  it('disambiguates existing same-host brands by name without merging their aliases', () => {
    const result = plan([
      makeBenchmark({
        id: 'suns', brand_name: 'Suns', primary_url: 'https://nba.com/suns', brand_aliases: ['Phoenix'],
      }),
      makeBenchmark({
        id: 'kings', brand_name: 'Kings', primary_url: 'https://nba.com/kings', brand_aliases: ['Sacramento'],
      }),
    ], [
      makeStored({
        id: 'suns-row', name: 'Suns', url: 'https://nba.com/suns', aliases: [],
      }),
      makeStored({
        id: 'kings-row', name: 'Kings', url: 'https://nba.com/kings', aliases: [],
      }),
    ]);
    expect(result.complete).to.equal(true);
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges.map((row) => [row.competitorId, row.addedAliases]))
      .to.deep.equal([['kings-row', ['Sacramento']], ['suns-row', ['Phoenix']]]);
  });

  it('flags ambiguous host adoption instead of picking an existing sibling', () => {
    const result = plan([makeBenchmark({ primary_url: 'https://nba.com/pepsi' })], [
      makeStored({
        id: 'suns', name: 'Suns', url: 'https://nba.com/suns', aliases: [],
      }),
      makeStored({
        id: 'kings', name: 'Kings', url: 'https://nba.com/kings', aliases: [],
      }),
    ]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('ambiguous_host');
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges).to.deep.equal([]);
  });

  it('does not merge a single sibling into the only existing same-host competitor', () => {
    const result = plan([makeBenchmark({
      brand_name: 'Kings',
      primary_url: 'https://nba.com/kings',
      brand_aliases: ['Sacramento Kings'],
    })], [makeStored({
      name: 'Suns', url: 'https://nba.com/suns', aliases: [],
    })]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('ambiguous_host');
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges).to.deep.equal([]);
  });

  it('still allows unique-host adoption when the tracked site is unchanged', () => {
    const result = plan([makeBenchmark({ brand_name: 'Renamed Pepsi' })], [makeStored()]);
    expect(result.complete).to.equal(true);
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges[0].competitorId).to.equal('stored-1');
    expect(result.aliasMerges[0].addedAliases).to.deep.equal(['PepsiCo']);
  });

  it('does not collapse a second same-host observation into the only existing row', () => {
    const result = plan([
      makeBenchmark(),
      makeBenchmark({ id: 'sprite', brand_name: 'Sprite', brand_aliases: [] }),
    ], [makeStored()]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('ambiguous_host');
    expect(result.aliasMerges).to.have.length(1);
    expect(result.aliasMerges[0].competitorId).to.equal('stored-1');
  });

  it('uses a unique name/alias fallback while preserving the stored URL', () => {
    const result = plan([makeBenchmark({ primary_url: 'https://new.pepsi.com' })], [
      makeStored({ name: 'Existing Pepsi', aliases: ['Pepsi'] }),
    ]);
    expect(result.complete).to.equal(true);
    expect(result.inserts).to.deep.equal([]);
    expect(result.aliasMerges[0].url).to.equal('https://pepsi.com');
  });

  it('flags name/alias collisions and disagreements with a unique host match', () => {
    const result = plan([makeBenchmark()], [
      makeStored(),
      makeStored({
        id: 'other', name: 'Other', url: 'https://other.com', aliases: ['PepsiCo'],
      }),
    ]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('ambiguous_identity');
    expect(result.aliasMerges).to.deep.equal([]);
  });

  for (const status of ['pending', 'ignored', 'deleted']) {
    it(`does not reactivate or duplicate a ${status} row`, () => {
      const result = plan([makeBenchmark()], [makeStored({ status })]);
      expect(result.complete).to.equal(false);
      expect(result.conflicts[0].code).to.equal('protected_lifecycle');
      expect(result.inserts).to.deep.equal([]);
      expect(result.aliasMerges).to.deep.equal([]);
    });
  }

  it('does not hide protected rows behind an active same-name row', () => {
    const result = plan([makeBenchmark()], [
      makeStored(), makeStored({ id: 'protected', status: 'ignored' }),
    ]);
    expect(result.conflicts[0].code).to.equal('ambiguous_identity');
    expect(result.aliasMerges).to.deep.equal([]);
  });

  it('reports conflicting URLs for a new identity across markets', () => {
    const result = planCompetitorImport(makeBrand(), [], [
      project([makeBenchmark()], 'US'),
      project([makeBenchmark({ primary_url: 'https://pepsi.com/uk' })], 'UK'),
    ]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('ambiguous_new_identity');
    expect(result.inserts).to.deep.equal([]);
  });

  for (const firstPath of ['us', 'uk']) {
    it(`rejects contradictory observed URLs before adopting a stored competitor (${firstPath} first)`, () => {
      const projects = [
        project([makeBenchmark({
          primary_url: `https://pepsi.com/${firstPath}`,
        })], 'project-a'),
        project([makeBenchmark({
          primary_url: `https://pepsi.com/${firstPath === 'us' ? 'uk' : 'us'}`,
        })], 'project-b'),
      ];
      const existing = makeStored({
        name: 'Customer Pepsi', url: 'https://pepsi.com/us', aliases: [],
      });
      const result = planCompetitorImport(makeBrand(), [existing], projects);
      expect(result.complete).to.equal(false);
      expect(result.conflicts[0].code).to.equal('ambiguous_identity');
      expect(result.conflicts[0].evidence).to.have.length(2);
      expect(result.aliasMerges).to.deep.equal([]);
      expect(result.inserts).to.deep.equal([]);
      expect(planCompetitorImport(makeBrand(), [existing], [...projects].reverse()))
        .to.deep.equal(result);
    });
  }

  for (const sharedName of [true, false]) {
    it(`rejects unmatched competitors on different hosts sharing ${sharedName ? 'a name' : 'an alias'}`, () => {
      const result = plan([
        makeBenchmark(),
        makeBenchmark({
          id: 'other-benchmark',
          brand_name: sharedName ? 'Pepsi' : 'Other',
          primary_url: 'https://other.com',
          brand_aliases: sharedName ? ['Other alias'] : ['PepsiCo'],
        }),
      ]);
      expect(result.complete).to.equal(false);
      expect(result.conflicts.map((conflict) => conflict.code))
        .to.deep.equal(['ambiguous_new_identity', 'ambiguous_new_identity']);
      expect(result.inserts).to.deep.equal([]);
      expect(result.aliasMerges).to.deep.equal([]);
    });
  }

  for (const url of [null, '', 'ftp://pepsi.com', 'https://user:password@pepsi.com']) {
    it(`fails closed for invalid/missing URL ${JSON.stringify(url)}`, () => {
      const result = plan([makeBenchmark({ primary_url: url })]);
      expect(result.complete).to.equal(false);
      expect(result.conflicts[0].code).to.equal('invalid_benchmark_url');
      expect(result.inserts).to.deep.equal([]);
    });
  }

  it('accepts the vendor bare-domain representation without losing its path', () => {
    const result = plan([makeBenchmark({
      primary_url: undefined, domain: 'WWW.PEPSI.COM/products',
    })]);
    expect(result.inserts[0].url).to.equal('https://www.pepsi.com/products');
  });

  it('accepts root_domain as the only benchmark URL representation', () => {
    const result = plan([makeBenchmark({
      primary_url: undefined, root_domain: 'WWW.PEPSI.COM/products',
    })]);
    expect(result.complete).to.equal(true);
    expect(result.inserts).to.have.length(1);
    expect(result.inserts[0].url).to.equal('https://www.pepsi.com/products');
    expect(result.inserts[0].evidence[0].url).to.equal('https://www.pepsi.com/products');
  });

  it('excludes explicit main-brand benchmarks', () => {
    const result = plan([makeBenchmark({ main_brand: true })]);
    expect(result.inserts).to.deep.equal([]);
    expect(result.mainBrandExclusions).to.have.length(1);
  });

  it('reports invalid existing URLs even on non-active rows', () => {
    const result = plan([], [makeStored({ status: 'deleted', url: null })]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('invalid_stored_url');
  });

  for (const url of [null, 'not a URL', 'ftp://pepsi.com', 'https://user:password@pepsi.com']) {
    it(`does not propose aliases for a stored competitor with a rejected URL ${JSON.stringify(url)}`, () => {
      const result = plan([makeBenchmark()], [makeStored({ url })]);
      expect(result.complete).to.equal(false);
      expect(result.conflicts[0].code).to.equal('invalid_stored_url');
      expect(result.aliasMerges).to.deep.equal([]);
      expect(result.inserts).to.deep.equal([]);
      expect(JSON.stringify(result)).not.to.include('password');
      expect(JSON.stringify(result)).not.to.include('user:');
    });
  }

  it('does not claim safe completion without a brand host', () => {
    const result = plan([], [], { ...makeBrand(), urls: [] });
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('missing_brand_url');
  });

  for (const url of ['not a URL', 'ftp://coca-cola.com', 'https://user:password@coca-cola.com']) {
    it(`reports invalid brand URLs even alongside a valid host: ${JSON.stringify(url)}`, () => {
      const brand = makeBrand();
      const result = plan([], [], { ...brand, urls: [...brand.urls, url] });
      expect(result.complete).to.equal(false);
      expect(result.conflicts[0].code).to.equal('invalid_brand_url');
      expect(JSON.stringify(result)).not.to.include(url);
      expect(JSON.stringify(result)).not.to.include('password');
    });
  }

  it('flags two proposed merges claiming the same new alias', () => {
    const result = plan([
      makeBenchmark({ brand_aliases: ['Shared alias'] }),
      makeBenchmark({
        id: 'other-benchmark',
        brand_name: 'Other',
        primary_url: 'https://other.com',
        brand_aliases: ['Shared alias'],
      }),
    ], [
      makeStored(),
      makeStored({
        id: 'other', name: 'Other', url: 'https://other.com', aliases: [],
      }),
    ]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('alias_ownership');
    expect(result.conflicts[0].evidence).to.have.length(2);
  });

  it('flags self-brand aliases already owned by a protected competitor', () => {
    const result = plan([makeBenchmark({
      brand_name: 'Coca-Cola',
      primary_url: 'https://coca-cola.com',
      brand_aliases: ['Shared alias'],
    })], [makeStored({ aliases: ['Shared alias'], status: 'ignored' })]);
    expect(result.complete).to.equal(false);
    expect(result.conflicts[0].code).to.equal('alias_ownership');
    expect(result.inserts).to.deep.equal([]);
  });

  it('does not echo invalid URLs with embedded credentials into report evidence', () => {
    const result = plan([makeBenchmark({ primary_url: 'https://user:password@pepsi.com' })]);
    expect(result.complete).to.equal(false);
    expect(JSON.stringify(result)).not.to.include('password');
    expect(JSON.stringify(result)).not.to.include('user:');
  });
});
