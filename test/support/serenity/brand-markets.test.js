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
import chaiAsPromised from 'chai-as-promised';

import {
  buildBrandMarketsResponse, readBrandProjectIdentities,
} from '../../../src/support/serenity/brand-markets.js';

use(sinonChai);
use(chaiAsPromised);

function makeRow({ geoTargetId, languageCode, semrushProjectId }) {
  return {
    getGeoTargetId: () => geoTargetId,
    getLanguageCode: () => languageCode,
    getSemrushProjectId: () => semrushProjectId,
  };
}

function fakeLog() {
  return {
    info: sinon.stub(),
    warn: sinon.stub(),
    error: sinon.stub(),
  };
}

describe('brand-markets.js', () => {
  let log;

  beforeEach(() => {
    log = fakeLog();
  });

  describe('stored project identity projection', () => {
    const brandId = '11111111-1111-4111-8111-111111111111';
    const organizationId = '22222222-2222-4222-8222-222222222222';
    const rootWorkspaceId = '33333333-3333-4333-8333-333333333333';
    const workspaceId = '44444444-4444-4444-8444-444444444444';
    const secondWorkspace = '55555555-5555-4555-8555-555555555555';
    const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const secondProject = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const options = {
      brandId, organizationId, rootWorkspaceId, serenityV2: true,
    };
    let rows;
    let inventory;
    let brandResult;
    let query;
    let client;

    beforeEach(() => {
      rows = [{
        brand_id: brandId,
        semrush_project_id: projectId,
        semrush_workspace_id: workspaceId,
        deleted_at: null,
      }];
      inventory = { data: rows, error: null, count: 1 };
      brandResult = {
        data: {
          id: brandId, organization_id: organizationId, semrush_sub_workspace_id: workspaceId,
        },
        error: null,
      };
      query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        is: sinon.stub().callsFake(async () => inventory),
        maybeSingle: sinon.stub().callsFake(async () => brandResult),
      };
      client = { from: sinon.stub().returns(query) };
    });

    it('returns v2 projects across shared and distinct workspaces without locale metadata', async () => {
      rows.unshift(
        { ...rows[0], semrush_project_id: secondProject, semrush_workspace_id: secondWorkspace },
        { ...rows[0], semrush_project_id: organizationId },
      );
      inventory.count = rows.length;
      expect(await readBrandProjectIdentities(client, options)).to.deep.equal({
        projects: [
          { semrushProjectId: organizationId, semrushWorkspaceId: workspaceId },
          { semrushProjectId: projectId, semrushWorkspaceId: workspaceId },
          { semrushProjectId: secondProject, semrushWorkspaceId: secondWorkspace },
        ],
      });
      expect(client.from).to.have.been.calledOnceWithExactly('brand_to_semrush_projects');
      const columns = 'brand_id,semrush_project_id,semrush_workspace_id,deleted_at';
      expect(query.select).to.have.been.calledWith(columns, { count: 'exact' });
      expect(query.eq).to.have.been.calledWith('brand_id', brandId);
      expect(query.is).to.have.been.calledWith('deleted_at', null);
    });

    it('uses the v1 brand binding rather than missing, root or divergent row workspaces', async () => {
      rows[0].semrush_workspace_id = null;
      rows.push({
        ...rows[0], semrush_project_id: secondProject, semrush_workspace_id: rootWorkspaceId,
      });
      inventory.count = rows.length;
      expect(await readBrandProjectIdentities(client, { ...options, serenityV2: false }))
        .to.deep.equal({
          projects: [
            { semrushProjectId: projectId, semrushWorkspaceId: workspaceId },
            { semrushProjectId: secondProject, semrushWorkspaceId: workspaceId },
          ],
        });
      expect(query.eq).to.have.been.calledWith('organization_id', organizationId);
    });

    [false, true].forEach((serenityV2) => {
      it(`returns confirmed empty without synthesizing a binding, serenityV2=${serenityV2}`, async () => {
        inventory = { data: [], error: null, count: 0 };
        expect(await readBrandProjectIdentities(client, {
          ...options, serenityV2, rootWorkspaceId: null,
        })).to.deep.equal({ projects: [] });
        expect(client.from).to.have.been.calledOnce;
      });
    });

    [
      { semrush_workspace_id: null },
      { semrush_workspace_id: 'broken' },
      { semrush_workspace_id: rootWorkspaceId },
      { semrush_project_id: 'broken' },
      { brand_id: organizationId },
      { deleted_at: '2026-01-01T00:00:00Z' },
    ].forEach((changes) => {
      it(`refuses invalid v2 identities: ${JSON.stringify(changes)}`, async () => {
        Object.assign(rows[0], changes);
        await expect(readBrandProjectIdentities(client, options)).to.be.rejected
          .and.eventually.have.property('status', 409);
      });
    });

    it('refuses duplicate projects even when mapped into different workspaces', async () => {
      rows.push({ ...rows[0], semrush_workspace_id: secondWorkspace });
      inventory.count = rows.length;
      await expect(readBrandProjectIdentities(client, options)).to.be.rejected
        .and.eventually.have.property('status', 409);
    });

    [null, 'broken', rootWorkspaceId].forEach((pointer) => {
      it(`does not synthesize a missing, malformed or root v1 brand binding: ${pointer}`, async () => {
        brandResult.data.semrush_sub_workspace_id = pointer;
        await expect(readBrandProjectIdentities(client, { ...options, serenityV2: false }))
          .to.be.rejected.and.eventually.have.property('status', 409);
      });
    });

    it('refuses an unavailable organization root for a nonempty inventory', async () => {
      await expect(readBrandProjectIdentities(client, { ...options, rootWorkspaceId: null }))
        .to.be.rejected.and.eventually.have.property('status', 503);
    });

    [
      { data: null, error: null, count: 0 },
      { data: [], error: { message: 'unavailable' }, count: 0 },
      { data: [], error: null, count: 1 },
      { data: [], error: null, count: null },
    ].forEach((result) => {
      it(`refuses incomplete inventory: ${JSON.stringify(result)}`, async () => {
        inventory = result;
        await expect(readBrandProjectIdentities(client, options)).to.be.rejected
          .and.eventually.have.property('status', 503);
      });
    });

    it('maps rejected storage reads to explicit unavailability', async () => {
      query.is.rejects(new Error('connection lost'));
      await expect(readBrandProjectIdentities(client, options)).to.be.rejected
        .and.eventually.have.property('status', 503);
    });

    it('refuses a v1 brand that disappeared or moved out of the authorized organization', async () => {
      brandResult.data.organization_id = workspaceId;
      await expect(readBrandProjectIdentities(client, { ...options, serenityV2: false }))
        .to.be.rejected.and.eventually.have.property('status', 409);
      brandResult.data = null;
      await expect(readBrandProjectIdentities(client, { ...options, serenityV2: false }))
        .to.be.rejected.and.eventually.have.property('status', 409);
    });

    it('distinguishes an unreadable v1 binding from an invalid binding', async () => {
      brandResult.error = { message: 'unavailable' };
      await expect(readBrandProjectIdentities(client, { ...options, serenityV2: false }))
        .to.be.rejected.and.eventually.have.property('status', 503);
      query.maybeSingle.rejects(new Error('connection lost'));
      await expect(readBrandProjectIdentities(client, { ...options, serenityV2: false }))
        .to.be.rejected.and.eventually.have.property('status', 503);
    });
  });

  it('maps country geoTargetIds to ISO region codes, preserving order and passing fields through', () => {
    const rows = [
      makeRow({ geoTargetId: 2356, languageCode: 'en' }),
      makeRow({ geoTargetId: 2840, languageCode: 'en' }),
      makeRow({ geoTargetId: 2826, languageCode: 'en' }),
    ];

    const result = buildBrandMarketsResponse(rows, log);

    expect(result).to.deep.equal({
      markets: [
        { region: 'IN', languageCode: 'en', geoTargetId: 2356 },
        { region: 'US', languageCode: 'en', geoTargetId: 2840 },
        { region: 'GB', languageCode: 'en', geoTargetId: 2826 },
      ],
    });
    expect(log.warn).not.to.have.been.called;
  });

  it('carries exact project IDs only when the discovery read opts in', () => {
    const rows = [
      makeRow({ geoTargetId: 2356, languageCode: 'en', semrushProjectId: 'project-in' }),
      makeRow({ geoTargetId: 2840, languageCode: 'en', semrushProjectId: 'project-us' }),
    ];
    const legacy = buildBrandMarketsResponse(rows, log);
    const discovery = buildBrandMarketsResponse(rows, log, { includeProjectId: true });

    expect(legacy.markets).to.deep.equal([
      { region: 'IN', languageCode: 'en', geoTargetId: 2356 },
      { region: 'US', languageCode: 'en', geoTargetId: 2840 },
    ]);
    expect(discovery.markets).to.deep.equal([
      { ...legacy.markets[0], semrushProjectId: 'project-in' },
      { ...legacy.markets[1], semrushProjectId: 'project-us' },
    ]);
    expect(log.warn).not.to.have.been.called;
  });

  it('skips a non-country geoTargetId row and warns once, keeping the country row', () => {
    const rows = [
      makeRow({ geoTargetId: 1023191, languageCode: 'en' }), // sub-national — not a whole country
      makeRow({ geoTargetId: 2840, languageCode: 'en' }),
    ];

    const result = buildBrandMarketsResponse(rows, log);

    expect(result.markets).to.have.lengthOf(1);
    expect(result.markets[0]).to.deep.equal({
      region: 'US', languageCode: 'en', geoTargetId: 2840,
    });
    expect(log.warn).to.have.been.calledOnce;
  });

  it('skips multiple non-country rows and warns once with the total count', () => {
    const rows = [
      makeRow({ geoTargetId: 1023191, languageCode: 'en' }),
      makeRow({ geoTargetId: 1023192, languageCode: 'en' }),
      makeRow({ geoTargetId: 2840, languageCode: 'en' }),
    ];

    const result = buildBrandMarketsResponse(rows, log);

    expect(result.markets).to.have.lengthOf(1);
    expect(log.warn).to.have.been.calledOnce;
    expect(log.warn.firstCall.args[0]).to.match(/skipped 2 row/);
  });

  it('skips a row with a null, empty, or whitespace-only languageCode', () => {
    const rows = [
      makeRow({ geoTargetId: 2356, languageCode: null }),
      makeRow({ geoTargetId: 2840, languageCode: '' }),
      makeRow({ geoTargetId: 2826, languageCode: '   ' }),
      makeRow({ geoTargetId: 2276, languageCode: 'de' }),
    ];

    const result = buildBrandMarketsResponse(rows, log);

    expect(result.markets).to.deep.equal([
      { region: 'DE', languageCode: 'de', geoTargetId: 2276 },
    ]);
    expect(log.warn).to.have.been.calledOnce;
    expect(log.warn.firstCall.args[0]).to.match(/skipped 3 row/);
  });

  it('trims a padded languageCode before emitting it', () => {
    const rows = [makeRow({ geoTargetId: 2356, languageCode: ' en ' })];

    const result = buildBrandMarketsResponse(rows, log);

    expect(result.markets).to.deep.equal([
      { region: 'IN', languageCode: 'en', geoTargetId: 2356 },
    ]);
    expect(log.warn).not.to.have.been.called;
  });

  it('includes the brandId and skipped geoTargetIds in the skip warning', () => {
    const rows = [makeRow({ geoTargetId: 1023191, languageCode: 'en' })];

    buildBrandMarketsResponse(rows, log, { brandId: 'brand-xyz' });

    expect(log.warn).to.have.been.calledOnce;
    const msg = log.warn.firstCall.args[0];
    expect(msg).to.include('brand-xyz');
    expect(msg).to.include('1023191');
  });

  it('returns an empty markets array for an empty rows array', () => {
    expect(buildBrandMarketsResponse([], log)).to.deep.equal({ markets: [] });
    expect(log.warn).not.to.have.been.called;
  });

  it('returns an empty markets array for undefined rows', () => {
    expect(buildBrandMarketsResponse(undefined, log)).to.deep.equal({ markets: [] });
    expect(log.warn).not.to.have.been.called;
  });
});
