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
import {
  applyBrandClaimsSync,
  listPaidBrandClaimsPairs,
  parseExcludedOrgIds,
  planBrandClaimsSync,
} from '../../src/support/brand-claims-sync.js';
import { createFakePostgrest } from '../fixtures/brand-claims-postgrest.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const ORG_X = '22222222-2222-4222-8222-222222222222';
const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const BRAND_A = 'a0000000-0000-4000-8000-000000000001';
const BRAND_B = 'b0000000-0000-4000-8000-000000000002';
const BRAND_C = 'c0000000-0000-4000-8000-000000000003';
const ORG_TRIAL = '33333333-3333-4333-8333-333333333333';
const ORG_ASO = '44444444-4444-4444-8444-444444444444';
const SITE_T = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const SITE_P = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const tables = () => ({
  entitlements: [
    {
      id: 'e1', organization_id: ORG.toUpperCase(), product_code: 'LLMO', tier: 'PAID',
    },
    {
      id: 'e2', organization_id: ORG_X, product_code: 'LLMO', tier: 'PAID',
    },
    {
      id: 'e3', organization_id: ORG, product_code: 'LLMO', tier: 'FREE_TRIAL',
    },
    {
      id: 'e4', organization_id: ORG_TRIAL, product_code: 'LLMO', tier: 'FREE_TRIAL',
    },
    {
      id: 'e5', organization_id: ORG_ASO, product_code: 'ASO', tier: 'PAID',
    },
  ],
  site_enrollments: [
    { id: 's1', site_id: SITE_A, entitlement_id: 'e1' },
    { id: 's2', site_id: SITE_B, entitlement_id: 'e1' },
    { id: 's3', site_id: SITE_C, entitlement_id: 'e2' },
    { id: 's4', site_id: SITE_T, entitlement_id: 'e4' },
    { id: 's5', site_id: SITE_P, entitlement_id: 'e5' },
  ],
  brands: [
    {
      id: BRAND_A, name: 'A', site_id: SITE_A, organization_id: ORG, brand_claims_enabled: true, status: 'active',
    },
    {
      id: BRAND_B, name: 'B', site_id: SITE_B.toUpperCase(), organization_id: ORG, brand_claims_enabled: false, status: 'active',
    },
    {
      id: BRAND_C, name: 'C', site_id: SITE_C, organization_id: ORG_X, brand_claims_enabled: false, status: 'active',
    },
    {
      id: 'd0000000-0000-4000-8000-000000000004', name: 'Not enrolled', site_id: SITE_C, organization_id: ORG, brand_claims_enabled: false, status: 'active',
    },
    {
      id: 'e0000000-0000-4000-8000-000000000005', name: 'Inactive', site_id: SITE_A, organization_id: ORG, brand_claims_enabled: false, status: 'deleted',
    },
    {
      id: 'f0000000-0000-4000-8000-000000000006', name: 'No site', site_id: null, organization_id: ORG, brand_claims_enabled: false, status: 'active',
    },
    {
      id: '70000000-0000-4000-8000-000000000007', name: 'Trial only', site_id: SITE_T, organization_id: ORG_TRIAL, brand_claims_enabled: false, status: 'active',
    },
    {
      id: '80000000-0000-4000-8000-000000000008', name: 'ASO paid', site_id: SITE_P, organization_id: ORG_ASO, brand_claims_enabled: false, status: 'active',
    },
  ],
});

