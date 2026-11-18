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

import { expect, use } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

import * as realOnboarding from '../../../src/controllers/llmo/llmo-onboarding.js';
import { deriveIdempotentBrandId } from '../../../src/support/brand-idempotency.js';
import { StateLayerUnavailableError } from '../../../src/support/state-layer-unavailable-error.js';

use(chaiAsPromised);
use(sinonChai);

const ORG = 'a1111111-1111-4111-8111-11111111111a';
const OTHER_ORG = 'b2222222-2222-4222-8222-22222222222b';
const DEFAULT_ORG = 'c3333333-3333-4333-8333-33333333333c';
const DRAFT = 'd4444444-4444-4444-8444-44444444444d';
const OTHER_DRAFT = 'e5555555-5555-4555-8555-55555555555e';
const LEASE = 'f6666666-6666-4666-8666-66666666666f';
const NEW_LEASE = 'a7777777-7777-4777-8777-77777777777a';
const EXISTING_BRAND = 'ab888888-8888-4888-8888-8888888888ab';
const SECOND_BRAND = 'cd999999-9999-4999-8999-9999999999cd';
const CALLER = 'publisher@AdobeID';
const DOMAIN = 'acme-wizard.com';
const BASE_URL = 'https://acme-wizard.com';
const IMS_ORG = 'ims-org@AdobeOrg';
// The same as on main before `stableUuidFromPreimage` was extracted.
const PINNED_IDEMPOTENT_BRAND_ID = '7a172bff-eea6-5c79-8343-2490e10f2660';
const PINNED_DRAFT_BRAND_ID = 'a976a301-708b-5428-8307-3d9d0aac38ea';

// The data folder `generateDataFolder` derives for BASE_URL in dev.
const DATA_FOLDER = 'dev/acme-wizzard-com';
// ASO critical Sites as the module under test sees them.
const criticalSites = [];

