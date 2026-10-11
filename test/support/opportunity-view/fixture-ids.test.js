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

/*
 * Guards the opportunity-view IT fixtures against the one mistake that is invisible until the
 * Docker harness runs: reusing an id the baseline seed already owns. That surfaces as a PostgREST
 * 409 inside a `before` hook, which reads like harness flake rather than a fixture bug. A unit
 * test catches it in seconds instead, and without Docker.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { expect } from 'chai';

const FIXTURE_DIR = new URL('../../it/postgres/seed-data/', import.meta.url);
const SEED_IDS = new URL('../../it/shared/seed-ids.js', import.meta.url);

describe('Opportunity-view IT fixture ids', () => {
  let fixtures;
  let baselineIds;

  before(async () => {
    const files = readdirSync(FIXTURE_DIR)
      .filter((name) => name.startsWith('opportunity-view') && name.endsWith('.js'));
    expect(files, 'no opportunity-view fixtures found').to.not.be.empty;
    fixtures = await Promise.all(files.map(async (name) => ({
      name,
      file: new URL(name, FIXTURE_DIR),
      module: await import(new URL(name, FIXTURE_DIR)),
    })));
    const seeds = await import(SEED_IDS);
    baselineIds = new Set(Object.entries(seeds)
      .filter(([, value]) => typeof value === 'string')
      .map(([, value]) => value));
  });

  const rowsOf = (module, suffix) => Object.entries(module)
    .filter(([key, value]) => key.endsWith(suffix) && Array.isArray(value))
    .flatMap(([, value]) => value);

  it('never reuses an id the baseline seed already owns', () => {
    fixtures.forEach(({ name, module }) => {
      rowsOf(module, 'Opportunities').forEach((row) => {
        expect(baselineIds.has(row.id), `${name}: opportunity ${row.id} collides with a seed id`)
          .to.equal(false);
      });
    });
  });

  it('never reuses an opportunity id across two fixtures', () => {
    const seen = new Map();
    fixtures.forEach(({ name, module }) => {
      rowsOf(module, 'Opportunities').forEach((row) => {
        expect(seen.has(row.id), `${row.id} is in both ${seen.get(row.id)} and ${name}`)
          .to.equal(false);
        seen.set(row.id, name);
      });
    });
    expect(seen.size).to.be.greaterThan(1);
  });

  it('points every suggestion at an opportunity its own fixture declares', () => {
    fixtures.forEach(({ name, module }) => {
      const owned = new Set(rowsOf(module, 'Opportunities').map((row) => row.id));
      rowsOf(module, 'Suggestions').forEach((row) => {
        expect(owned.has(row.opportunity_id), `${name}: orphan suggestion ${row.id}`)
          .to.equal(true);
      });
    });
  });

  /*
   * These fixtures are CAPTURED from production, so the ids in them were real primary keys. The
   * capture tool synthesises ids now, but the committed files predate that, and two reviews found
   * ~200 raw production UUIDs still in them, including the site id inside real S3 scrape keys.
   * They were rewritten; this keeps them rewritten, because the next captured fixture is the easy
   * place to reintroduce them and nothing else would notice.
   *
   * The test is on SHAPE rather than a list of known-bad values, since the point is to catch ids
   * nobody has seen yet. Synthetic ids are repetitive (at most 8 distinct hex characters across
   * the whole id); every production id found in these fixtures had at least 11, so the margin is
   * wide and not a coincidence of the current data.
   */
  it('carries no production-shaped id in any fixture', () => {
    const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[1-7][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
    let seen = 0;
    fixtures.forEach(({ name, file }) => {
      const text = readFileSync(file, 'utf8');
      [...text.matchAll(UUID)].forEach(([id]) => {
        seen += 1;
        const distinct = new Set(id.replace(/-/g, '').toLowerCase()).size;
        expect(
          distinct,
          `${name}: ${id} looks like a real production id (${distinct} distinct hex characters). `
          + 'Captured fixtures must carry synthetic ids: regenerate with capture-fixture.mjs, or '
          + 'map the ids consistently across every fixture that references them.',
        ).to.be.at.most(8);
      });
    });
    // Not vacuous: the fixtures do contain ids, so a broken reader cannot make this pass.
    expect(seen, 'found no ids at all, so this guard proved nothing').to.be.greaterThan(50);
  });

  it('keeps the private markers the view suites assert are never served', () => {
    fixtures.forEach(({ name, module }) => {
      const opportunities = rowsOf(module, 'Opportunities');
      expect(opportunities, name).to.not.be.empty;
      opportunities.forEach((row) => {
        expect(row.updated_by, `${name}: ${row.id}`).to.equal('private-seeder');
      });
    });
  });
});