describe('brand-claims-sync', () => {
  let sandbox;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('parseExcludedOrgIds', () => {
    it('parses a comma or space separated list in lowercase', () => {
      expect([...parseExcludedOrgIds(` ${SITE_A.toUpperCase()}, ${ORG_X}\n`)])
        .to.deep.equal([SITE_A, ORG_X]);
    });

    it('returns an empty set for an empty value', () => {
      expect(parseExcludedOrgIds(undefined).size).to.equal(0);
      expect(parseExcludedOrgIds('').size).to.equal(0);
    });
  });

  describe('listPaidBrandClaimsPairs', () => {
    it('lists active enrolled brands of PAID organizations', async () => {
      const client = createFakePostgrest(tables());
      const pairs = await listPaidBrandClaimsPairs(client);
      expect(pairs).to.deep.equal([
        {
          siteId: SITE_A, brandId: BRAND_A, organizationId: ORG, brandName: 'A', flagEnabled: true,
        },
        {
          siteId: SITE_B, brandId: BRAND_B, organizationId: ORG, brandName: 'B', flagEnabled: false,
        },
        {
          siteId: SITE_C, brandId: BRAND_C, organizationId: ORG_X, brandName: 'C', flagEnabled: false,
        },
      ]);
    });

    it('skips excluded organizations', async () => {
      const client = createFakePostgrest(tables());
      const pairs = await listPaidBrandClaimsPairs(client, { excludedOrgIds: new Set([ORG_X]) });
      expect(pairs.map((p) => p.brandId)).to.deep.equal([BRAND_A, BRAND_B]);
    });

    it('reads every page', async () => {
      const data = tables();
      data.site_enrollments = Array.from({ length: 1001 }, (_, i) => ({ id: `x${i}`, site_id: SITE_C, entitlement_id: 'e2' }))
        .concat(data.site_enrollments);
      const client = createFakePostgrest(data);
      const pairs = await listPaidBrandClaimsPairs(client);
      expect(pairs).to.have.length(3);
      expect(client.calls.filter((c) => c.table === 'site_enrollments')).to.have.length(2);
    });

    it('splits ID filters into chunks of 50 and reads the last chunk', async () => {
      const id = (prefix, i) => `${prefix}${String(i).padStart(7, '0')}-0000-4000-8000-000000000000`;
      const data = { entitlements: [], site_enrollments: [], brands: [] };
      for (let i = 0; i < 51; i += 1) {
        data.entitlements.push({
          id: `e${i}`, organization_id: id('1', i), product_code: 'LLMO', tier: 'PAID',
        });
        data.site_enrollments.push({ id: `s${i}`, site_id: id('2', i), entitlement_id: `e${i}` });
        data.brands.push({
          id: id('3', i), name: `B${i}`, site_id: id('2', i), organization_id: id('1', i), status: 'active',
        });
      }
      const client = createFakePostgrest(data);
      const pairs = await listPaidBrandClaimsPairs(client);
      expect(pairs).to.have.length(51);
      const inLists = client.calls.flatMap((c) => c.inValues);
      expect(inLists).to.have.length(4);
      inLists.forEach((values) => expect(values.length).to.be.at.most(50));
    });

    it('returns no pairs when there are no PAID entitlements', async () => {
      const client = createFakePostgrest({ entitlements: [] });
      expect(await listPaidBrandClaimsPairs(client)).to.deep.equal([]);
    });

    it('throws when a read fails', async () => {
      const client = createFakePostgrest(tables(), { errors: { site_enrollments: { message: 'boom' } } });
      await expect(listPaidBrandClaimsPairs(client)).to.be.rejectedWith('Brand Claims sync could not read site enrollments: boom');
    });

    it('treats a null page as empty', async () => {
      const client = createFakePostgrest(tables());
      const original = client.from;
      client.from = (table) => {
        const builder = original(table);
        if (table === 'entitlements') {
          builder.range = () => Promise.resolve({ data: null, error: null });
        }
        return builder;
      };
      expect(await listPaidBrandClaimsPairs(client)).to.deep.equal([]);
    });
  });

  describe('planBrandClaimsSync', () => {
    it('reports missing targets, flags off and extra targets', () => {
      const pairs = [
        { siteId: SITE_A, brandId: BRAND_A, flagEnabled: true },
        { siteId: SITE_B, brandId: BRAND_B, flagEnabled: false },
        { siteId: SITE_C, brandId: BRAND_C, flagEnabled: false },
      ];
      const configuration = {
        getJobTargets: () => [
          { siteId: SITE_A.toUpperCase(), brandId: BRAND_A },
          { siteId: SITE_C, brandId: BRAND_C },
          { siteId: SITE_T, brandId: BRAND_C },
          { siteId: SITE_C, brandId: BRAND_C },
        ],
      };
      const plan = planBrandClaimsSync(configuration, pairs);
      expect(plan.missing).to.deep.equal([pairs[1]]);
      expect(plan.flagsOff).to.deep.equal([pairs[1], pairs[2]]);
      expect(plan.extras).to.deep.equal([{ siteId: SITE_T, brandId: BRAND_C }]);
      expect(plan.pairs).to.equal(pairs);
    });
  });

  describe('applyBrandClaimsSync', () => {
    let configuration;
    let context;
    let client;
    const site = (id, org = ORG) => ({
      getId: () => id.toUpperCase(),
      getOrganizationId: () => org,
    });
    const pairA = {
      siteId: SITE_A, brandId: BRAND_A, organizationId: ORG, flagEnabled: true,
    };
    const pairB = {
      siteId: SITE_B, brandId: BRAND_B, organizationId: ORG, flagEnabled: false,
    };
    const pairC = {
      siteId: SITE_C, brandId: BRAND_C, organizationId: ORG_X, flagEnabled: false,
    };

    const build = (sites, clientOptions) => {
      client = createFakePostgrest(tables(), clientOptions);
      configuration = {
        hasJobTargets: sandbox.stub().returns(true),
        getJobTargets: sandbox.stub().returns([]),
        isHandlerEnabledForSite: sandbox.stub().returns(false),
        addJobTarget: sandbox.stub().returns(true),
        enableHandlerForSite: sandbox.stub(),
        save: sandbox.stub().resolves(),
      };
      context = {
        dataAccess: {
          services: { postgrestClient: client },
          Site: { batchGetByKeys: sandbox.stub().resolves({ data: sites }) },
          Configuration: { findLatest: sandbox.stub().resolves(configuration) },
        },
      };
    };

    it('sets flags, adds targets and saves once', async () => {
      build([site(SITE_A), site(SITE_B), site(SITE_C, ORG_X)]);
      const result = await applyBrandClaimsSync(context, {
        missing: [pairA, pairB, pairC], flagsOff: [pairB, pairC],
      }, { updatedBy: 'slack:U1' });

      expect(result).to.deep.equal({
        flagsSet: 2, flagFailed: [], added: 3, skipped: [],
      });
      const update = client.calls.find((c) => c.update);
      expect(update.update).to.deep.equal({ brand_claims_enabled: true, updated_by: 'slack:U1' });
      sinon.assert.calledOnceWithExactly(
        context.dataAccess.Site.batchGetByKeys,
        [{ siteId: SITE_A }, { siteId: SITE_B }, { siteId: SITE_C }],
      );
      sinon.assert.calledWith(configuration.addJobTarget, 'brand-claims', { siteId: SITE_B.toUpperCase(), brandId: BRAND_B });
      sinon.assert.callCount(configuration.enableHandlerForSite, 3);
      sinon.assert.calledOnce(configuration.save);
    });

    it('repairs the flag of a pair that already has a target', async () => {
      build([site(SITE_B)]);
      const result = await applyBrandClaimsSync(context, { missing: [], flagsOff: [pairB] });
      expect(result).to.deep.equal({
        flagsSet: 1, flagFailed: [], added: 0, skipped: [],
      });
      sinon.assert.notCalled(context.dataAccess.Configuration.findLatest);
    });

    it('sets no flag for a pair whose site is in another organization', async () => {
      build([site(SITE_B, ORG_X)]);
      const result = await applyBrandClaimsSync(context, { missing: [pairB], flagsOff: [pairB] });
      expect(client.calls.some((c) => c.update)).to.equal(false);
      expect(result.flagsSet).to.equal(0);
      expect(result.flagFailed).to.deep.equal([]);
      expect(result.skipped).to.have.length(1);
    });

    it('adds no target for a pair whose flag was not set', async () => {
      build([site(SITE_A), site(SITE_B)], { updatedIds: [] });
      const result = await applyBrandClaimsSync(context, {
        missing: [pairA, pairB], flagsOff: [pairB],
      });
      expect(result.flagsSet).to.equal(0);
      expect(result.flagFailed).to.deep.equal([pairB]);
      expect(result.added).to.equal(1);
      sinon.assert.calledOnceWithExactly(
        configuration.addJobTarget,
        'brand-claims',
        { siteId: SITE_A.toUpperCase(), brandId: BRAND_A },
      );
      sinon.assert.calledOnceWithExactly(
        context.dataAccess.Site.batchGetByKeys,
        [{ siteId: SITE_A }, { siteId: SITE_B }],
      );
    });

    it('updates brand flags in chunks of 50 and processes the last chunk', async () => {
      const id = (i) => `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`;
      const pairs = Array.from({ length: 51 }, (_, i) => ({
        siteId: SITE_A, brandId: id(i), organizationId: ORG, flagEnabled: false,
      }));
      build([site(SITE_A)]);
      client = createFakePostgrest({
        brands: pairs.map((pair) => ({ id: pair.brandId, status: 'active' })),
      });
      context.dataAccess.services.postgrestClient = client;

      const result = await applyBrandClaimsSync(context, { missing: [], flagsOff: pairs });

      const updates = client.calls.filter((c) => c.update);
      expect(updates.map((c) => c.inValues[0].length)).to.deep.equal([50, 1]);
      expect(updates[1].inValues[0]).to.deep.equal([pairs[50].brandId]);
      expect(result.flagsSet).to.equal(51);
      expect(result.flagFailed).to.deep.equal([]);
    });

    it('skips a missing site, a site in another org and a failed target', async () => {
      build([site(SITE_A, ORG_X), site(SITE_B)]);
      configuration.addJobTarget.throws(new Error('bad target'));
      const ready = [pairA, { ...pairB, flagEnabled: true }, { ...pairC, flagEnabled: true }];
      const result = await applyBrandClaimsSync(context, { missing: ready, flagsOff: [] });
      expect(result.added).to.equal(0);
      expect(result.skipped.map((s) => s.reason)).to.deep.equal([
        'site not found or in another organization',
        'site not found or in another organization',
        'bad target',
      ]);
      sinon.assert.notCalled(configuration.save);
    });

    it('does not save when nothing changes', async () => {
      build([site(SITE_A)]);
      configuration.addJobTarget.returns(false);
      configuration.isHandlerEnabledForSite.returns(true);
      const result = await applyBrandClaimsSync(context, { missing: [pairA], flagsOff: [] });
      expect(result.added).to.equal(0);
      sinon.assert.notCalled(configuration.save);
    });

    it('does not load sites when no pair is ready', async () => {
      build(null);
      const result = await applyBrandClaimsSync(context, { missing: [], flagsOff: [] });
      expect(result).to.deep.equal({
        flagsSet: 0, flagFailed: [], added: 0, skipped: [],
      });
      sinon.assert.notCalled(context.dataAccess.Site.batchGetByKeys);
      sinon.assert.notCalled(context.dataAccess.Configuration.findLatest);
    });

    it('treats a null site list as empty', async () => {
      build(null);
      const result = await applyBrandClaimsSync(context, { missing: [pairA], flagsOff: [] });
      expect(result.skipped).to.have.length(1);
    });

    it('treats a null update result as no flag set', async () => {
      build([site(SITE_A), site(SITE_B)]);
      client.from = (table) => {
        const builder = createFakePostgrest(tables()).from(table);
        builder.then = (resolve) => resolve({ data: null, error: null });
        return builder;
      };
      context.dataAccess.services.postgrestClient = client;
      const result = await applyBrandClaimsSync(context, { missing: [pairA], flagsOff: [pairB] });
      expect(result.flagsSet).to.equal(0);
      expect(result.flagFailed).to.deep.equal([pairB]);
      expect(result.added).to.equal(1);
      sinon.assert.calledOnceWithExactly(
        configuration.addJobTarget,
        'brand-claims',
        { siteId: SITE_A.toUpperCase(), brandId: BRAND_A },
      );
    });

    it('throws when the flag update fails', async () => {
      build([site(SITE_B)], { errors: { 'brands:update': { message: 'denied' } } });
      await expect(applyBrandClaimsSync(context, { missing: [pairB], flagsOff: [pairB] }))
        .to.be.rejectedWith('Brand Claims sync could not update brand flags: denied');
      sinon.assert.notCalled(context.dataAccess.Configuration.findLatest);
    });
  });
});
