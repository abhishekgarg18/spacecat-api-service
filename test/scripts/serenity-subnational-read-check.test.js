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
import sinon from 'sinon';
import sinonChai from 'sinon-chai';

import {
  baselineGeoOf,
  checkWorkspace,
  checkWorkspaces,
  exitCodeOf,
  parseWorkspaceIds,
} from '../../scripts/serenity-subnational-read-check.mjs';
import { clearLocationSearchCache } from '../../src/support/serenity/location-search.js';
import { SerenityTransportError } from '../../src/support/serenity/serenity-transport-error.js';

use(sinonChai);

const WS = 'workspace-1';

function project({
  id, locationId = null, locationName = null, country = null, language = 'en', createdAt,
}) {
  return {
    id,
    ...(createdAt ? { created_at: createdAt } : {}),
    settings: {
      ai: {
        location: { id: locationId, name: locationName },
        ...(country ? { country: { code: country } } : {}),
        language: { name: language },
      },
    },
  };
}

describe('serenity-subnational-read-check (LLMO-10149 merge gate)', () => {
  let sandbox;
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    clearLocationSearchCache();
  });
  afterEach(() => {
    sandbox.restore();
    clearLocationSearchCache();
  });

  const transportFor = (items, locations = []) => ({
    listProjects: sandbox.stub().resolves({ items, total: items.length }),
    searchLocations: sandbox.stub().resolves(locations),
  });

  it('reports no difference for country projects, with and without a location ID', async () => {
    const transport = transportFor([
      project({ id: 'us', locationId: 2840 }),
      project({ id: 'de', locationId: 2276, language: 'de' }),
      project({
        id: 'ch', locationName: 'Switzerland', country: 'ch', language: 'de',
      }),
    ]);
    const { differences, counts } = await checkWorkspace(transport, WS);
    expect(differences).to.deep.equal([]);
    expect(counts).to.include({
      projects: 3, lookups: 0, country: 3, subnational: 0,
    });
    expect(baselineGeoOf(project({ id: 'x', country: 'ch' }))).to.equal(2756);
  });

  it('reports every difference a sub-national project causes', async () => {
    // Before PR-1, a null-ID project read as its country, and as the oldest it owned the slice.
    const iowa = project({
      id: 'iowa', locationName: 'Iowa, United States', country: 'us', createdAt: '2026-01-01T00:00:00Z',
    });
    const us = project({ id: 'us', locationId: 2840, createdAt: '2026-06-01T00:00:00Z' });
    const transport = transportFor([iowa, us], [{
      id: 21145, name: 'Iowa, United States', type: 'state', country_code: 'US',
    }]);
    const { differences, counts } = await checkWorkspace(transport, WS);
    expect(counts).to.include({ lookups: 1, subnational: 1, country: 1 });
    expect(differences.map((d) => d.field)).to.have.members([
      'geoTargetId', 'label', 'list', 'selection', 'selection',
    ]);
    expect(differences.filter((d) => d.field === 'selection').map((d) => [d.selector, d.before, d.after]))
      .to.have.deep.members([['buildSliceProjectMap', 'iowa', 'us'], ['resolveProject', 'iowa', 'us']]);
    expect(exitCodeOf({ totals: { checked: 1 }, differences, notChecked: [] })).to.equal(1);
  });

  it('reports an unreadable workspace as not checked, never as a pass', async () => {
    const readable = transportFor([project({ id: 'us', locationId: 2840 })]);
    const transport = {
      listProjects: sandbox.stub().callsFake((workspaceId, page) => (workspaceId === 'denied'
        ? Promise.reject(new SerenityTransportError(403, 'forbidden'))
        : readable.listProjects(workspaceId, page))),
      searchLocations: readable.searchLocations,
    };
    const report = await checkWorkspaces(transport, ['denied', WS]);
    expect(report.totals).to.include({ workspaces: 2, checked: 1, projects: 1 });
    expect(report.notChecked).to.deep.equal([{ workspaceId: 'denied', status: 403, error: 'forbidden' }]);
    expect(report.differences).to.deep.equal([]);
    expect(exitCodeOf(report)).to.equal(3);
    expect(exitCodeOf({ totals: { checked: 1 }, notChecked: [], differences: [] })).to.equal(0);
  });

  it('never passes a run that checked no workspace', async () => {
    const report = await checkWorkspaces(transportFor([]), []);
    expect(report.totals).to.include({ workspaces: 0, checked: 0 });
    expect(exitCodeOf(report)).to.equal(3);
  });

  it('reads an empty --workspace-ids selection as naming no workspace', () => {
    expect(parseWorkspaceIds(' , ,')).to.deep.equal([]);
    expect(parseWorkspaceIds('')).to.deep.equal([]);
    expect(parseWorkspaceIds(' A ,b,')).to.deep.equal(['a', 'b']);
  });
});