describe('new-domain path of the project-creation wizard (U12)', () => {
  let mod;
  let sandbox;
  // Stubs reached through the esmock wrappers below.
  let authorizeLlmoOnboarding;
  let validateSiteNotOnboarded;
  let performLlmoOnboarding;
  let postLlmoAlert;
  let getBrandIdentity;
  let listPrimarySiteOwners;
  let upsertBrand;
  let updateBrand;
  let ensureMarketSite;
  let createWriterPostgrestClient;
  let hasOrgCapability;

  before(async function load() {
    this.timeout(30000);
    mod = await esmock('../../../src/support/serenity/new-domain.js', {
      '../../../src/controllers/llmo/llmo-onboarding.js': {
        ...realOnboarding,
        ASO_CRITICAL_SITES: criticalSites,
        authorizeLlmoOnboarding: (...args) => authorizeLlmoOnboarding(...args),
        validateSiteNotOnboarded: (...args) => validateSiteNotOnboarded(...args),
        performLlmoOnboarding: (...args) => performLlmoOnboarding(...args),
        postLlmoAlert: (...args) => postLlmoAlert(...args),
      },
      '../../../src/support/brands-storage.js': {
        getBrandIdentity: (...args) => getBrandIdentity(...args),
        listPrimarySiteOwners: (...args) => listPrimarySiteOwners(...args),
        upsertBrand: (...args) => upsertBrand(...args),
        updateBrand: (...args) => updateBrand(...args),
      },
      '../../../src/support/serenity/site-linkage.js': {
        ensureMarketSite: (...args) => ensureMarketSite(...args),
      },
      '../../../src/support/data-access.js': {
        createWriterPostgrestClient: (...args) => createWriterPostgrestClient(...args),
      },
      '../../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({ hasOrgCapability: (...args) => hasOrgCapability(...args) }),
        },
      },
    });
  });

  // An in-memory organization: Sites, brands and drafts, with the uniqueness rules the
  // database enforces (`sites.base_url`, brand ID, `(organization_id, name)`, one non-deleted
  // owner of a primary Site without a shared-site qualification).
  let sites;
  let brands;
  let drafts;
  let siteSeq;
  let log;
  let ctx;
  let organization;
  let client;
  let updates;
  let reads;

  const OLD = '2026-01-01T00:00:00.000Z';
  const makeSite = (id, baseURL, organizationId, dataFolder = 'dev/acme', createdAt = OLD) => {
    // A Site onboarded to LLMO has its data folder and an LLMO enrollment.
    const state = { organizationId, dataFolder, enrollment: dataFolder ? 'ACTIVE' : null };
    return {
      state,
      getId: () => id,
      getBaseURL: () => baseURL,
      getOrganizationId: () => state.organizationId,
      getCreatedAt: () => createdAt,
      getConfig: () => ({ getLlmoDataFolder: () => state.dataFolder }),
    };
  };
  const addSite = (id, baseURL, organizationId, dataFolder, createdAt) => {
    const site = makeSite(id, baseURL, organizationId, dataFolder, createdAt);
    sites.set(id, site);
    return site;
  };
  const siteByURL = (url) => [...sites.values()].find((s) => s.getBaseURL() === url) ?? null;
  const addBrand = (brand) => {
    brands.set(brand.id, {
      organizationId: ORG, status: 'active', createdBy: null, ...brand,
    });
  };
  const addDraft = (row) => {
    const draft = {
      id: DRAFT,
      organization_id: ORG,
      new_domain: DOMAIN,
      brand_id: null,
      site_id: null,
      created_brand: false,
      draft_status: 'publishing',
      publish_lease_id: LEASE,
      ...row,
    };
    drafts.set(draft.id, draft);
    return { ...draft };
  };
  const ownBrandId = (draftId = DRAFT, baseURL = BASE_URL) => mod.deriveDraftBrandId(
    ORG,
    draftId,
    baseURL,
  );
  const liveOwners = (siteId) => [...brands.values()]
    .filter((b) => b.siteId === siteId && b.status !== 'deleted');

  // A PostgREST builder for the lease-conditional read or update of the draft.
  const makeClient = () => ({
    from(table) {
      expect(table).to.equal('project_drafts');
      const filters = {};
      let patch = null;
      let columns = null;
      const builder = {
        update(values) {
          patch = values;
          return builder;
        },
        select(selected) {
          columns = selected;
          return builder;
        },
        eq(column, value) {
          filters[column] = value;
          return builder;
        },
        then(resolve, reject) {
          expect(columns).to.equal('id');
          (patch ? updates : reads).push({ patch, filters });
          const row = drafts.get(filters.id);
          if (!row || Object.entries(filters).some(([column, value]) => row[column] !== value)) {
            return Promise.resolve({ data: [], error: null }).then(resolve, reject);
          }
          if (patch) {
            Object.assign(row, patch);
          }
          return Promise.resolve({ data: [{ id: row.id }], error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  });

  const run = (overrides = {}) => mod.resolveNewDomainBrandAndSite({
    ctx,
    orgId: ORG,
    newDomain: DOMAIN,
    callerId: CALLER,
    draft: { ...drafts.get(DRAFT) },
    postgrestClient: client,
    ...overrides,
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    sites = new Map();
    brands = new Map();
    drafts = new Map();
    updates = [];
    reads = [];
    siteSeq = 0;
    log = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    organization = { getId: () => ORG, getImsOrgId: () => IMS_ORG };
    client = makeClient();
    ctx = {
      log,
      env: { ENV: 'dev', AWS_ENV: 'dev', DEFAULT_ORGANIZATION_ID: DEFAULT_ORG },
      dataAccess: {
        Entitlement: {
          allByOrganizationIdAndProductCode: sandbox.stub().callsFake(async (id, product) => (
            id === ORG && product === 'LLMO' ? [{ getId: () => 'llmo-entitlement' }] : [])),
        },
        SiteEnrollment: {
          allBySiteId: sandbox.stub().callsFake(async (siteId) => {
            const status = sites.get(siteId)?.state.enrollment;
            return status ? [{ getEntitlementId: () => 'llmo-entitlement', getStatus: () => status }] : [];
          }),
        },
        Organization: {
          findById: sandbox.stub().callsFake(async (id) => (id === ORG ? organization : null)),
        },
        Site: {
          findById: sandbox.stub().callsFake(async (id) => sites.get(id) ?? null),
          findByBaseURL: sandbox.stub().callsFake(async (url) => siteByURL(url)),
          // `sites.base_url` is unique.
          create: sandbox.stub().callsFake(async ({ baseURL, organizationId }) => {
            if (siteByURL(baseURL)) {
              throw new Error('duplicate key value violates unique constraint "sites_base_url_key"');
            }
            siteSeq += 1;
            return addSite(
              `0000000${siteSeq}-0000-4000-8000-000000000000`,
              baseURL,
              organizationId,
              null,
              new Date().toISOString(),
            );
          }),
        },
      },
      attributes: { authInfo: {} },
    };

    authorizeLlmoOnboarding = sandbox.stub().resolves({
      allowed: true, policy: 'PAID_ONLY', imsOrgId: IMS_ORG, basis: 'paid',
    });
    validateSiteNotOnboarded = sandbox.stub().resolves({ isValid: true });
    // createOrFindSite: finds the Site (moving a never-claimed one), then configures it.
    performLlmoOnboarding = sandbox.stub().callsFake(async ({ baseURL }) => {
      const site = siteByURL(baseURL);
      if (!site) {
        throw new Error('unexpected: onboarding without a Site row');
      }
      site.state.organizationId = ORG;
      site.state.dataFolder = 'dev/acme';
      site.state.enrollment = 'ACTIVE';
      return { siteId: site.getId(), baseURL, organizationId: ORG };
    });
    postLlmoAlert = sandbox.stub().resolves();
    getBrandIdentity = sandbox.stub().callsFake(async (organizationId, brandId) => {
      const brand = brands.get(brandId);
      if (!brand || brand.organizationId !== organizationId) {
        return null;
      }
      return {
        id: brand.id, name: brand.name, baseSiteId: brand.siteId ?? null, status: brand.status,
      };
    });
    listPrimarySiteOwners = sandbox.stub().callsFake(async (organizationId, siteId) => (
      liveOwners(siteId)
        .filter((b) => b.organizationId === organizationId)
        .map((b) => ({ id: b.id, semrush_sub_workspace_id: null }))));
    upsertBrand = sandbox.stub().callsFake(async ({
      organizationId, brand, forceBrandId, createdBy,
    }) => {
      const conflict = (code) => Object.assign(new Error(code), { status: 409, code });
      if (brands.has(forceBrandId)) {
        throw conflict('brand_id_conflict');
      }
      if ([...brands.values()].some((b) => b.organizationId === organizationId
        && b.name === brand.name)) {
        throw conflict('brand_name_conflict');
      }
      if (liveOwners(brand.baseSiteId).length > 0) {
        throw conflict('shared_sites_not_enabled');
      }
      addBrand({
        id: forceBrandId,
        organizationId,
        name: brand.name,
        siteId: brand.baseSiteId,
        status: brand.status,
        createdBy,
      });
      return { id: forceBrandId };
    });
    updateBrand = sandbox.stub().resolves({});
    ensureMarketSite = sandbox.stub().resolves('linked');
    createWriterPostgrestClient = sandbox.stub().returns(client);
    hasOrgCapability = sandbox.stub().resolves({ allowed: true, reason: 'jwt' });
  });

  afterEach(() => {
    sandbox.restore();
    criticalSites.length = 0;
  });

  describe('fresh domain', () => {
    it('onboards the domain, creates its brand and records both on the draft', async () => {
      addDraft();
      const result = await run();

      const siteId = '00000001-0000-4000-8000-000000000000';
      expect(result).to.deep.equal({ siteId, brandId: ownBrandId(), createdBrand: true });
      expect(authorizeLlmoOnboarding).to.have.been.calledOnceWith(
        sinon.match({ policy: 'PAID_ONLY', imsOrgId: IMS_ORG, organization }),
        ctx,
      );
      expect(validateSiteNotOnboarded).to.have.been.calledOnceWith(
        BASE_URL,
        IMS_ORG,
        'dev/acme-wizzard-com',
        ctx,
      );
      // The Site row first, then onboarding with the decision of the policy check.
      expect(ctx.dataAccess.Site.create).to.have.been.calledOnceWith({
        baseURL: BASE_URL, organizationId: ORG,
      });
      const decision = await authorizeLlmoOnboarding.firstCall.returnValue;
      expect(performLlmoOnboarding).to.have.been.calledOnceWith(sinon.match({
        baseURL: BASE_URL, brandName: DOMAIN, imsOrgId: IMS_ORG, siteOnly: true,
      }), ctx);
      expect(performLlmoOnboarding.firstCall.args[0].authorization).to.equal(decision);
      expect(ctx.dataAccess.Site.create).to.have.been.calledBefore(performLlmoOnboarding);
      expect(postLlmoAlert).to.have.been.calledOnce;
      expect(upsertBrand).to.have.been.calledOnceWith(sinon.match({
        organizationId: ORG,
        brand: { name: DOMAIN, baseSiteId: siteId, status: 'active' },
        postgrestClient: client,
        updatedBy: CALLER,
        createdBy: mod.PROJECT_WIZARD_CREATED_BY,
        forceBrandId: ownBrandId(),
        environment: 'dev',
      }));
      expect(updates).to.deep.equal([{
        patch: {
          site_id: siteId, brand_id: ownBrandId(), created_brand: true, updated_by: CALLER,
        },
        filters: {
          id: DRAFT, organization_id: ORG, draft_status: 'publishing', publish_lease_id: LEASE,
        },
      }]);
      expect(hasOrgCapability).not.to.have.been.called;
    });

    it('accepts a brand name of 256 characters', async () => {
      addDraft();
      await run({ brandName: 'a'.repeat(256) });
      expect(upsertBrand.firstCall.args[0].brand.name).to.have.length(256);
    });

    it('names the brand as the caller asks', async () => {
      addDraft();
      await run({ brandName: '  Acme  ' });
      expect(upsertBrand.firstCall.args[0].brand.name).to.equal('Acme');
      expect(performLlmoOnboarding.firstCall.args[0].brandName).to.equal('Acme');
    });

    it('builds the writer client when none is given', async () => {
      addDraft();
      await run({ postgrestClient: undefined });
      expect(createWriterPostgrestClient).to.have.been.calledOnceWith(ctx, log);
    });

    it('onboards a domain whose Site was never claimed (default organization)', async () => {
      addSite('aa000000-0000-4000-8000-000000000000', BASE_URL, DEFAULT_ORG);
      addDraft();
      const result = await run();
      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(ctx.dataAccess.Site.create).not.to.have.been.called;
      expect(result.siteId).to.equal('aa000000-0000-4000-8000-000000000000');
      expect(result.createdBrand).to.equal(true);
    });
  });

  describe('domain of an existing Site of the organization', () => {
    const SITE = 'ab000000-0000-4000-8000-000000000000';

    it('resolves the Site, creates no second one, and creates the brand', async () => {
      addSite(SITE, BASE_URL, ORG);
      addDraft();
      const result = await run();
      expect(result).to.deep.equal({ siteId: SITE, brandId: ownBrandId(), createdBrand: true });
      expect(performLlmoOnboarding).not.to.have.been.called;
      expect(authorizeLlmoOnboarding).not.to.have.been.called;
      expect(log.warn).not.to.have.been.called;
    });

    it('onboards a Site of the organization left by an interrupted onboarding', async () => {
      addSite(SITE, BASE_URL, ORG, null);
      addDraft();
      const result = await run();
      expect(result.siteId).to.equal(SITE);
      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(ctx.dataAccess.Site.create).not.to.have.been.called;
      expect(sites.get(SITE).state.dataFolder).to.equal('dev/acme');
    });

    it('onboards a Site whose onboarding failed after its data folder was saved', async () => {
      // The failure cleanup revoked the enrollment, or it ended, or it is of another product.
      const cases = [
        null,
        'ENDED',
        'other',
      ];
      for (const enrollment of cases) {
        sites.clear();
        sandbox.resetHistory();
        const site = addSite(SITE, BASE_URL, ORG);
        site.state.enrollment = enrollment === 'other' ? null : enrollment;
        if (enrollment === 'other') {
          ctx.dataAccess.SiteEnrollment.allBySiteId.onFirstCall().resolves([
            { getEntitlementId: () => 'aso-entitlement', getStatus: () => 'ACTIVE' },
          ]);
        }
        addDraft();
        // eslint-disable-next-line no-await-in-loop
        const result = await run();
        expect(result.siteId).to.equal(SITE);
        expect(performLlmoOnboarding, String(enrollment)).to.have.been.calledOnce;
      }
    });

    it('answers unavailable when the entitlements cannot be read', async () => {
      addSite(SITE, BASE_URL, ORG);
      addDraft();
      ctx.dataAccess.Entitlement.allByOrganizationIdAndProductCode.rejects(new Error('down'));
      expect((await run().catch((e) => e)).reason).to.equal('unavailable');
    });

    it('answers unavailable when the enrollment cannot be read', async () => {
      addSite(SITE, BASE_URL, ORG);
      addDraft();
      ctx.dataAccess.SiteEnrollment.allBySiteId.rejects(new Error('down'));
      expect((await run().catch((e) => e)).reason).to.equal('unavailable');
      expect(performLlmoOnboarding).not.to.have.been.called;
    });

    it('does not onboard a Site created less than the settle time ago', async () => {
      const now = Date.parse('2026-11-17T12:00:00.000Z');
      sandbox.useFakeTimers({ now, toFake: ['Date'] });
      const cases = [
        [now - mod.ONBOARDING_SETTLE_MS + 1, 'onboardingInProgress'],
        [now - mod.ONBOARDING_SETTLE_MS, null],
      ];
      for (const [createdAt, expected] of cases) {
        sites.clear();
        sandbox.resetHistory();
        addSite(SITE, BASE_URL, ORG, null, new Date(createdAt).toISOString());
        addDraft();
        // eslint-disable-next-line no-await-in-loop
        const outcome = await run().catch((e) => e);
        if (expected) {
          expect(outcome.reason, String(createdAt)).to.equal(expected);
          expect(outcome.retryable).to.equal(true);
          expect(outcome.publishError.code).to.equal('serenityUpstreamError');
          expect(performLlmoOnboarding).not.to.have.been.called;
        } else {
          expect(outcome.siteId, String(createdAt)).to.equal(SITE);
          expect(performLlmoOnboarding).to.have.been.calledOnce;
        }
      }
    });

    it('onboards a Site without a creation time, with a warning', async () => {
      const site = addSite(SITE, BASE_URL, ORG, null);
      site.getCreatedAt = () => undefined;
      addDraft();
      const result = await run();
      expect(result.siteId).to.equal(SITE);
      expect(log.warn).to.have.been.calledWith(
        'serenity new domain: Site without a creation time; onboarding it',
      );
    });

    describe('a data folder left over', () => {
      // A Site of the organization whose onboarding was interrupted after it recorded its
      // folder: no enrollment.
      const leftover = (organizationId = ORG, folder = DATA_FOLDER) => {
        const site = addSite(SITE, BASE_URL, organizationId, folder);
        site.state.enrollment = null;
        return site;
      };

      beforeEach(() => {
        validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS' });
        addDraft();
      });

      it('is resumed when the Site recorded that folder', async () => {
        leftover();
        const result = await run();
        expect(result.siteId).to.equal(SITE);
        expect(performLlmoOnboarding).to.have.been.calledOnce;
      });

      it('is not resumed when the Site recorded no folder, or another one', async () => {
        for (const folder of [null, 'dev/acme-wizard-other']) {
          sites.clear();
          leftover(ORG, folder);
          // eslint-disable-next-line no-await-in-loop
          const error = await run().catch((e) => e);
          expect(error.reason, String(folder)).to.equal('onboardingRefused');
        }
        expect(performLlmoOnboarding).not.to.have.been.called;
      });

      it('is not resumed on a never-claimed Site', async () => {
        leftover(DEFAULT_ORG);
        expect((await run().catch((e) => e)).reason).to.equal('onboardingRefused');
        expect(performLlmoOnboarding).not.to.have.been.called;
      });

      it('is not resumed on an ASO critical Site', async () => {
        leftover();
        criticalSites.push(SITE);
        expect((await run().catch((e) => e)).reason).to.equal('onboardingRefused');
        expect(performLlmoOnboarding).not.to.have.been.called;
      });
    });

    it('checks the brand of the Site before onboarding it', async () => {
      const cases = [
        [() => hasOrgCapability.resolves({ allowed: false }), [EXISTING_BRAND], 'resolvedBrandForbidden'],
        [() => {}, [EXISTING_BRAND, SECOND_BRAND], 'ambiguousBrand'],
        [() => listPrimarySiteOwners.rejects(new Error('down')), [EXISTING_BRAND], 'unavailable'],
        [() => hasOrgCapability.rejects(new StateLayerUnavailableError('down')), [EXISTING_BRAND], 'unavailable'],
      ];
      for (const [arrange, owners, reason] of cases) {
        sites.clear();
        brands.clear();
        sandbox.resetHistory();
        hasOrgCapability.resolves({ allowed: true, reason: 'jwt' });
        listPrimarySiteOwners.resetBehavior();
        listPrimarySiteOwners.callsFake(async (organizationId, siteId) => liveOwners(siteId)
          .map((b) => ({ id: b.id })));
        addSite(SITE, BASE_URL, ORG, null);
        owners.forEach((id, i) => addBrand({ id, name: `Brand ${i}`, siteId: SITE }));
        addDraft();
        arrange();
        // eslint-disable-next-line no-await-in-loop
        const error = await run().catch((e) => e);
        expect(error.reason, reason).to.equal(reason);
        expect(performLlmoOnboarding, reason).not.to.have.been.called;
      }
    });

    it('onboards the Site of its own brand, or of a recorded brand, without that check', async () => {
      addSite(SITE, BASE_URL, ORG, null);
      addBrand({ id: ownBrandId(), name: DOMAIN, siteId: SITE });
      addDraft();
      expect((await run()).createdBrand).to.equal(true);
      expect(hasOrgCapability).not.to.have.been.called;

      sites.clear();
      sandbox.resetHistory();
      addSite(SITE, BASE_URL, ORG, null);
      addBrand({ id: EXISTING_BRAND, name: 'Acme', siteId: SITE });
      addDraft({ brand_id: EXISTING_BRAND, created_brand: false });
      expect((await run()).brandId).to.equal(EXISTING_BRAND);
      expect(hasOrgCapability).not.to.have.been.called;
      expect(performLlmoOnboarding).to.have.been.calledOnce;
    });
  });

  describe('domain matching an existing brand', () => {
    const SITE = 'ac000000-0000-4000-8000-000000000000';

    beforeEach(() => {
      addSite(SITE, BASE_URL, ORG);
      addBrand({ id: EXISTING_BRAND, name: 'Acme', siteId: SITE });
      addDraft();
    });

    it('uses the brand with created_brand false when the publisher can configure it', async () => {
      const result = await run();
      expect(result).to.deep.equal({ siteId: SITE, brandId: EXISTING_BRAND, createdBrand: false });
      expect(hasOrgCapability).to.have.been.calledOnceWith(
        organization,
        'llmo/can_configure',
        { brandUuid: EXISTING_BRAND, legacy: 'llmo-admin' },
      );
      expect(upsertBrand).not.to.have.been.called;
      expect(updates[0].patch).to.deep.equal({
        site_id: SITE, brand_id: EXISTING_BRAND, created_brand: false, updated_by: CALLER,
      });
    });

    it('fails with forbidden and records nothing without llmo/can_configure', async () => {
      hasOrgCapability.resolves({ allowed: false, reason: 'missing-capability' });
      const error = await run().catch((e) => e);
      expect(error).to.be.instanceOf(mod.NewDomainError);
      expect(error.reason).to.equal('resolvedBrandForbidden');
      expect(error.publishError).to.deep.equal({
        code: 'forbidden',
        message: 'The domain belongs to an existing brand. Missing required capability: llmo/can_configure',
      });
      expect(updates).to.deep.equal([]);
      expect(upsertBrand).not.to.have.been.called;
    });

    it('fails as unavailable when the authorization store cannot be read', async () => {
      hasOrgCapability.rejects(new StateLayerUnavailableError('state layer unavailable'));
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('unavailable');
      expect(error.retryable).to.equal(true);
      expect(error.publishError.code).to.equal('serenityUpstreamError');
      expect(updates).to.deep.equal([]);
    });

    it('takes only a publisher\'s own decision, not a service credential', async () => {
      for (const reason of ['s2s', 's2s-admin', undefined]) {
        hasOrgCapability.resolves({ allowed: true, reason });
        // eslint-disable-next-line no-await-in-loop
        const error = await run().catch((e) => e);
        expect(error.reason, String(reason)).to.equal('resolvedBrandForbidden');
      }
      for (const reason of ['admin', 'jwt', 'state', 'legacy-llmo-admin']) {
        hasOrgCapability.resolves({ allowed: true, reason });
        // eslint-disable-next-line no-await-in-loop
        expect((await run()).createdBrand, reason).to.equal(false);
      }
    });

    it('rethrows any other capability failure', async () => {
      hasOrgCapability.rejects(new RangeError('bad'));
      await expect(run()).to.be.rejectedWith(RangeError);
    });

    it('refuses a Site that several brands have as their primary Site', async () => {
      addBrand({ id: SECOND_BRAND, name: 'Acme Two', siteId: SITE });
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('ambiguousBrand');
      expect(error.publishError).to.deep.include({ code: 'invalidDraft' });
      expect(error.publishError.details.errors).to.deep.equal([
        { step: 'general', field: 'newDomain', code: 'duplicate' },
      ]);
      expect(updates).to.deep.equal([]);
    });
  });

  describe('domain held by another organization', () => {
    it('refuses it as an invalid domain, without onboarding', async () => {
      addSite('ad000000-0000-4000-8000-000000000000', BASE_URL, OTHER_ORG);
      addDraft();
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('domainOfAnotherOrganization');
      expect(error.publishError).to.deep.equal({
        code: 'invalidDraft',
        message: 'The new domain is not a valid public domain.',
        details: { errors: [{ step: 'general', field: 'newDomain', code: 'invalidDomain' }] },
      });
      expect(validateSiteNotOnboarded).not.to.have.been.called;
      expect(performLlmoOnboarding).not.to.have.been.called;
      expect(updates).to.deep.equal([]);
    });

    it('refuses it when the onboarding guard reports another organization', async () => {
      addDraft();
      validateSiteNotOnboarded.resolves({ isValid: false, reason: 'DIFFERENT_ORG' });
      expect((await run().catch((e) => e)).reason).to.equal('domainOfAnotherOrganization');
      expect(performLlmoOnboarding).not.to.have.been.called;
    });

    it('refers a reserved (critical) Site to an operator', async () => {
      addDraft();
      validateSiteNotOnboarded.resolves({ isValid: false, reason: 'CRITICAL' });
      expect((await run().catch((e) => e)).reason).to.equal('onboardingRefused');
      expect(performLlmoOnboarding).not.to.have.been.called;
    });
  });

  describe('invalid domains and onboarding refusals', () => {
    it('refuses a domain that is not a public host', async () => {
      addDraft({ new_domain: 'localhost' });
      const error = await run({ newDomain: 'localhost' }).catch((e) => e);
      expect(error.reason).to.equal('invalidDomain');
      expect(error.publishError.details.errors[0].code).to.equal('invalidDomain');
      expect(ctx.dataAccess.Site.findByBaseURL).not.to.have.been.called;
    });

    it('maps the onboarding policy and guard to publish errors', async () => {
      addDraft();
      const cases = [
        [() => authorizeLlmoOnboarding.resolves({ allowed: false, reason: 'paid-entitlement-required' }), 'onboardingNotEntitled', 'forbidden'],
        [() => authorizeLlmoOnboarding.resolves({ allowed: false, reason: 'tier-unavailable' }), 'unavailable', 'serenityUpstreamError'],
        [() => validateSiteNotOnboarded.resolves({ isValid: false, reason: 'DEPENDENCY', retryable: true }), 'unavailable', 'serenityUpstreamError'],
        [() => validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS' }), 'domainOfAnotherOrganization', 'invalidDraft'],
        [() => performLlmoOnboarding.rejects(new Error('sharepoint down')), 'onboardingFailed', 'serenityUpstreamError'],
      ];
      for (const [arrange, reason, code] of cases) {
        authorizeLlmoOnboarding.resolves({ allowed: true, basis: 'paid', imsOrgId: IMS_ORG });
        validateSiteNotOnboarded.resolves({ isValid: true });
        arrange();
        // eslint-disable-next-line no-await-in-loop
        const error = await run().catch((e) => e);
        expect(error.reason, reason).to.equal(reason);
        expect(error.publishError.code, reason).to.equal(code);
      }
      expect(postLlmoAlert).to.have.been.calledOnceWith(sinon.match(/onboarding failed/));
      expect(upsertBrand).not.to.have.been.called;
      expect(updates).to.deep.equal([]);
    });

    it('classifies a failed onboarding', async () => {
      addDraft();
      const cases = [
        [Object.assign(new Error('refused'), { code: realOnboarding.LLMO_ONBOARDING_UNAUTHORIZED, status: 403 }), 'onboardingNotEntitled'],
        [Object.assign(new Error('blocked'), { status: 409, code: 'site_org_reassignment_blocked' }), 'onboardingRefused'],
        [Object.assign(new Error('domain is invalid'), { status: 400 }), 'onboardingRefused'],
        [new TypeError('fetch failed'), 'onboardingFailed'],
      ];
      for (const [failure, reason] of cases) {
        sites.clear();
        performLlmoOnboarding.rejects(failure);
        // eslint-disable-next-line no-await-in-loop
        const error = await run().catch((e) => e);
        expect(error.reason, reason).to.equal(reason);
      }
    });

    it('refuses an onboarding that landed in another organization', async () => {
      addDraft();
      performLlmoOnboarding.resolves({ siteId: 'b9900000-0000-4000-8000-000000000000', baseURL: BASE_URL, organizationId: OTHER_ORG });
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('onboardingRefused');
      expect(log.error).to.have.been.calledWith('serenity new domain: onboarding landed in another organization');
      expect(upsertBrand).not.to.have.been.called;
    });

    it('checks the paid entitlement before telling that another organization holds the domain', async () => {
      addSite('b9800000-0000-4000-8000-000000000000', BASE_URL, OTHER_ORG);
      addDraft();
      authorizeLlmoOnboarding.resolves({ allowed: false, reason: 'paid-entitlement-required' });
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('onboardingNotEntitled');
      expect(validateSiteNotOnboarded).not.to.have.been.called;
      expect(performLlmoOnboarding).not.to.have.been.called;
    });

    it('logs only the name, code and status of a cause', async () => {
      addDraft();
      performLlmoOnboarding.rejects(Object.assign(new Error('secret upstream detail'), {
        name: 'UpstreamError', code: 'E_UP', status: 502, body: 'secret',
      }));
      await run().catch(() => {});
      const entry = log.warn.getCalls()
        .find((call) => call.args[0] === 'serenity new domain: step failed').args[1];
      expect(entry.cause).to.deep.equal({ name: 'UpstreamError', code: 'E_UP', status: 502 });
      expect(JSON.stringify(entry)).not.to.include('secret');
    });

    it('rethrows a programming error from onboarding', async () => {
      addDraft();
      performLlmoOnboarding.rejects(new TypeError('bug'));
      await expect(run()).to.be.rejectedWith(TypeError, 'bug');
    });
  });

  describe('retry after a partial failure', () => {
    it('reuses the onboarded Site when the brand could not be created', async () => {
      addDraft();
      upsertBrand.onFirstCall().rejects(new Error('Failed to upsert brand: timeout'));
      const first = await run().catch((e) => e);
      expect(first.reason).to.equal('unavailable');
      expect(first.retryable).to.equal(true);
      expect(updates).to.deep.equal([]);

      const result = await run();
      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(result.createdBrand).to.equal(true);
      expect(brands.size).to.equal(1);
    });

    it('recognizes its own brand when the record on the draft was lost', async () => {
      addDraft();
      // The first job loses its lease before it records.
      drafts.get(DRAFT).publish_lease_id = NEW_LEASE;
      const lost = await mod.resolveNewDomainBrandAndSite({
        ctx,
        orgId: ORG,
        newDomain: DOMAIN,
        callerId: CALLER,
        postgrestClient: client,
        draft: { ...drafts.get(DRAFT), publish_lease_id: LEASE },
      }).catch((e) => e);
      expect(lost.reason).to.equal('draftNotWritable');
      expect(lost.publishError).to.equal(null);
      expect(drafts.get(DRAFT).brand_id).to.equal(null);

      // The job that took over finds the Site and the brand and records them as created.
      const result = await run();
      expect(result).to.deep.equal({
        siteId: '00000001-0000-4000-8000-000000000000', brandId: ownBrandId(), createdBrand: true,
      });
      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(upsertBrand).to.have.been.calledOnce;
      expect(drafts.get(DRAFT)).to.include({ brand_id: ownBrandId(), created_brand: true });
    });

    it('returns what the draft recorded without writing', async () => {
      const SITE = 'ae000000-0000-4000-8000-000000000000';
      addSite(SITE, BASE_URL, ORG);
      addBrand({ id: ownBrandId(), name: DOMAIN, siteId: SITE });
      addDraft({ site_id: SITE, brand_id: ownBrandId(), created_brand: true });
      const result = await run();
      expect(result).to.deep.equal({ siteId: SITE, brandId: ownBrandId(), createdBrand: true });
      expect(updates).to.deep.equal([]);
      // Only the lease is checked.
      expect(reads).to.deep.equal([{
        patch: null,
        filters: {
          id: DRAFT, organization_id: ORG, draft_status: 'publishing', publish_lease_id: LEASE,
        },
      }]);
      expect(ctx.dataAccess.Site.findByBaseURL).not.to.have.been.called;
      expect(upsertBrand).not.to.have.been.called;
      expect(ensureMarketSite).not.to.have.been.called;
    });

    it('does not report success to a job whose lease was taken over after the record', async () => {
      const SITE = 'ae100000-0000-4000-8000-000000000000';
      addSite(SITE, BASE_URL, ORG);
      addBrand({ id: ownBrandId(), name: DOMAIN, siteId: SITE });
      addDraft({ site_id: SITE, brand_id: ownBrandId(), created_brand: true });
      const stale = { ...drafts.get(DRAFT) };
      drafts.get(DRAFT).publish_lease_id = NEW_LEASE;
      const error = await run({ draft: stale }).catch((e) => e);
      expect(error.reason).to.equal('draftNotWritable');
      expect(updates).to.deep.equal([]);
    });

    it('keeps a recorded brand that the domain only resolved as not created', async () => {
      const SITE = 'af000000-0000-4000-8000-000000000000';
      addSite(SITE, BASE_URL, ORG);
      addBrand({ id: EXISTING_BRAND, name: 'Acme', siteId: SITE });
      addDraft({ site_id: SITE, brand_id: EXISTING_BRAND, created_brand: false });
      const result = await run();
      expect(result.createdBrand).to.equal(false);
      expect(hasOrgCapability).not.to.have.been.called;
    });

    it('fails when the recorded brand was deleted', async () => {
      addBrand({
        id: EXISTING_BRAND, name: 'gone', siteId: null, status: 'deleted',
      });
      addDraft({ brand_id: EXISTING_BRAND, created_brand: true });
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('brandGone');
      expect(error.publishError.details.errors).to.deep.equal([
        { step: 'general', field: 'brandId', code: 'notFound' },
      ]);
    });

    it('fails when the brand it created was deleted before it was recorded', async () => {
      addSite('b0000000-0000-4000-8000-000000000000', BASE_URL, ORG);
      addBrand({
        id: ownBrandId(), name: 'deleted-acme', siteId: 'b0000000-0000-4000-8000-000000000000', status: 'deleted',
      });
      addDraft();
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('brandGone');
    });

    it('onboards the domain again when the recorded Site was deleted, and links it', async () => {
      const OLD_SITE = 'b1000000-0000-4000-8000-000000000000';
      addBrand({ id: ownBrandId(), name: DOMAIN, siteId: OLD_SITE });
      // The Site row is gone and site_id was cleared by ON DELETE SET NULL.
      addDraft({ brand_id: ownBrandId(), created_brand: true });
      const result = await run();
      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(result).to.deep.include({ brandId: ownBrandId(), createdBrand: true });
      expect(ensureMarketSite).to.have.been.calledOnceWith(ctx, sinon.match({
        organizationId: ORG, brandId: ownBrandId(), siteId: result.siteId, requireLink: false,
      }));
      expect(updateBrand).not.to.have.been.called;
      expect(drafts.get(DRAFT).site_id).to.equal(result.siteId);
    });

    it('makes the new Site the primary Site of a brand that has none', async () => {
      addBrand({ id: ownBrandId(), name: DOMAIN, siteId: null });
      addDraft({ brand_id: ownBrandId(), created_brand: true });
      const result = await run();
      expect(updateBrand).to.have.been.calledOnceWith(sinon.match({
        organizationId: ORG,
        brandId: ownBrandId(),
        updates: { baseSiteId: result.siteId },
        updatedBy: CALLER,
      }));
      expect(ensureMarketSite).not.to.have.been.called;
    });

    it('fails as unavailable when the primary Site cannot be set, and rethrows a bug', async () => {
      addBrand({ id: ownBrandId(), name: DOMAIN, siteId: null });
      addDraft({ brand_id: ownBrandId(), created_brand: true });
      updateBrand.rejects(new Error('write failed'));
      expect((await run().catch((e) => e)).reason).to.equal('unavailable');
      updateBrand.rejects(new TypeError('bug'));
      await expect(run()).to.be.rejectedWith(TypeError);
    });

    it('resolves the domain again when the recorded Site is of another domain', async () => {
      const OTHER = 'b2100000-0000-4000-8000-000000000000';
      addSite(OTHER, 'https://other-domain.com', ORG);
      addDraft({ site_id: OTHER });
      const result = await run();
      expect(result.siteId).not.to.equal(OTHER);
      expect(performLlmoOnboarding).to.have.been.calledOnce;
    });

    it('resolves the domain again when the recorded Site moved to another organization', async () => {
      const MOVED = 'b2000000-0000-4000-8000-000000000000';
      addSite(MOVED, 'https://moved.example', OTHER_ORG);
      addDraft({ site_id: MOVED });
      const result = await run();
      expect(log.warn).to.have.been.calledWith(
        'serenity new domain: recorded Site is gone, moved or of another domain; resolving the domain again',
      );
      expect(result.siteId).not.to.equal(MOVED);
    });
  });

  describe('concurrent publish', () => {
    it('tells a publish that finds the folder of a concurrent onboarding of its domain to retry', async () => {
      addDraft();
      validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS' });
      // No Site when this publish looked; the other publish's Site and folder appear after.
      ctx.dataAccess.Site.findByBaseURL.onFirstCall().resolves(null);
      addSite('c0000000-0000-4000-8000-000000000000', BASE_URL, ORG, null, new Date().toISOString());
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('onboardingInProgress');
      expect(error.retryable).to.equal(true);
      expect(performLlmoOnboarding).not.to.have.been.called;
      expect(ctx.dataAccess.Site.create).not.to.have.been.called;
      expect(sites.size).to.equal(1);
      expect(upsertBrand).not.to.have.been.called;
    });

    describe('a data folder without a Site', () => {
      beforeEach(() => {
        addDraft();
        validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS' });
        // No Site when this publish looked (first lookup); the second is the re-read.
        ctx.dataAccess.Site.findByBaseURL.onFirstCall().resolves(null);
      });

      afterEach(() => {
        expect(ctx.dataAccess.Site.findByBaseURL).to.have.been.calledTwice;
        expect(performLlmoOnboarding).not.to.have.been.called;
      });

      it('is refused when another organization holds the domain afterwards', async () => {
        addSite('c0100000-0000-4000-8000-000000000000', BASE_URL, OTHER_ORG);
        expect((await run().catch((e) => e)).reason).to.equal('domainOfAnotherOrganization');
      });

      it('is refused as another domain\'s folder when no Site holds it', async () => {
        expect((await run().catch((e) => e)).reason).to.equal('domainOfAnotherOrganization');
      });

      it('is refused as another domain\'s folder when a never-claimed Site holds it', async () => {
        addSite('c0200000-0000-4000-8000-000000000000', BASE_URL, DEFAULT_ORG);
        expect((await run().catch((e) => e)).reason).to.equal('domainOfAnotherOrganization');
      });

      it('is retryable when the Site cannot be read again', async () => {
        ctx.dataAccess.Site.findByBaseURL.onSecondCall().rejects(new Error('down'));
        expect((await run().catch((e) => e)).reason).to.equal('unavailable');
      });
    });

    it('retries its own failed onboarding once the settle time has passed', async () => {
      const now = Date.parse('2026-11-17T12:00:00.000Z');
      const clock = sandbox.useFakeTimers({ now, toFake: ['Date'] });
      addDraft();
      performLlmoOnboarding.onFirstCall().rejects(new Error('sharepoint down'));
      expect((await run().catch((e) => e)).reason).to.equal('onboardingFailed');
      // The Site row stays, without LLMO onboarding.
      expect(sites.size).to.equal(1);

      expect((await run().catch((e) => e)).reason).to.equal('onboardingInProgress');
      clock.tick(mod.ONBOARDING_SETTLE_MS);
      const result = await run();
      expect(result.createdBrand).to.equal(true);
      expect(performLlmoOnboarding).to.have.been.calledTwice;
      expect(sites.size).to.equal(1);
    });

    it('resumes its own crashed onboarding through its recorded folder after the settle time', async () => {
      const now = Date.parse('2026-11-17T12:00:00.000Z');
      const clock = sandbox.useFakeTimers({ now, toFake: ['Date'] });
      addDraft();
      // The invocation dies after the Site recorded its folder: no cleanup ran.
      performLlmoOnboarding.onFirstCall().callsFake(async ({ baseURL }) => {
        siteByURL(baseURL).state.dataFolder = DATA_FOLDER;
        throw new Error('Task timed out');
      });
      expect((await run().catch((e) => e)).reason).to.equal('onboardingFailed');
      clock.tick(mod.ONBOARDING_SETTLE_MS);
      validateSiteNotOnboarded.resolves({ isValid: false, reason: 'FOLDER_EXISTS' });
      const result = await run();
      expect(result.createdBrand).to.equal(true);
      expect(performLlmoOnboarding).to.have.been.calledTwice;
      expect(sites.size).to.equal(1);
    });

    it('creates one brand for two drafts of the same domain published at once', async () => {
      addDraft();
      addDraft({ id: OTHER_DRAFT });
      addSite('b3000000-0000-4000-8000-000000000000', BASE_URL, ORG);

      const [first, second] = await Promise.all([
        run(),
        run({ draft: { ...drafts.get(OTHER_DRAFT) } }),
      ]);

      expect(brands.size).to.equal(1);
      expect(upsertBrand).to.have.been.calledTwice;
      expect(first).to.deep.equal({
        siteId: 'b3000000-0000-4000-8000-000000000000', brandId: ownBrandId(), createdBrand: true,
      });
      // The loser resolves the winner's brand as an existing brand.
      expect(second).to.deep.equal({ ...first, createdBrand: false });
      expect(hasOrgCapability).to.have.been.calledOnceWith(
        organization,
        'llmo/can_configure',
        { brandUuid: ownBrandId(), legacy: 'llmo-admin' },
      );
      expect(drafts.get(OTHER_DRAFT)).to.include({ brand_id: ownBrandId(), created_brand: false });
    });

    it('fails the losing draft with forbidden when its publisher cannot configure the winner', async () => {
      addDraft();
      addDraft({ id: OTHER_DRAFT });
      addSite('b4000000-0000-4000-8000-000000000000', BASE_URL, ORG);
      hasOrgCapability.resolves({ allowed: false });

      const [first, second] = await Promise.allSettled([
        run(),
        run({ draft: { ...drafts.get(OTHER_DRAFT) } }),
      ]);
      expect(first.status).to.equal('fulfilled');
      expect(second.reason.reason).to.equal('resolvedBrandForbidden');
      expect(brands.size).to.equal(1);
      expect(drafts.get(OTHER_DRAFT).brand_id).to.equal(null);
    });

    it('creates one brand when a job takes over the lease during step 5', async () => {
      addDraft();
      addSite('b5000000-0000-4000-8000-000000000000', BASE_URL, ORG);
      const stale = { ...drafts.get(DRAFT) };
      drafts.get(DRAFT).publish_lease_id = NEW_LEASE;
      const current = { ...drafts.get(DRAFT) };

      const [oldJob, newJob] = await Promise.allSettled([
        run({ draft: stale }),
        run({ draft: current }),
      ]);
      expect(brands.size).to.equal(1);
      expect(oldJob.reason.reason).to.equal('draftNotWritable');
      expect(newJob.value).to.deep.equal({
        siteId: 'b5000000-0000-4000-8000-000000000000', brandId: ownBrandId(), createdBrand: true,
      });
      expect(drafts.get(DRAFT)).to.include({ brand_id: ownBrandId(), created_brand: true });
    });

    it('onboards a new domain once when two drafts publish it at once', async () => {
      addDraft();
      addDraft({ id: OTHER_DRAFT });
      // Both see no Site; the second Site row hits the unique base URL, so only one onboards.
      ctx.dataAccess.Site.findByBaseURL.onFirstCall().resolves(null);
      ctx.dataAccess.Site.findByBaseURL.onSecondCall().resolves(null);
      const [first, second] = await Promise.allSettled([
        run(),
        run({ draft: { ...drafts.get(OTHER_DRAFT) } }),
      ]);
      expect(first.status).to.equal('fulfilled');
      expect(second.reason.reason).to.equal('onboardingInProgress');
      expect(second.reason.retryable).to.equal(true);
      expect(performLlmoOnboarding).to.have.been.calledOnce;
      expect(drafts.get(OTHER_DRAFT).site_id).to.equal(null);

      const retried = await run({ draft: { ...drafts.get(OTHER_DRAFT) } });
      expect(retried).to.deep.equal({ ...first.value, createdBrand: false });
      expect(sites.size).to.equal(1);
      expect(performLlmoOnboarding).to.have.been.calledOnce;
    });

    describe('a Site row create that fails', () => {
      beforeEach(() => {
        addDraft();
        ctx.dataAccess.Site.create = sandbox.stub().rejects(new Error('duplicate key'));
      });

      it('is retryable when no Site can be found afterwards', async () => {
        expect((await run().catch((e) => e)).reason).to.equal('unavailable');
      });

      it('is refused when another organization holds the domain', async () => {
        addSite('b5100000-0000-4000-8000-000000000000', BASE_URL, OTHER_ORG);
        ctx.dataAccess.Site.findByBaseURL.onFirstCall().resolves(null);
        expect((await run().catch((e) => e)).reason).to.equal('domainOfAnotherOrganization');
      });

      it('is retryable when a never-claimed Site appeared', async () => {
        addSite('b5200000-0000-4000-8000-000000000000', BASE_URL, DEFAULT_ORG);
        ctx.dataAccess.Site.findByBaseURL.onFirstCall().resolves(null);
        expect((await run().catch((e) => e)).reason).to.equal('unavailable');
      });

      it('is retryable for a network failure', async () => {
        ctx.dataAccess.Site.create = sandbox.stub().rejects(new TypeError('fetch failed'));
        expect((await run().catch((e) => e)).reason).to.equal('unavailable');
      });

      it('is retryable when the Site lookup fails', async () => {
        ctx.dataAccess.Site.findByBaseURL.onSecondCall().rejects(new Error('down'));
        expect((await run().catch((e) => e)).reason).to.equal('unavailable');
        expect(performLlmoOnboarding).not.to.have.been.called;
      });

      it('rethrows a bug', async () => {
        ctx.dataAccess.Site.create = sandbox.stub().rejects(new TypeError('bug'));
        await expect(run()).to.be.rejectedWith(TypeError, 'bug');
      });
    });
  });

  describe('brand creation conflicts', () => {
    const SITE = 'b6000000-0000-4000-8000-000000000000';

    beforeEach(() => {
      addSite(SITE, BASE_URL, ORG);
      addDraft();
    });

    it('refuses a domain whose name another brand of the organization has', async () => {
      addBrand({ id: EXISTING_BRAND, name: DOMAIN, siteId: 'b7000000-0000-4000-8000-000000000000' });
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('brandNameTaken');
      expect(error.publishError.details.errors).to.deep.equal([
        { step: 'general', field: 'newDomain', code: 'duplicate' },
      ]);
      expect(updates).to.deep.equal([]);
    });

    it('answers unavailable for a conflict that leaves no brand to resolve', async () => {
      upsertBrand.rejects(Object.assign(new Error('x'), { status: 409, code: 'shared_site_not_eligible' }));
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('unavailable');
    });

    it('answers unavailable for any other write failure, and rethrows a bug', async () => {
      upsertBrand.rejects(Object.assign(new Error('x'), { status: 503, code: 'shared_site_admission_unavailable' }));
      expect((await run().catch((e) => e)).reason).to.equal('unavailable');
      upsertBrand.rejects(new ReferenceError('bug'));
      await expect(run()).to.be.rejectedWith(ReferenceError);
    });
  });

  describe('storage failures', () => {
    beforeEach(() => {
      addDraft();
    });

    it('answers unavailable when a read fails', async () => {
      addSite('b9000000-0000-4000-8000-000000000000', BASE_URL, ORG);
      const down = () => sandbox.stub().rejects(new Error('down'));
      const failures = [
        () => { ctx.dataAccess.Organization.findById = down(); },
        () => { ctx.dataAccess.Site.findByBaseURL = down(); },
        () => { getBrandIdentity = down(); },
        () => { listPrimarySiteOwners = down(); },
      ];
      const saved = {
        findOrg: ctx.dataAccess.Organization.findById,
        findSite: ctx.dataAccess.Site.findByBaseURL,
        getBrandIdentity,
        listPrimarySiteOwners,
      };
      for (const fail of failures) {
        fail();
        // eslint-disable-next-line no-await-in-loop
        const error = await run().catch((e) => e);
        expect(error.reason).to.equal('unavailable');
        ctx.dataAccess.Organization.findById = saved.findOrg;
        ctx.dataAccess.Site.findByBaseURL = saved.findSite;
        getBrandIdentity = saved.getBrandIdentity;
        listPrimarySiteOwners = saved.listPrimarySiteOwners;
      }
    });

    it('answers unavailable when the recorded Site cannot be read', async () => {
      drafts.get(DRAFT).site_id = 'b8000000-0000-4000-8000-000000000000';
      ctx.dataAccess.Site.findById.rejects(new Error('down'));
      expect((await run().catch((e) => e)).reason).to.equal('unavailable');
    });

    it('answers unavailable when the writer client cannot be built', async () => {
      createWriterPostgrestClient.throws(new Error('POSTGREST_URL is not configured'));
      const error = await run({ postgrestClient: undefined }).catch((e) => e);
      expect(error.reason).to.equal('unavailable');
    });

    it('stops without writing when the organization is gone', async () => {
      ctx.dataAccess.Organization.findById.resolves(null);
      const error = await run().catch((e) => e);
      expect(error.reason).to.equal('draftNotWritable');
      expect(performLlmoOnboarding).not.to.have.been.called;
    });

    it('answers unavailable when the record fails', async () => {
      const failing = (outcome) => ({
        from: () => {
          const builder = {
            update: () => builder,
            eq: () => builder,
            select: outcome,
          };
          return builder;
        },
      });
      let error = await run({
        postgrestClient: failing(async () => ({ data: null, error: { code: '57014', message: 'timeout' } })),
      }).catch((e) => e);
      expect(error.reason).to.equal('unavailable');
      const socketError = async () => {
        throw new Error('socket');
      };
      error = await run({ postgrestClient: failing(socketError) }).catch((e) => e);
      expect(error.reason).to.equal('unavailable');
    });
  });

  describe('arguments', () => {
    it('refuses calls the publish job must never make', async () => {
      const draft = addDraft();
      const base = {
        ctx, orgId: ORG, newDomain: DOMAIN, callerId: CALLER, draft,
      };
      const bad = [
        { ctx: {} },
        { orgId: 'org' },
        { callerId: ' ' },
        { draft: null },
        { draft: { ...draft, organization_id: OTHER_ORG } },
        { draft: { ...draft, publish_lease_id: null } },
        { newDomain: 'other.example' },
        { newDomain: ' ', draft: { ...draft, new_domain: ' ' } },
        { draft: { ...draft, new_domain: null } },
        { brandName: 'x'.repeat(257) },
      ];
      for (const override of bad) {
        // eslint-disable-next-line no-await-in-loop
        await expect(mod.resolveNewDomainBrandAndSite({ ...base, ...override }))
          .to.be.rejectedWith(TypeError);
      }
    });
  });

  describe('deriveDraftBrandId', () => {
    it('is stable per organization, draft and domain, and apart from Idempotency-Key IDs', () => {
      const id = mod.deriveDraftBrandId(ORG, DRAFT, BASE_URL);
      expect(id).to.match(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      expect(mod.deriveDraftBrandId(ORG.toUpperCase(), DRAFT.toUpperCase(), BASE_URL)).to.equal(id);
      expect(mod.deriveDraftBrandId(ORG, OTHER_DRAFT, BASE_URL)).not.to.equal(id);
      expect(mod.deriveDraftBrandId(ORG, DRAFT, 'https://other.example')).not.to.equal(id);
      expect(deriveIdempotentBrandId(ORG, `${DRAFT}:${BASE_URL}`)).not.to.equal(id);
    });

    it('keeps its outputs: stored brand IDs depend on them', () => {
      expect(mod.deriveDraftBrandId(ORG, DRAFT, BASE_URL)).to.equal(PINNED_DRAFT_BRAND_ID);
      expect(deriveIdempotentBrandId(ORG, 'key-1')).to.equal(PINNED_IDEMPOTENT_BRAND_ID);
    });
  });

  describe('NewDomainError', () => {
    it('carries its cause', () => {
      const cause = new Error('root');
      const error = new mod.NewDomainError('onboardingFailed', { cause });
      expect(error.cause).to.equal(cause);
      expect(error.name).to.equal('NewDomainError');
      expect(new mod.NewDomainError('invalidDomain')).not.to.have.property('cause');
    });
  });
});
