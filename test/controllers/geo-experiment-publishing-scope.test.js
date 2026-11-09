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
import sinon from 'sinon';
import SuggestionsController from '../../src/controllers/suggestions.js';
import AccessControlUtil from '../../src/support/access-control-util.js';

const SITE_ID = '33333333-3333-4333-b333-333333333333';
const ORG_ID = '11111111-1111-4111-b111-111111111111';
const BRAND_ID = 'a1111111-1111-4111-b111-111111111111';
const EXPERIMENT_ID = 'ea111111-1111-4111-b111-111111111111';

describe('GeoExperiment publishing scope', () => {
  let sandbox;
  let context;
  let query;
  let access;
  let experiment;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    access = { hasAccess: sandbox.stub().resolves(true) };
    sandbox.stub(AccessControlUtil, 'fromContext').returns(access);
    query = {
      select: sandbox.stub().returnsThis(),
      eq: sandbox.stub().returnsThis(),
      maybeSingle: sandbox.stub().resolves({
        data: {
          id: BRAND_ID, status: 'active', site_id: SITE_ID, brand_sites: [],
        },
        error: null,
      }),
    };
    experiment = {
      getId: () => EXPERIMENT_ID,
      getSiteId: () => SITE_ID,
      getOpportunityId: () => null,
      getType: () => 'onsite_opportunity_deployment',
      getName: () => 'Publishing scope',
      getStatus: () => 'GENERATING_BASELINE',
      getPhase: () => 'pre_analysis_started',
      getPreScheduleId: () => '075919a2-60a6-46da-936a-62a401e1fb32',
      getPostScheduleId: () => null,
      getSuggestionIds: () => [],
      getPromptsCount: () => 0,
      getPromptsLocation: () => null,
      getMetadata: () => ({ brandId: BRAND_ID }),
      getError: () => null,
      getStartTime: () => null,
      getEndTime: () => null,
      getUpdatedBy: () => 'test',
      getCreatedAt: () => '2026-01-01T00:00:00.000Z',
      getUpdatedAt: () => '2026-01-01T00:00:00.000Z',
    };
    context = {
      params: { siteId: SITE_ID, geoExperimentId: EXPERIMENT_ID },
      data: { includePublishingScope: 'true' },
      env: {},
      log: { info: sandbox.stub(), error: sandbox.stub() },
      dataAccess: {
        Opportunity: {},
        Suggestion: {},
        Site: { findById: sandbox.stub().resolves({ getOrganizationId: () => ORG_ID }) },
        GeoExperiment: { findById: sandbox.stub().resolves(experiment) },
        services: { postgrestClient: { from: sandbox.stub().returns(query) } },
      },
    };
  });

  afterEach(() => sandbox.restore());

  const read = () => SuggestionsController(context, {}, context.env).getGeoExperiment(context);

  it('returns fresh selected primary membership through the owner-scoped database query', async () => {
    const response = await read();
    expect(response.status).to.equal(200);
    expect(response.headers.get('Cache-Control')).to.equal('no-store');
    expect((await response.json()).publishingScope).to.deep.equal({
      organizationId: ORG_ID, brandId: BRAND_ID, isMember: true,
    });
    expect(query.eq.calledWith('organization_id', ORG_ID)).to.equal(true);
    expect(query.eq.calledWith('id', BRAND_ID)).to.equal(true);
  });

  it('accepts an explicitly selected inactive raw secondary member', async () => {
    query.maybeSingle.resolves({
      data: {
        id: BRAND_ID,
        status: 'ignored',
        site_id: null,
        brand_sites: [{ site_id: SITE_ID }],
      },
      error: null,
    });
    expect((await (await read()).json()).publishingScope.isMember).to.equal(true);
  });

  ['primary', 'raw-secondary'].forEach((membership) => {
    it(`accepts an uppercase selected UUID for ${membership} membership`, async () => {
      experiment.getMetadata = () => ({ brandId: BRAND_ID.toUpperCase() });
      if (membership === 'raw-secondary') {
        query.maybeSingle.resolves({
          data: {
            id: BRAND_ID,
            status: 'ignored',
            site_id: null,
            brand_sites: [{ site_id: SITE_ID }],
          },
          error: null,
        });
      }
      const response = await read();
      expect(response.status).to.equal(200);
      expect((await response.json()).publishingScope).to.deep.equal({
        organizationId: ORG_ID, brandId: BRAND_ID.toUpperCase(), isMember: true,
      });
    });
  });

  it('does not include a supplement or perform membership I/O on ordinary reads', async () => {
    context.data = {};
    const body = await (await read()).json();
    expect(body).not.to.have.property('publishingScope');
    expect(body.prompts).to.equal(null);
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
  });

  it('denies foreign-tenant reads before experiment or membership I/O', async () => {
    access.hasAccess.resolves(false);
    const response = await read();
    expect(response.status).to.equal(403);
    expect(response.headers.get('Cache-Control')).to.equal('no-store');
    expect(context.dataAccess.GeoExperiment.findById.called).to.equal(false);
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
  });

  it('rejects an experiment bound to a different site before membership I/O', async () => {
    experiment.getSiteId = () => '44444444-4444-4444-b444-444444444444';
    expect((await read()).status).to.equal(404);
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
  });

  it('does not infer a brand when the experiment lacks a valid selection', async () => {
    experiment.getMetadata = () => ({ brandId: 'display-brand' });
    expect((await (await read()).json()).publishingScope).to.deep.equal({
      organizationId: ORG_ID, brandId: null, isMember: false,
    });
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
  });

  it('rejects a deleted selected member', async () => {
    query.maybeSingle.resolves({
      data: {
        id: BRAND_ID, status: 'deleted', site_id: SITE_ID, brand_sites: [],
      },
      error: null,
    });
    expect((await (await read()).json()).publishingScope.isMember).to.equal(false);
  });

  ['missing-client', 'database-error', 'malformed-status'].forEach((failure) => {
    it(`returns sanitized non-cacheable unavailability for ${failure}`, async () => {
      if (failure === 'missing-client') {
        context.dataAccess.services.postgrestClient = null;
      } else if (failure === 'database-error') {
        query.maybeSingle.resolves({ data: null, error: { message: 'credentials-canary' } });
      } else {
        query.maybeSingle.resolves({
          data: {
            id: BRAND_ID, status: null, site_id: SITE_ID, brand_sites: [],
          },
          error: null,
        });
      }
      const response = await read();
      expect(response.status).to.equal(503);
      expect(response.headers.get('Cache-Control')).to.equal('no-store');
      expect(await response.json()).to.deep.equal({
        message: 'Experiment publishing scope unavailable',
      });
    });
  });

  it('rejects an invalid option without membership I/O', async () => {
    context.data.includePublishingScope = 'sometimes';
    expect((await read()).status).to.equal(400);
    expect(context.dataAccess.services.postgrestClient.from.called).to.equal(false);
  });
});
