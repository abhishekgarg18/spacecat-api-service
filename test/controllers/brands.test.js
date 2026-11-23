/*
 * Copyright 2025 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

import { Organization, Site } from '@adobe-aem-sites/spacecat-shared-data-access';
import { Config } from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/config.js';
import OrganizationSchema from '@adobe-aem-sites/spacecat-shared-data-access/src/models/organization/organization.schema.js';
import SiteSchema from '@adobe-aem-sites/spacecat-shared-data-access/src/models/site/site.schema.js';
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';
import { ProjectEngineApiError } from '@adobe-aem-sites/spacecat-shared-project-engine-client';
import { ImsPromiseClient } from '@adobe-aem-sites/spacecat-shared-ims-client';

import { use, expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import sinonChai from 'sinon-chai';
import sinon, { stub } from 'sinon';
import realEsmock from 'esmock';

import AccessControlUtil from '../../src/support/access-control-util.js';
import { deriveIdempotentBrandId } from '../../src/support/brand-idempotency.js';
import { BRAND_SITE_AMBIGUOUS_MESSAGE, updateBrand as persistBrand } from '../../src/support/brands-storage.js';
import { SerenityTransportError } from '../../src/support/serenity/rest-transport.js';
import { syncCompetitorBenchmarksAcrossMarkets as realSyncCompetitorBenchmarksAcrossMarkets } from '../../src/support/serenity/competitor-benchmarks.js';
import { toPublishPendingError } from '../../src/support/serenity/errors.js';
import * as promptRemovalFeedback from '../../src/support/prompt-removal-feedback.js';
import { ErrorWithStatusCode } from '../../src/support/utils.js';

use(chaiAsPromised);
use(sinonChai);

const esmock = (path, mocks, ...args) => realEsmock(path, {
  '../../src/support/data-access.js': {
    createWriterPostgrestClient: (ctx) => ctx.dataAccess.services.postgrestClient,
  },
  ...mocks,
}, ...args);
const { default: BrandsController } = await esmock('../../src/controllers/brands.js', {});

// A person caller; section-edit stamps read the IMS user id through getProfile(), like AuthInfo.
const imsPersonAuthInfo = () => {
  const profile = { email: 'user@test.com' };
  return { getType: () => 'ims', profile, getProfile: () => profile };
};

describe('Brands Controller', () => {
  const sandbox = sinon.createSandbox();

  const loggerStub = {
    info: sandbox.stub(),
    error: sandbox.stub(),
    warn: sandbox.stub(),
    debug: sandbox.stub(),
  };

  const ORGANIZATION_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
  // Category CRUD now addresses rows by the categories.id UUID, not the
  // retired category_id business key (LLMO-5515).
  const CATEGORY_UUID = 'c1111111-1111-4111-b111-111111111111';
  const SITE_ID = '0b4dcf79-fe5f-410b-b11f-641f0bf56da3';
  const IMS_ORG_ID = '1234567890ABCDEF12345678@AdobeOrg';
  const BRAND_ID = 'brand123';
  const USER_ID = 'user123';

  const sampleConfig = Config({
    brandConfig: {
      brandId: BRAND_ID,
      userId: USER_ID,
    },
  });

  const organizations = [
    {
      organizationId: ORGANIZATION_ID,
      name: 'Org 1',
      imsOrgId: IMS_ORG_ID,
    },
  ].map((org) => new Organization(
    {
      entities: {
        organization: {
          model: {
            indexes: {},
            schema: {
              attributes: {
                organizationId: { type: 'string', get: (value) => value },
                imsOrgId: { type: 'string', get: (value) => value },
              },
            },
          },
        },
      },
    },
    {
      log: loggerStub,
      getCollection: stub().returns({
        schema: OrganizationSchema,
      }),
    },
    OrganizationSchema,
    org,
    loggerStub,
  ));

  const getCollectionStub = stub();
  getCollectionStub.returns({
    schema: OrganizationSchema,
    findById: stub().withArgs(ORGANIZATION_ID).returns(Promise.resolve(organizations[0])),
  });

  const sites = [
    {
      siteId: SITE_ID,
      organizationId: ORGANIZATION_ID,
      baseURL: 'https://site1.com',
      deliveryType: 'aem_edge',
      config: sampleConfig,
    },
  ].map((site) => new Site(
    {
      entities: {
        site: {
          model: {
            indexes: {},
            schema: {
              attributes: {
                config: { type: 'any', name: 'config', get: (value) => Config(value) },
                organizationId: { type: 'string', name: 'organizationId', get: (value) => value },
              },
            },
          },
        },
      },
    },
    {
      log: loggerStub,
      getCollection: getCollectionStub,
    },
    SiteSchema,
    site,
    loggerStub,
  ));

  let mockDataAccess;
  let brandsController;
  let mockEnv;
  let context;
  const SEMRUSH_PAIR_HEADER = { 'x-promise-audience': 'semrush' };

  function stubBindingRpc(client) {
    const rpc = sandbox.stub().callsFake((name, params) => {
      if (name === 'wrpc_admit_brand_primary_binding') {
        return Promise.resolve({
          data: {
            admitted: true,
            expected_updated_at: params.p_expected_updated_at,
            qualification_revision: null,
          },
          error: null,
        });
      }
      expect(name).to.equal('wrpc_write_brand_primary_binding');
      const row = {
        ...params.p_metadata,
        organization_id: params.p_organization_id,
        site_id: params.p_site_id,
        status: params.p_status,
        updated_by: params.p_updated_by,
      };
      const query = client.from('brands');
      return params.p_operation === 'create'
        ? query.insert({ ...row, id: params.p_brand_id })
        : query.update(row).eq('organization_id', params.p_organization_id)
          .eq('id', params.p_brand_id).eq('updated_at', params.p_expected_updated_at);
    });
    return { ...client, rpc };
  }

  const personAuthInfo = () => new AuthInfo()
    .withType('jwt')
    .withScopes([{ name: 'admin' }])
    .withProfile({ is_admin: true, email: 'editor@example.com' })
    .withAuthenticated(true);
  const sectionEditRows = (upsert) => upsert.getCalls()
    .flatMap(({ args: [rows] }) => rows.map(({ section, updated_by: by }) => [section, by]));
  const withSectionEdits = (client, upsert) => ({
    ...client,
    from: sandbox.stub().callsFake((table) => (table === 'brand_section_edits'
      ? { upsert } : client.from(table))),
  });

  beforeEach(() => {
    Object.values(loggerStub).forEach((logger) => logger.resetHistory());
    mockDataAccess = {
      Organization: {
        findById: sinon.stub().resolves(organizations[0]),
      },
      Site: {
        findById: sinon.stub().resolves(sites[0]),
      },
      services: {
        postgrestClient: {
          from: sinon.stub().returns({
            select: sinon.stub().returnsThis(),
            eq: sinon.stub().returnsThis(),
            maybeSingle: sinon.stub().resolves({ data: null, error: null }),
            upsert: sinon.stub().resolves({ error: null }),
          }),
        },
      },
    };
    mockDataAccess.services.postgrestClient = stubBindingRpc(
      mockDataAccess.services.postgrestClient,
    );

    mockEnv = {
      BRAND_IMS_HOST: 'https://ims-na1.adobelogin.com',
      BRAND_IMS_CLIENT_ID: 'client123',
      BRAND_IMS_CLIENT_CODE: 'code123',
      BRAND_IMS_CLIENT_SECRET: 'secret123',
    };

    const authContextAdmin = {
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withScopes([{ name: 'admin' }])
          .withProfile({ is_admin: true })
          .withAuthenticated(true)
        ,
      },
    };

    context = {
      pathInfo: {
        headers: {
          authorization: 'Bearer token123',
          'x-product': 'abcd',
        },
      },
      dataAccess: mockDataAccess,
      ...authContextAdmin,
    };

    brandsController = BrandsController(context, loggerStub, mockEnv);
  });

  afterEach(() => {
    sandbox.restore();
  });

  describe('distinct writer routing at binding boundaries', () => {
    const brandId = 'a1111111-1111-4111-b111-111111111111';
    const failure = Object.assign(new Error('The brand changed; reload before retrying.'), {
      status: 409, code: 'brand_stale_write',
    });

    ['createBrandForOrg', 'activateBrandForOrg', 'transitionBrandStatusForOrg'].forEach((method) => {
      it(`${method} uses a distinct writer at the binding boundary`, async () => {
        const reader = { from: sinon.stub().throws(new Error('Replica must not be used')), rpc: sinon.stub() };
        const writer = { name: 'writer' };
        const factory = sinon.stub().returns(writer);
        const upsert = sinon.stub().rejects(failure);
        const getBrand = sinon.stub().rejects(failure);
        const resolve = sinon.stub().resolves(brandId);
        const setStatus = sinon.stub().rejects(failure);
        const prepare = sinon.stub().resolves({ candidateId: brandId, admission: {} });
        const { default: Controller } = await esmock('../../src/controllers/brands.js', {
          '../../src/support/data-access.js': { createWriterPostgrestClient: factory },
          '../../src/support/brands-storage.js': {
            upsertBrand: upsert,
            getBrandById: getBrand,
            setBrandStatus: setStatus,
            cancelProvisioningAttemptWithRetry: sinon.stub().resolves(),
            assertPrimarySiteAvailable: prepare,
            readSerenityFlagScopes: sinon.stub().resolves({ orgRow: null, brandRows: new Map() }),
          },
          '../../src/support/prompts-storage.js': { resolveBrandUuid: resolve },
          '../../src/support/serenity/serenity-active.js': {
            isSerenityActiveForOrg: sinon.stub().resolves(false),
          },
        });
        const controller = Controller(context, loggerStub, mockEnv);
        const response = await controller[method]({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId },
          data: { name: 'Writer brand', status: 'pending', generatePrompts: false },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: reader } },
        });
        expect(response.status).to.equal(409);
        expect((await response.json()).code).to.equal('brand_stale_write');
        expect(factory).to.have.been.calledOnce;
        if (method === 'createBrandForOrg') {
          expect(prepare.firstCall.args[0].postgrestClient).to.equal(writer);
          expect(upsert.firstCall.args[0].postgrestClient).to.equal(writer);
        } else {
          expect((method === 'activateBrandForOrg' ? getBrand : resolve).firstCall.args[2])
            .to.equal(writer);
          if (method === 'transitionBrandStatusForOrg') {
            expect(setStatus.firstCall.args[0].postgrestClient).to.equal(writer);
          }
        }
        expect(reader.from).not.to.have.been.called;
        expect(reader.rpc).not.to.have.been.called;
      });
    });

    it('returns a typed sanitized request failure when writer routing cannot be constructed', async () => {
      const { createWriterPostgrestClient } = await import('../../src/support/data-access.js');
      const { default: Controller } = await esmock('../../src/controllers/brands.js', {
        '../../src/support/data-access.js': { createWriterPostgrestClient },
      });
      const response = await Controller(context, loggerStub, mockEnv).createBrandForOrg({
        ...context,
        env: { AWS_ENV: 'prod', POSTGREST_URL: 'invalid URL with private-key' },
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Writer failure', status: 'pending' },
      });
      expect(response.status).to.equal(503);
      const body = await response.json();
      expect(body.code).to.equal('shared_site_admission_unavailable');
      expect(JSON.stringify(body)).not.to.include('private-key');
    });
  });

  it('throws an error if context is not an object', () => {
    expect(() => BrandsController()).to.throw('Context required');
  });

  it('throws an error if data access is not an object', () => {
    expect(() => BrandsController({ dataAccess: {} })).to.throw('Data access required');
  });

  it('throws an error if env is not an object', () => {
    expect(() => BrandsController(context, loggerStub)).to.throw('Environment object required');
  });

  // LLMO-8808 / LLMO-8797: org-scoped writes checked membership only. On org-level
  // routes the FACS wrapper defers to the handler, and on brand routes it is bypassed
  // while the rollout flag is off, so a view-only member could configure the org.
  describe('org write capability gates (LLMO-8808)', () => {
    const GATE_BRAND_UUID = 'b8808000-0000-4000-8000-000000000001';
    const OTHER_BRAND_UUID = 'b8808000-0000-4000-8000-000000000002';
    const GATE_TOPIC_UUID = 'b8808000-0000-4000-8000-000000000003';
    const WRITE_METHODS = new Set(['insert', 'update', 'upsert', 'delete', 'rpc']);

    const memberProfile = {
      is_admin: false,
      is_llmo_administrator: false,
      sub: 'fake-user-8808@AdobeID',
      tenants: [{ id: IMS_ORG_ID.split('@')[0] }],
    };
    const viewOnlyProfile = {
      ...memberProfile, facs_enabled: true, facs_permissions: ['llmo/can_view'],
    };

    let writes;
    let tablesQueried;
    let mappings;
    let mappingsError;

    // Chainable PostgREST fake. Every call returns the chain; awaiting it resolves the
    // table's result. Write verbs (and RPC calls) are recorded so a denial can prove nothing
    // persisted.
    const fakePostgrest = () => ({
      rpc: (...args) => {
        writes.push({ table: 'rpc', prop: 'rpc', args });
        return Promise.resolve({ data: null, error: null });
      },
      from: (table) => {
        tablesQueried.push(table);
        const filters = {};
        const resultFor = () => {
          // LLMO-10196: the knowledge base routes answer 404 unless their flag is on.
          if (table === 'feature_flags' && filters.flag_name === 'abv_claims_knowledge_base') {
            return { data: [{ brand_id: null, flag_value: true }], error: null };
          }
          if (table === 'facs_access_mappings') {
            return mappingsError
              ? { data: null, error: { message: 'boom' } }
              : { data: mappings, error: null };
          }
          if (table === 'brands') {
            return { data: { id: GATE_BRAND_UUID, status: 'active' }, error: null };
          }
          return { data: null, error: null };
        };
        const chain = new Proxy({}, {
          get(_, prop) {
            if (prop === 'then') {
              return (resolve, reject) => Promise.resolve(resultFor()).then(resolve, reject);
            }
            if (prop === 'maybeSingle' || prop === 'single') {
              return () => Promise.resolve(resultFor());
            }
            return (...args) => {
              if (WRITE_METHODS.has(prop)) {
                writes.push({ table, prop, args });
              }
              if (prop === 'eq') {
                const [column, value] = args;
                filters[column] = value;
              }
              return chain;
            };
          },
        });
        return chain;
      },
    });

    const controllerFor = (profile, extraAttributes = {}) => {
      mockDataAccess.services.postgrestClient = fakePostgrest();
      const ctx = {
        ...context,
        pathInfo: { headers: { ...context.pathInfo.headers, 'x-product': 'LLMO' } },
        dataAccess: mockDataAccess,
        attributes: {
          ...extraAttributes,
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile(profile)
            .withAuthenticated(true),
        },
      };
      return { controller: BrandsController(ctx, loggerStub, mockEnv), ctx };
    };

    const call = (profile, [method, params, data], extraAttributes) => {
      const { controller, ctx } = controllerFor(profile, extraAttributes);
      return controller[method]({
        ...ctx,
        params: { spaceCatId: ORGANIZATION_ID, ...params },
        data,
      });
    };

    const orgLevel = [
      [['createCategoryForOrg', {}, { name: 'Gate Category' }], 'llmo/can_configure'],
      [['updateCategoryForOrg', { categoryId: CATEGORY_UUID }, { name: 'Renamed' }], 'llmo/can_configure'],
      [['deleteCategoryForOrg', { categoryId: CATEGORY_UUID }, undefined], 'llmo/can_configure'],
      [['createTopicForOrg', {}, { name: 'Gate Topic' }], 'llmo/can_configure'],
      [['updateTopicForOrg', { topicId: GATE_TOPIC_UUID }, { name: 'Renamed' }], 'llmo/can_configure'],
      [['deleteTopicForOrg', { topicId: GATE_TOPIC_UUID }, undefined], 'llmo/can_configure'],
      [['createBrandForOrg', {}, { name: 'Gate Brand' }], 'llmo/can_onboard'],
    ];
    const brandScoped = [
      ['updateBrandForOrg', { brandId: GATE_BRAND_UUID }, { description: 'changed' }],
      ['transitionBrandStatusForOrg', { brandId: GATE_BRAND_UUID }, { status: 'active' }],
      ['deleteBrandForOrg', { brandId: GATE_BRAND_UUID }, undefined],
      ['activateBrandForOrg', { brandId: GATE_BRAND_UUID }, { generatePrompts: false }],
      ['setBrandSocialStatusForOrg', { brandId: GATE_BRAND_UUID }, { url: 'https://social.example', status: 'active' }],
      ['setBrandUrlStatusForOrg', { brandId: GATE_BRAND_UUID }, { url: 'https://url.example', status: 'active' }],
      ['setBrandCompetitorStatusForOrg', { brandId: GATE_BRAND_UUID }, { name: 'Rival', status: 'ignored' }],
      ['setBrandAssociatedBrandStatusForOrg', { brandId: GATE_BRAND_UUID }, { name: 'Sibling', status: 'active' }],
      ['updateBrandContextForOrg', { brandId: GATE_BRAND_UUID }, { brandTagline: 'Edited' }],
      // LLMO-9462: the edit is one RPC call, recorded as a write by fakePostgrest.
      ['updateBrandContextDetailsForOrg', { brandId: GATE_BRAND_UUID }, { items: [{ section: 'aliases', id: GATE_TOPIC_UUID, status: 'active' }] }],
      // LLMO-9750: a save or a dismissal is one RPC call.
      ['saveBrandContextTextForOrg', { brandId: GATE_BRAND_UUID }, { text: 'Edited', expectedApprovedAt: null }],
      ['dismissBrandContextSuggestionForOrg', { brandId: GATE_BRAND_UUID }, { fingerprint: 'fp-1' }],
      // LLMO-8877
      ['createPromptsByBrand', { brandId: GATE_BRAND_UUID }, [{ prompt: 'New', regions: ['us'] }]],
      ['updatePromptByBrandAndId', { brandId: GATE_BRAND_UUID, promptId: 'prompt-8877' }, { prompt: 'Edited' }],
      ['deletePromptByBrandAndId', { brandId: GATE_BRAND_UUID, promptId: 'prompt-8877' }, undefined],
      ['bulkDeletePromptsByBrand', { brandId: GATE_BRAND_UUID }, { promptIds: ['prompt-8877'] }],
      ['putBrandDocumentForOrg', { brandId: GATE_BRAND_UUID, name: 'goals' }, { content: '# Goals' }],
      // LLMO-10196: each knowledge base write is one RPC call.
      ['addKnowledgeBaseDomainForOrg', { brandId: GATE_BRAND_UUID }, { domain: 'who.int' }],
      ['removeKnowledgeBaseDomainForOrg', { brandId: GATE_BRAND_UUID, domain: 'who.int' }, undefined],
    ];
    const all = [
      ...orgLevel,
      ...brandScoped.map((spec) => [spec, 'llmo/can_configure']),
    ];

    const expectDenied = async (response, capability) => {
      expect(response.status).to.equal(403);
      expect((await response.json()).message).to.equal(`Missing required capability: ${capability}`);
      expect(writes, 'nothing persisted on denial').to.deep.equal([]);
      expect(loggerStub.info).to.have.been.calledWithMatch(
        sinon.match(new RegExp(`^\\[acl\\] Denied .+ - reason=\\S+ capability=${capability} organizationId=${ORGANIZATION_ID}`)),
      );
    };
    // Minimal fixtures may reach a business error, including the missing binding RPC.
    // An authorization-store 503 must still fail this assertion.
    const expectAdmitted = async (response) => {
      expect(response.status).to.not.be.oneOf([401, 403]);
      if (response.status === 503) {
        expect(await response.json()).to.include({ code: 'shared_site_admission_unavailable' });
      }
      expect(
        tablesQueried.filter((t) => t !== 'facs_access_mappings' && t !== 'feature_flags'),
        'handler reached tenant data',
      ).to.not.be.empty;
      expect(loggerStub.info).to.not.have.been.calledWithMatch(sinon.match(/^\[acl\] Denied/));
    };

    beforeEach(() => {
      writes = [];
      tablesQueried = [];
      mappings = [];
      mappingsError = false;
      // Every caller here is an LLMO-entitled org member, so the brand-context route reaches
      // its capability gate instead of stopping at the LLMO product check.
      sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').resolves();
    });

    all.forEach(([spec, capability]) => {
      const [method] = spec;

      it(`${method} returns 403 for a view-only FACS member and persists nothing`, async () => {
        await expectDenied(await call(viewOnlyProfile, spec), capability);
      });

      it(`${method} returns 403 for a view-only member behind the wrapper's deferred marker`, async () => {
        const marker = { facs: { enabled: true, product: 'LLMO', subjectId: memberProfile.sub } };
        await expectDenied(await call(viewOnlyProfile, spec, marker), capability);
      });

      it(`${method} returns 403 for a legacy member who is not an LLMO administrator`, async () => {
        await expectDenied(await call(memberProfile, spec), capability);
      });

      it(`${method} admits a FACS member holding ${capability}`, async () => {
        await expectAdmitted(await call({
          ...viewOnlyProfile, facs_permissions: [capability],
        }, spec));
      });

      it(`${method} admits a legacy LLMO administrator`, async () => {
        await expectAdmitted(await call({ ...memberProfile, is_llmo_administrator: true }, spec));
      });
    });

    it('createBrandForOrg denies a member holding only llmo/can_configure', async () => {
      const editor = { ...viewOnlyProfile, facs_permissions: ['llmo/can_configure'] };
      await expectDenied(await call(editor, orgLevel[6][0]), 'llmo/can_onboard');
    });

    it('ignores the legacy LLMO-admin claim on a FACS session', async () => {
      const spec = brandScoped.find(([method]) => method === 'createPromptsByBrand');
      await expectDenied(
        await call({ ...viewOnlyProfile, is_llmo_administrator: true }, spec),
        'llmo/can_configure',
      );
    });

    it('putBrandDocumentForOrg writes nothing to S3 when denied', async () => {
      const send = sandbox.stub().resolves({});
      const { controller, ctx } = controllerFor(viewOnlyProfile);
      const response = await controller.putBrandDocumentForOrg({
        ...ctx,
        s3: { s3Client: { send }, s3Bucket: 'fake-bucket', PutObjectCommand: class { constructor(input) { this.input = input; } } },
        params: { spaceCatId: ORGANIZATION_ID, brandId: GATE_BRAND_UUID, name: 'goals' },
        data: { content: '# Goals' },
      });

      expect(response.status).to.equal(403);
      expect(send).to.not.have.been.called;
    });

    it('org-level writes ignore brand-scoped state grants', async () => {
      mappings = [{ resource_id: GATE_BRAND_UUID, granted_capabilities: ['llmo/can_configure'] }];
      await expectDenied(await call(viewOnlyProfile, orgLevel[0][0]), 'llmo/can_configure');
    });

    brandScoped.forEach((spec) => {
      const [method] = spec;

      it(`${method} admits a member whose state grant covers this brand`, async () => {
        mappings = [{ resource_id: GATE_BRAND_UUID, granted_capabilities: ['llmo/can_configure'] }];
        await expectAdmitted(await call(viewOnlyProfile, spec));
      });

      it(`${method} denies a member whose state grant covers another brand`, async () => {
        mappings = [{ resource_id: OTHER_BRAND_UUID, granted_capabilities: ['llmo/can_configure'] }];
        await expectDenied(await call(viewOnlyProfile, spec), 'llmo/can_configure');
      });

      it(`${method} returns 503 and persists nothing when the state layer fails`, async () => {
        mappingsError = true;
        const response = await call(viewOnlyProfile, spec);
        expect(response.status).to.equal(503);
        expect(writes).to.deep.equal([]);
        expect(loggerStub.error).to.have.been.calledWithMatch(sinon.match(/^\[acl\] State layer unavailable/));
      });
    });
  });

  describe('getBrandsForOrganization', () => {
    it('returns brands for a valid organization', async () => {
      const mockBrands = [{ id: 'brand1' }, { id: 'brand2' }];
      const brandClientStub = {
        getBrandsForOrganization: sinon.stub().resolves(mockBrands),
      };
      context.brandClient = brandClientStub;

      const response = await brandsController.getBrandsForOrganization({
        ...context,
        params: { organizationId: ORGANIZATION_ID },
        env: {
          BRAND_API_BASE_URL: 'https://brand-api.com',
          BRAND_API_KEY: 'brand-api-key',
        },
      });

      expect(response.status).to.equal(200);
      const brands = await response.json();
      expect(brands).to.deep.equal(mockBrands);
      expect(brandClientStub.getBrandsForOrganization).to.have.been.calledWith(IMS_ORG_ID, 'Bearer token123');
    });

    it('returns bad request if organization ID is not provided', async () => {
      const response = await brandsController.getBrandsForOrganization({
        ...context,
        params: {},
      });

      expect(response.status).to.equal(400);
      const error = await response.json();
      expect(error).to.have.property('message', 'Organization ID required');
    });

    it('returns not found if organization does not exist', async () => {
      mockDataAccess.Organization.findById.resolves(null);

      const response = await brandsController.getBrandsForOrganization({
        ...context,
        params: { organizationId: ORGANIZATION_ID },
      });

      expect(response.status).to.equal(404);
      const error = await response.json();
      expect(error).to.have.property('message', `Organization not found: ${ORGANIZATION_ID}`);
    });

    it('returns bad request if authorization header is missing', async () => {
      const response = await brandsController.getBrandsForOrganization({
        ...context,
        pathInfo: { headers: {} },
        params: { organizationId: ORGANIZATION_ID },
      });
      expect(response.status).to.equal(400);
      expect(response.headers.has('x-error')).to.be.true;
      expect(response.headers.get('x-error')).to.equal('Missing Authorization header');
    });

    it('returns forbidden if user does not have access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedBrandsController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);
      const response = await unauthorizedBrandsController.getBrandsForOrganization({
        params: { organizationId: ORGANIZATION_ID },
      });

      expect(response.status).to.equal(403);
    });
  });

  describe('getBrandGuidelinesForSite', () => {
    it('returns brand guidelines for a valid site', async () => {
      const mockGuidelines = { theme: 'dark', colors: ['#000', '#fff'] };
      const brandClientStub = {
        getBrandGuidelines: sinon.stub().resolves(mockGuidelines),
      };
      context.brandClient = brandClientStub;

      const response = await brandsController.getBrandGuidelinesForSite({
        ...context,
        params: { siteId: SITE_ID },
        env: {
          BRAND_API_BASE_URL: 'https://brand-api.com',
          BRAND_API_KEY: 'brand-api-key',
        },
      });
      expect(response.status).to.equal(200);
      const guidelines = await response.json();
      expect(guidelines).to.deep.equal(mockGuidelines);
      expect(brandClientStub.getBrandGuidelines).to.have.been.calledWith(
        {
          brandId: BRAND_ID,
          userId: USER_ID,
        },
        IMS_ORG_ID,
        {
          host: mockEnv.BRAND_IMS_HOST,
          clientId: mockEnv.BRAND_IMS_CLIENT_ID,
          clientCode: mockEnv.BRAND_IMS_CLIENT_CODE,
          clientSecret: mockEnv.BRAND_IMS_CLIENT_SECRET,
        },
      );
    });

    it('returns bad request if site ID is not provided', async () => {
      const response = await brandsController.getBrandGuidelinesForSite({
        ...context,
        params: {},
      });

      expect(response.status).to.equal(400);
      const error = await response.json();
      expect(error).to.have.property('message', 'Site ID required');
    });

    it('returns not found if site does not exist', async () => {
      mockDataAccess.Site.findById.resolves(null);

      const response = await brandsController.getBrandGuidelinesForSite({
        ...context,
        params: { siteId: SITE_ID },
      });

      expect(response.status).to.equal(404);
      const error = await response.json();
      expect(error).to.have.property('message', `Site not found: ${SITE_ID}`);
    });

    it('returns not found if organization does not exist for site', async () => {
      mockDataAccess.Organization.findById.resolves(null);

      const response = await brandsController.getBrandGuidelinesForSite({
        ...context,
        params: { siteId: SITE_ID },
      });

      expect(response.status).to.equal(404);
      const error = await response.json();
      expect(error).to.have.property('message', `Organization not found for site: ${SITE_ID}`);
    });

    it('returns not found if brand mapping does not exist', async () => {
      const siteWithoutBrand = new Site(
        {
          entities: {
            site: {
              model: {
                indexes: {},
                schema: {
                  attributes: {
                    config: { type: 'any', name: 'config', get: (value) => Config(value) },
                    organizationId: { type: 'string', name: 'organizationId', get: (value) => value },
                  },
                },
              },
              patch: sinon.stub().returns({
                composite: () => ({ go: () => {} }),
                set: () => {},
              }),
            },
          },
        },
        {
          log: loggerStub,
          getCollection: stub().returns({
            schema: SiteSchema,
            findById: stub(),
          }),
        },
        SiteSchema,
        {
          siteId: SITE_ID,
          config: Config({}),
        },
        loggerStub,
      );
      mockDataAccess.Site.findById.resolves(siteWithoutBrand);

      const response = await brandsController.getBrandGuidelinesForSite({
        ...context,
        params: { siteId: SITE_ID },
      });

      expect(response.status).to.equal(404);
      const error = await response.json();
      expect(error).to.have.property('message', `Brand config is missing, brandId or userId for site ID: ${SITE_ID}`);
    });

    it('returns unauthorized if IMS config is missing', async () => {
      mockEnv = {
        OTHER_SECRETS: 'other-secrets',
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandGuidelinesForSite({
        ...context,
        params: { siteId: SITE_ID },
      });

      expect(response.status).to.equal(400);
      expect(response.headers.has('x-error')).to.be.true;
      expect(response.headers.get('x-error')).to.equal('IMS Config not found in the environment');
    });

    it('returns forbidden if user does not have access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedBrandsController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);
      const response = await unauthorizedBrandsController.getBrandGuidelinesForSite({
        params: { siteId: SITE_ID },
      });

      expect(response.status).to.equal(403);
    });

    describe('Brand Governance Agent priority chain', () => {
      const BRAND_GOV_ENV = {
        IMS_HOST: 'https://ims-na1.adobelogin.com',
        BRAND_GOV_IMS_CLIENT_ID: 'gov-client-id',
        BRAND_GOV_IMS_CLIENT_CODE: 'gov-client-code',
        BRAND_GOV_IMS_CLIENT_SECRET: 'gov-client-secret',
      };

      const makeSiteWithoutBrand = () => new Site(
        {
          entities: {
            site: {
              model: {
                indexes: {},
                schema: {
                  attributes: {
                    config: { type: 'any', name: 'config', get: (value) => Config(value) },
                    organizationId: { type: 'string', name: 'organizationId', get: (value) => value },
                  },
                },
              },
              patch: sinon.stub().returns({
                composite: () => ({ go: () => {} }),
                set: () => {},
              }),
            },
          },
        },
        {
          log: loggerStub,
          getCollection: stub().returns({ schema: SiteSchema, findById: stub() }),
        },
        SiteSchema,
        { siteId: SITE_ID, config: Config({}) },
        loggerStub,
      );

      it('returns Brand Governance guidelines and skips Brand Publish when site is registered in governance', async () => {
        const mockGovGuidelines = {
          id: 'frescopa-2A53',
          name: 'Frescopa Coffee',
          imsOrgId: IMS_ORG_ID,
          guidelines: [{ name: 'Sophisticated Voice', text: 'Use sensory language' }],
        };
        const brandGovClientStub = {
          getBrandGuidelinesForUrl: sinon.stub().resolves(mockGovGuidelines),
        };
        const brandClientStub = { getBrandGuidelines: sinon.stub() };
        const govContext = {
          ...context,
          brandGovernanceClient: brandGovClientStub,
          brandClient: brandClientStub,
        };
        const govEnv = { ...mockEnv, ...BRAND_GOV_ENV };
        const govController = BrandsController(govContext, loggerStub, govEnv);

        const response = await govController.getBrandGuidelinesForSite({
          ...govContext,
          params: { siteId: SITE_ID },
        });

        expect(response.status).to.equal(200);
        const guidelines = await response.json();
        expect(guidelines).to.deep.equal(mockGovGuidelines);
        expect(brandGovClientStub.getBrandGuidelinesForUrl).to.have.been.calledOnceWith(
          'https://site1.com',
          IMS_ORG_ID,
          {
            host: BRAND_GOV_ENV.IMS_HOST,
            clientId: BRAND_GOV_ENV.BRAND_GOV_IMS_CLIENT_ID,
            clientCode: BRAND_GOV_ENV.BRAND_GOV_IMS_CLIENT_CODE,
            clientSecret: BRAND_GOV_ENV.BRAND_GOV_IMS_CLIENT_SECRET,
          },
        );
        expect(brandClientStub.getBrandGuidelines).to.not.have.been.called;
      });

      it('falls back to Brand Publish when Brand Governance returns null (site not in governance)', async () => {
        const mockGuidelines = { theme: 'dark', colors: ['#000', '#fff'] };
        const brandGovClientStub = {
          getBrandGuidelinesForUrl: sinon.stub().resolves(null),
        };
        const brandClientStub = { getBrandGuidelines: sinon.stub().resolves(mockGuidelines) };
        const govContext = {
          ...context,
          brandGovernanceClient: brandGovClientStub,
          brandClient: brandClientStub,
        };
        const govEnv = { ...mockEnv, ...BRAND_GOV_ENV };
        const govController = BrandsController(govContext, loggerStub, govEnv);

        const response = await govController.getBrandGuidelinesForSite({
          ...govContext,
          params: { siteId: SITE_ID },
          env: { BRAND_API_BASE_URL: 'https://brand-api.com', BRAND_API_KEY: 'brand-api-key' },
        });

        expect(response.status).to.equal(200);
        const guidelines = await response.json();
        expect(guidelines).to.deep.equal(mockGuidelines);
        expect(brandGovClientStub.getBrandGuidelinesForUrl).to.have.been.calledOnce;
        expect(brandClientStub.getBrandGuidelines).to.have.been.calledOnce;
      });

      it('returns 404 when Brand Governance returns null and brand config is also missing', async () => {
        mockDataAccess.Site.findById.resolves(makeSiteWithoutBrand());
        const brandGovClientStub = { getBrandGuidelinesForUrl: sinon.stub().resolves(null) };
        const govContext = { ...context, brandGovernanceClient: brandGovClientStub };
        const govEnv = { ...mockEnv, ...BRAND_GOV_ENV };
        const govController = BrandsController(govContext, loggerStub, govEnv);

        const response = await govController.getBrandGuidelinesForSite({
          ...govContext,
          params: { siteId: SITE_ID },
          env: { BRAND_API_BASE_URL: 'https://brand-api.com', BRAND_API_KEY: 'brand-api-key' },
        });

        expect(response.status).to.equal(404);
        const error = await response.json();
        expect(error).to.have.property('message', `Brand config is missing, brandId or userId for site ID: ${SITE_ID}`);
      });

      it('skips Brand Governance and uses Brand Publish when gov env vars are not configured', async () => {
        const mockGuidelines = { theme: 'light' };
        const brandClientStub = { getBrandGuidelines: sinon.stub().resolves(mockGuidelines) };
        const govClientStub = { getBrandGuidelinesForUrl: sinon.stub() };
        // mockEnv has no BRAND_GOV_IMS_* vars — govConfig will be null, gov path skipped
        const noGovContext = {
          ...context, brandClient: brandClientStub, brandGovernanceClient: govClientStub,
        };

        const response = await brandsController.getBrandGuidelinesForSite({
          ...noGovContext,
          params: { siteId: SITE_ID },
          env: { BRAND_API_BASE_URL: 'https://brand-api.com', BRAND_API_KEY: 'brand-api-key' },
        });

        expect(response.status).to.equal(200);
        expect(govClientStub.getBrandGuidelinesForUrl).to.not.have.been.called;
        expect(brandClientStub.getBrandGuidelines).to.have.been.calledOnce;
      });

      it('falls back to Brand Publish when Brand Governance client throws', async () => {
        const mockGuidelines = { theme: 'dark' };
        const brandGovClientStub = {
          getBrandGuidelinesForUrl: sinon.stub().rejects(new Error('Brand Governance API unavailable')),
        };
        const brandClientStub = { getBrandGuidelines: sinon.stub().resolves(mockGuidelines) };
        const govContext = {
          ...context, brandGovernanceClient: brandGovClientStub, brandClient: brandClientStub,
        };
        const govEnv = { ...mockEnv, ...BRAND_GOV_ENV };
        const govController = BrandsController(govContext, loggerStub, govEnv);

        const response = await govController.getBrandGuidelinesForSite({
          ...govContext,
          params: { siteId: SITE_ID },
          env: { BRAND_API_BASE_URL: 'https://brand-api.com', BRAND_API_KEY: 'brand-api-key' },
        });

        expect(response.status).to.equal(200);
        expect(brandGovClientStub.getBrandGuidelinesForUrl).to.have.been.calledOnce;
        expect(brandClientStub.getBrandGuidelines).to.have.been.calledOnce;
      });

      it('returns 500 when Brand Governance throws and Brand Publish also fails', async () => {
        const brandGovClientStub = {
          getBrandGuidelinesForUrl: sinon.stub().rejects(new Error('Brand Governance API unavailable')),
        };
        const brandClientStub = { getBrandGuidelines: sinon.stub().rejects(new Error('Brand Publish also down')) };
        const govContext = {
          ...context, brandGovernanceClient: brandGovClientStub, brandClient: brandClientStub,
        };
        const govEnv = { ...mockEnv, ...BRAND_GOV_ENV };
        const govController = BrandsController(govContext, loggerStub, govEnv);

        const response = await govController.getBrandGuidelinesForSite({
          ...govContext,
          params: { siteId: SITE_ID },
          env: { BRAND_API_BASE_URL: 'https://brand-api.com', BRAND_API_KEY: 'brand-api-key' },
        });

        expect(response.status).to.equal(500);
      });
    });
  });

  describe('listPromptsByBrand (brand-scoped prompts CRUD)', () => {
    const BRAND_UUID = 'd1111111-1111-4111-b111-111111111111';
    const PROMPT_ID = 'prompt-1';
    const GENERATION_ID = '22222222-2222-4222-b222-222222222222';
    const GENERATION_STARTED_AT = '2026-09-18T08:30:00Z';
    const serviceAuthInfo = (isAdmin = false) => ({
      getType: () => 'jwt',
      getScopes: () => [],
      isAdmin: () => false,
      isReadOnlyAdmin: () => false,
      isS2SConsumer: () => true,
      isS2SAdmin: () => isAdmin,
      hasOrganization: () => true,
      profile: { email: 'drs@service' },
    });

    const generationOutcome = (overrides = {}) => ({
      stale_generation: false,
      refused: false,
      created_count: 1,
      updated_count: 0,
      skipped_count: 0,
      candidate_count: 0,
      expired_count: 0,
      active_after: 1,
      expire_fraction: 0,
      applied_generation_id: GENERATION_ID,
      applied_generation_started_at: GENERATION_STARTED_AT,
      ...overrides,
    });

    const makeGenerationClient = (outcome) => {
      const rpc = sandbox.stub().resolves({ data: [outcome], error: null });
      return {
        rpc,
        from: sandbox.stub().callsFake((table) => {
          if (table === 'categories' || table === 'topics') {
            return {
              select: () => ({
                eq: () => Promise.resolve({ data: [], error: null }),
              }),
            };
          }
          return {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            maybeSingle: sandbox.stub().resolves(
              table === 'brands'
                ? { data: { id: BRAND_UUID }, error: null }
                : { data: null, error: null },
            ),
          };
        }),
      };
    };

    beforeEach(() => {
      const promptRow = {
        id: BRAND_UUID,
        prompt_id: PROMPT_ID,
        name: 'Test Prompt',
        text: 'What is the best product?',
        regions: ['us'],
        status: 'active',
        origin: 'human',
        updated_at: '2026-01-01T00:00:00Z',
        updated_by: 'system',
        brands: { id: BRAND_UUID, name: 'Test Brand' },
        categories: {
          id: 'cat-uuid', category_id: 'cat-1', name: 'Category', origin: 'human',
        },
        topics: {
          id: 'topic-uuid', topic_id: 'topic-1', name: 'Topic', category_id: 'cat-1',
        },
      };
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => {
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            update: sandbox.stub().returnsThis(),
            or: sandbox.stub().returnsThis(),
            contains: sandbox.stub().returnsThis(),
            overlaps: sandbox.stub().returnsThis(),
            range: sandbox.stub().resolves({
              data: table === 'prompts' ? [promptRow] : [],
              error: null,
              count: 1,
            }),
            maybeSingle: sandbox.stub().callsFake(() => {
              if (table === 'brands') {
                return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
              }
              if (table === 'llmo_customer_config') {
                return Promise.resolve({
                  data: {
                    config: {
                      customer: {
                        brands: [{ id: 'chevrolet', name: 'Chevrolet' }],
                      },
                    },
                  },
                  error: null,
                });
              }
              if (table === 'prompts') {
                return Promise.resolve({
                  data: {
                    prompt_id: PROMPT_ID,
                    name: 'Test',
                    text: 'Prompt text',
                    regions: [],
                    status: 'active',
                    origin: 'human',
                    updated_at: '2026-01-01T00:00:00Z',
                    updated_by: 'system',
                    brands: { id: BRAND_UUID, name: 'Test Brand' },
                    categories: null,
                    topics: null,
                  },
                  error: null,
                });
              }
              return Promise.resolve({ data: null, error: null });
            }),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(503);
    });

    it('returns bad request when spaceCatId is missing', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.include('Organization ID');
    });

    it('returns bad request when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
    });

    it('returns bad request when brandId is missing', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.include('Brand ID');
    });

    it('returns bad request when limit is invalid', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString: 'limit=99999' } },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.include('Limit');
    });

    it('listPromptsByBrand returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.listPromptsByBrand({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(403);
    });

    it('returns 200 with paginated prompts when brand exists', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.have.property('items').that.is.an('array');
      expect(body).to.have.property('total');
      expect(body).to.have.property('limit');
      expect(body).to.have.property('page');
    });

    it('listPromptsByBrand returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          or: sandbox.stub().returnsThis(),
          contains: sandbox.stub().returnsThis(),
          overlaps: sandbox.stub().returnsThis(),
          range: sandbox.stub().rejects(new Error('DB connection lost')),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
            }
            if (table === 'llmo_customer_config') {
              return Promise.resolve({
                data: { config: { customer: { brands: [] } } }, error: null,
              });
            }
            return Promise.resolve({ data: null, error: null });
          }),
        };
        return chain;
      });

      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(500);
    });

    describe('onboarding_plg DRS-vs-Mystique parallel source resolution', () => {
      const makeChain = (bare) => {
        const chain = {};
        chain.select = sandbox.stub().returns(chain);
        chain.eq = sandbox.stub().returns(chain);
        chain.neq = sandbox.stub().returns(chain);
        chain.or = sandbox.stub().returns(chain);
        chain.order = sandbox.stub().returns(chain);
        chain.overlaps = sandbox.stub().returns(chain);
        chain.contains = sandbox.stub().returns(chain);
        chain.range = sandbox.stub().resolves(bare);
        chain.maybeSingle = sandbox.stub().resolves(bare);
        chain.then = (resolve) => Promise.resolve(bare).then(resolve);
        return chain;
      };

      let promptsChain;
      let brandSiteId;
      let featureFlagRows;
      let featureFlagsShouldThrow;

      const wireFrom = () => {
        promptsChain = makeChain({
          data: [], error: null, count: 0,
        });
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
          if (table === 'prompts') {
            return promptsChain;
          }
          if (table === 'brands') {
            return makeChain({
              data: { id: BRAND_UUID, site_id: brandSiteId ?? null }, error: null,
            });
          }
          if (table === 'feature_flags') {
            if (featureFlagsShouldThrow) {
              throw new Error('simulated feature_flags outage');
            }
            return makeChain({ data: featureFlagRows, error: null });
          }
          return makeChain({ data: null, error: null });
        });
      };

      beforeEach(() => {
        brandSiteId = null;
        featureFlagRows = [];
        featureFlagsShouldThrow = false;
        wireFrom();
      });

      const list = async (rawQueryString) => brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString } },
        dataAccess: mockDataAccess,
      });

      it('excludes base_url_mystique by default when the brand has no primary site (today\'s behavior, every real org)', async () => {
        const response = await list(undefined);

        expect(response.status).to.equal(200);
        expect(promptsChain.neq).to.have.been.calledWith('source_canonical', 'base-url-mystique');
        // getBrandBaseSiteId resolves null, so this never needed the flag at all.
        expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.calledWith('feature_flags');
      });

      it('excludes base_url_mystique when the brand has a site but the flag is off', async () => {
        brandSiteId = 'site-without-cutover';
        wireFrom();

        const response = await list(undefined);

        expect(response.status).to.equal(200);
        expect(promptsChain.neq).to.have.been.calledWith('source_canonical', 'base-url-mystique');
      });

      it('excludes base_url instead when the site-keyed flag override is on', async () => {
        brandSiteId = 'site-with-cutover';
        featureFlagRows = [{
          id: 'ff-1',
          organization_id: ORGANIZATION_ID,
          product: 'LLMO',
          flag_name: 'mystique_onboarding_plg_data_source_enabled',
          flag_value: true,
          brand_id: brandSiteId,
        }];
        wireFrom();

        const response = await list(undefined);

        expect(response.status).to.equal(200);
        expect(promptsChain.neq).to.have.been.calledWith('source_canonical', 'base-url');
        expect(promptsChain.neq).to.not.have.been.calledWith('source_canonical', 'base-url-mystique');
      });

      it('never applies the exclusion when the caller explicitly requests a source', async () => {
        const response = await list('source=base_url');

        expect(response.status).to.equal(200);
        expect(promptsChain.eq).to.have.been.calledWith('source_canonical', 'base-url');
        expect(promptsChain.neq).to.not.have.been.calledWith('source_canonical', 'base-url-mystique');
        expect(promptsChain.neq).to.not.have.been.calledWith('source_canonical', 'base-url');
        // An explicit source request never even resolves the brand's site.
        expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.calledWith('feature_flags');
      });

      it('fails closed to excluding base_url_mystique when the feature-flags read throws', async () => {
        brandSiteId = 'site-with-cutover';
        featureFlagsShouldThrow = true;
        wireFrom();

        const response = await list(undefined);

        expect(response.status).to.equal(200);
        expect(promptsChain.neq).to.have.been.calledWith('source_canonical', 'base-url-mystique');
        expect(loggerStub.error).to.have.been.called;
      });
    });

    it('getPromptByBrandAndId returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.getPromptByBrandAndId({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(403);
    });

    it('getPromptByBrandAndId returns 200 when prompt exists', async () => {
      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.id).to.equal(PROMPT_ID);
      expect(body.prompt).to.equal('Prompt text');
    });

    it('getPromptByBrandAndId returns 404 when prompt not found', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        neq: sandbox.stub().returnsThis(),
        order: sandbox.stub().returnsThis(),
        range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
        maybeSingle: sandbox.stub().callsFake(() => {
          if (table === 'brands') {
            return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
          }
          if (table === 'llmo_customer_config') {
            return Promise.resolve({
              data: { config: { customer: { brands: [] } } }, error: null,
            });
          }
          if (table === 'prompts') {
            return Promise.resolve({ data: null, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        }),
      }));

      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: 'nonexistent' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(404);
    });

    it('getPromptByBrandAndId returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
            }
            if (table === 'llmo_customer_config') {
              return Promise.resolve({
                data: { config: { customer: { brands: [] } } }, error: null,
              });
            }
            if (table === 'prompts') {
              return Promise.reject(new Error('DB connection lost'));
            }
            return Promise.resolve({ data: null, error: null });
          }),
        };
        return chain;
      });

      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(500);
    });

    it('createPromptsByBrand returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.createPromptsByBrand({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(403);
    });

    // LLMO-8182: `hasAccess(organization)` only proves org MEMBERSHIP. A view-only
    // member of an entitled org passed it and could write prompts (GM reported a
    // view-only user adding ~300 prompts from Visibility Overview). These assert the
    // membership-but-no-write-capability case that the old tests never covered: the
    // existing "lacks access" tests use a non-member, which fails one check earlier.
    describe('prompt write capability (LLMO-8182)', () => {
      const viewOnlyProfile = {
        is_admin: false,
        is_llmo_administrator: false,
        tenants: [{ id: IMS_ORG_ID.split('@')[0] }],
      };

      const controllerForProfile = (profile) => BrandsController({
        ...context,
        dataAccess: mockDataAccess,
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile(profile)
            .withAuthenticated(true),
        },
      }, loggerStub, mockEnv);

      const baseParams = {
        spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID,
      };

      const mutations = [
        ['createPromptsByBrand', { data: [{ prompt: 'New', regions: [] }] }],
        ['updatePromptByBrandAndId', { data: { prompt: 'Updated text' } }],
        ['deletePromptByBrandAndId', {}],
        ['bulkDeletePromptsByBrand', { data: { promptIds: [PROMPT_ID] } }],
      ];

      mutations.forEach(([method, payload]) => {
        it(`${method} returns 403 for an org member without write capability`, async () => {
          const response = await controllerForProfile(viewOnlyProfile)[method]({
            ...context,
            params: baseParams,
            dataAccess: mockDataAccess,
            ...payload,
          });

          expect(response.status).to.equal(403);
          const body = await response.json();
          expect(body.message).to.equal('Missing required capability: llmo/can_configure');
        });
      });

      it('createPromptsByBrand rejects a bulk 3000-prompt write and persists nothing', async () => {
        const insert = sandbox.stub();
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          insert,
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        }));

        const response = await controllerForProfile(viewOnlyProfile).createPromptsByBrand({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: Array.from({ length: 3000 }, (_, i) => ({ prompt: `p${i}`, regions: ['us'] })),
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(403);
        expect(insert).to.have.callCount(0);
      });

      it('createPromptsByBrand still allows a legacy LLMO administrator', async () => {
        const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
          if (table === 'prompts') {
            return {
              select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
              insert: () => ({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) }),
              update: () => ({ eq: () => thenable({ error: null }) }),
            };
          }
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
          };
          if (table === 'brands') {
            chain.maybeSingle = sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null });
          }
          if (table === 'llmo_customer_config') {
            chain.maybeSingle = sandbox.stub()
              .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
          }
          return chain;
        });

        const response = await controllerForProfile({
          ...viewOnlyProfile, is_llmo_administrator: true,
        }).createPromptsByBrand({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: [{ prompt: 'New prompt text', regions: ['us'] }],
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(201);
      });

      // The cell every FACS-migrated org depends on: an enrolled caller holding the
      // capability in its JWT for this org. A missing wrapper marker alone no longer
      // admits (LLMO-8877); see the LLMO-8808 matrix for the denials.
      it('createPromptsByBrand allows a FACS-enrolled caller holding llmo/can_configure', async () => {
        const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
          if (table === 'prompts') {
            return {
              select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
              insert: () => ({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) }),
              update: () => ({ eq: () => thenable({ error: null }) }),
            };
          }
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
          };
          if (table === 'brands') {
            chain.maybeSingle = sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null });
          }
          if (table === 'llmo_customer_config') {
            chain.maybeSingle = sandbox.stub()
              .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
          }
          return chain;
        });

        const response = await controllerForProfile({
          ...viewOnlyProfile, facs_enabled: true, facs_permissions: ['llmo/can_configure'],
        }).createPromptsByBrand({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: [{ prompt: 'New prompt text', regions: ['us'] }],
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(201);
      });

      // Second line of defence: `readOnlyAdminWrapper` does an ownership check rather
      // than blocking every non-GET, and `hasAccess` passes a read-only admin through
      // via `hasAdminReadAccess()`. So one genuinely reaches this gate.
      it('createPromptsByBrand returns 403 for a read-only admin', async () => {
        const response = await controllerForProfile({
          ...viewOnlyProfile, is_read_only_admin: true,
        }).createPromptsByBrand({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: [{ prompt: 'New', regions: [] }],
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(403);
      });

      // Regression guard for the service-principal arms: `s2sAuthWrapper` hands the
      // token to the JWT handler, so an S2S consumer looks like `type === 'jwt'`
      // WITHOUT `is_admin` and holds no LLMO claim. Gating on admin+capability alone
      // would 403 the documented DRS write path. Driven through the CONSTRUCTION
      // context, because that is the one the controller's AccessControlUtil closes over.
      it('createPromptsByBrand still allows an S2S consumer', async () => {
        const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
          if (table === 'prompts') {
            return {
              select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
              insert: () => ({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) }),
              update: () => ({ eq: () => thenable({ error: null }) }),
            };
          }
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
          };
          if (table === 'brands') {
            chain.maybeSingle = sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null });
          }
          if (table === 'llmo_customer_config') {
            chain.maybeSingle = sandbox.stub()
              .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
          }
          return chain;
        });

        const response = await controllerForProfile({
          ...viewOnlyProfile, is_s2s_consumer: true,
        }).createPromptsByBrand({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: [{ prompt: 'New prompt text', regions: ['us'] }],
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(201);
      });
    });

    it('createPromptsByBrand returns 201 with created/updated counts', async () => {
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const contextWithEmail = {
        ...context,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      };
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          const insertChain = { select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) };
          return {
            select: () => ({
              eq: () => ({
                eq: () => thenable({ data: [], error: null }),
              }),
            }),
            insert: () => insertChain,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        };
        if (table === 'brands') {
          chain.maybeSingle = sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null });
        }
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const response = await brandsController.createPromptsByBrand({
        ...contextWithEmail,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'New prompt text', regions: ['us'] }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      const body = await response.json();
      expect(body).to.have.property('created');
      expect(body).to.have.property('updated');
      expect(body).to.have.property('prompts');
    });

    it('rejects generation-aware writes from an end-user principal', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        attributes: {
          authInfo: {
            getType: () => 'jwt',
            isS2SConsumer: () => false,
            isS2SAdmin: () => false,
            profile: { email: 'user@test.com' },
          },
        },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'gsc',
          reconcile: true,
        },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.include('service principals only');
    });

    [
      null,
      {},
      'not-a-prompt-array',
    ].forEach((data) => {
      it(`rejects malformed prompt body ${JSON.stringify(data)} with a format-specific error`, async () => {
        const response = await brandsController.createPromptsByBrand({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data,
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(400);
        expect((await response.json()).message)
          .to.equal('Expected a prompt array or generation envelope');
      });
    });

    [
      {
        label: 'source is missing',
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          reconcile: true,
        },
        message: 'Prompt source required',
      },
      {
        label: 'generation ID is missing',
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'gsc',
          reconcile: true,
        },
        message: 'Generation ID must be a valid UUID',
      },
      {
        label: 'generation start time is invalid',
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: GENERATION_ID,
          generationStartedAt: 'not-a-timestamp',
          source: 'gsc',
          reconcile: true,
        },
        message: 'Generation start time must be a valid timestamp',
      },
      {
        label: 'generation start time is not ISO 8601',
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: GENERATION_ID,
          generationStartedAt: 'Sep 18 2026 08:30:00 GMT',
          source: 'gsc',
          reconcile: true,
        },
        message: 'Generation start time must be a valid timestamp',
      },
      {
        label: 'reconciliation is not requested',
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'gsc',
          reconcile: false,
        },
        message: 'must request reconciliation',
      },
    ].forEach(({ label, data, message }) => {
      it(`rejects a service generation envelope when ${label}`, async () => {
        const response = await brandsController.createPromptsByBrand({
          ...context,
          attributes: {
            authInfo: {
              getType: () => 'jwt',
              isS2SConsumer: () => true,
              isS2SAdmin: () => false,
              profile: { email: 'drs@service' },
            },
          },
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data,
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.include(message);
      });
    });

    it('rejects a generation start time beyond the future skew before organization lookup', async () => {
      mockDataAccess.Organization.findById.rejects(new Error('must not query organization'));

      const response = await brandsController.createPromptsByBrand({
        ...context,
        attributes: { authInfo: serviceAuthInfo(true) },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: GENERATION_ID,
          generationStartedAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
          source: 'gsc',
          reconcile: true,
        },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      expect((await response.json()).message)
        .to.equal('Generation start time must not be more than 5 minutes in the future');
      expect(mockDataAccess.Organization.findById).to.not.have.been.called;
    });

    it('checks promptGeneration:write before validating envelope details', async () => {
      const consumer = {
        getId: () => 'consumer-1',
        getCapabilities: () => [],
        getStatus: () => 'ACTIVE',
        isRevoked: () => false,
      };
      const generationContext = {
        ...context,
        attributes: { authInfo: serviceAuthInfo(false) },
        s2sConsumer: {
          getClientId: () => 'drs-client',
          getImsOrgId: () => IMS_ORG_ID,
        },
        dataAccess: {
          ...mockDataAccess,
          Consumer: {
            findByClientIdAndImsOrgId: sandbox.stub().resolves(consumer),
          },
        },
      };
      const controller = BrandsController(generationContext, loggerStub, mockEnv);

      const response = await controller.createPromptsByBrand({
        ...generationContext,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: 'not-a-uuid',
          generationStartedAt: 'not-a-timestamp',
          source: 'unregistered-source',
          reconcile: true,
        },
      });

      expect(response.status).to.equal(403);
      expect((await response.json()).message).to.equal('Prompt generation capability required');
    });

    it('rejects an unregistered generation source before organization lookup', async () => {
      mockDataAccess.Organization.findById.rejects(new Error('must not query organization'));

      const response = await brandsController.createPromptsByBrand({
        ...context,
        attributes: {
          authInfo: {
            getType: () => 'jwt',
            isS2SConsumer: () => true,
            isS2SAdmin: () => false,
            profile: { email: 'drs@service' },
          },
        },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'unregistered-source',
          reconcile: true,
        },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.include('Unregistered prompt source');
      expect(mockDataAccess.Organization.findById).to.not.have.been.called;
    });

    it('rejects lifecycle-only prompt statuses on create', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'Hidden prompt', regions: ['us'], status: 'expired' }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      expect((await response.json()).message)
        .to.equal('Prompt status must be active, pending, or deleted');
    });

    it('rejects generation writes without touching storage when the kill switch is disabled', async () => {
      const client = makeGenerationClient(generationOutcome());
      mockDataAccess.services.postgrestClient = client;

      const response = await brandsController.createPromptsByBrand({
        ...context,
        env: { ...mockEnv, PROMPT_GENERATION_RECONCILIATION_ENABLED: 'false' },
        attributes: {
          authInfo: serviceAuthInfo(true),
        },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'gsc',
          reconcile: true,
        },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(503);
      expect(client.from).to.not.have.been.called;
      expect(client.rpc).to.not.have.been.called;
    });

    [
      {
        capabilities: [],
        expectedStatus: 403,
        expectedRpcCalls: 0,
        expectedReason: 'missing-capability',
      },
      {
        capabilities: ['promptGeneration:write'],
        expectedStatus: 201,
        expectedRpcCalls: 1,
        expectedReason: 'granted',
      },
    ].forEach(({
      capabilities,
      expectedStatus,
      expectedRpcCalls,
      expectedReason,
    }) => {
      it(`${expectedStatus === 201 ? 'allows' : 'rejects'} an ordinary S2S consumer based on promptGeneration:write`, async () => {
        const client = makeGenerationClient(generationOutcome());
        const consumer = {
          getId: () => 'consumer-1',
          getCapabilities: () => capabilities,
          getStatus: () => 'ACTIVE',
          isRevoked: () => false,
        };
        const generationContext = {
          ...context,
          attributes: { authInfo: serviceAuthInfo(false) },
          s2sConsumer: {
            getClientId: () => 'drs-client',
            getImsOrgId: () => IMS_ORG_ID,
          },
          dataAccess: {
            ...mockDataAccess,
            Consumer: {
              findByClientIdAndImsOrgId: sandbox.stub().resolves(consumer),
            },
            services: { postgrestClient: client },
          },
        };
        const controller = BrandsController(generationContext, loggerStub, mockEnv);

        const response = await controller.createPromptsByBrand({
          ...generationContext,
          env: { ...mockEnv, PROMPT_GENERATION_RECONCILIATION_ENABLED: 'true' },
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            prompts: [{ prompt: 'P', regions: ['us'] }],
            generationId: GENERATION_ID,
            generationStartedAt: GENERATION_STARTED_AT,
            source: 'gsc',
            reconcile: true,
          },
        });

        expect(response.status).to.equal(expectedStatus);
        expect(client.rpc.callCount).to.equal(expectedRpcCalls);
        expect(loggerStub.info).to.have.been.calledWith(
          `[s2s] promptGeneration:write ${expectedStatus === 201 ? 'granted' : 'denied'}`,
          {
            clientId: 'drs-client',
            consumerId: 'consumer-1',
            reason: expectedReason,
          },
        );
      });
    });

    it('returns 409 with reconciliation counts when the atomic fraction guard refuses', async () => {
      const logSpy = sandbox.stub(console, 'log');
      const client = makeGenerationClient(generationOutcome({
        refused: true,
        candidate_count: 10,
        expired_count: 0,
        active_after: 10,
        expire_fraction: 1,
      }));
      mockDataAccess.services.postgrestClient = client;

      try {
        const response = await brandsController.createPromptsByBrand({
          ...context,
          env: { ...mockEnv, PROMPT_GENERATION_RECONCILIATION_ENABLED: 'true' },
          attributes: {
            authInfo: serviceAuthInfo(true),
          },
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            prompts: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
            generationId: GENERATION_ID,
            generationStartedAt: GENERATION_STARTED_AT,
            source: 'gsc',
            reconcile: true,
          },
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(409);
        expect((await response.json()).reconciliation).to.deep.equal({
          staleGeneration: false,
          refused: true,
          candidateCount: 10,
          expiredCount: 0,
          activeAfter: 10,
          expireFraction: 1,
          appliedGenerationId: GENERATION_ID,
          appliedGenerationStartedAt: GENERATION_STARTED_AT,
        });
        expect(loggerStub.warn).to.have.been.calledWith(
          'Prompt generation reconciliation refused by fraction guard',
          {
            org: ORGANIZATION_ID,
            brand: BRAND_UUID,
            source: 'gsc',
            run_id: GENERATION_ID,
            candidate_count: 10,
            active_after: 10,
            expire_fraction: 1,
          },
        );
        const emfLine = logSpy.getCalls()
          .map((call) => call.args[0])
          .find((line) => typeof line === 'string'
            && line.includes('PromptGenerationReconciliationRefused'));
        expect(emfLine, 'expected a reconciliation refusal EMF line').to.be.a('string');
        expect(JSON.parse(emfLine).PromptGenerationReconciliationRefused).to.equal(1);
      } finally {
        logSpy.restore();
      }
    });

    it('sanitizes prompt generation storage failures returned to clients', async () => {
      const client = makeGenerationClient(generationOutcome());
      client.rpc.resolves({
        data: null,
        error: {
          message: 'relation internal_prompt_generation_ledger does not exist',
          details: 'schema internals',
        },
      });
      mockDataAccess.services.postgrestClient = client;

      const response = await brandsController.createPromptsByBrand({
        ...context,
        env: { ...mockEnv, PROMPT_GENERATION_RECONCILIATION_ENABLED: 'true' },
        attributes: { authInfo: serviceAuthInfo(true) },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{ prompt: 'P', regions: ['us'] }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'gsc',
          reconcile: true,
        },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(500);
      expect(await response.json()).to.deep.equal({
        message: 'Prompt generation request failed',
      });
      expect(loggerStub.error).to.have.been.calledWith(
        'Prompt generation storage operation failed',
        sinon.match.instanceOf(Error).and(sinon.match.has(
          'message',
          'Failed to apply prompt generation: relation internal_prompt_generation_ledger does not exist',
        )),
      );
    });

    [
      {
        label: 'duplicate prompt IDs',
        prompts: [
          { id: 'dup-1', prompt: 'First', regions: ['us'] },
          { id: 'dup-1', prompt: 'Second', regions: ['de'] },
        ],
        message: 'Generation prompts must have unique prompt IDs',
      },
      {
        label: "lifecycle status 'expired'",
        prompts: [{ prompt: 'P', regions: ['us'], status: 'expired' }],
        message: 'Prompt status must be active or pending',
      },
    ].forEach(({ label, prompts, message }) => {
      it(`returns 400, not 500, for a generation envelope with ${label}`, async () => {
        const client = makeGenerationClient(generationOutcome());
        mockDataAccess.services.postgrestClient = client;
        const log = {
          info: sandbox.stub(),
          warn: sandbox.stub(),
          error: sandbox.stub(),
          debug: sandbox.stub(),
        };
        const controller = BrandsController(context, log, mockEnv);

        const response = await controller.createPromptsByBrand({
          ...context,
          env: { ...mockEnv, PROMPT_GENERATION_RECONCILIATION_ENABLED: 'true' },
          attributes: { authInfo: serviceAuthInfo(true) },
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            prompts,
            generationId: GENERATION_ID,
            generationStartedAt: GENERATION_STARTED_AT,
            source: 'gsc',
            reconcile: true,
          },
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(400);
        expect(await response.json()).to.deep.equal({ message });
        expect(client.rpc).to.not.have.been.called;
        expect(log.error).to.not.have.been.called;
        expect(log.warn).to.have.been.calledWith('Prompt generation request rejected', {
          org: ORGANIZATION_ID,
          brand: BRAND_UUID,
          source: 'gsc',
          run_id: GENERATION_ID,
          status: 400,
          reason: message,
        });
      });
    });

    it('returns 409 without prompt rows when an older generation is rejected', async () => {
      const logSpy = sandbox.stub(console, 'log');
      const appliedGenerationId = '33333333-3333-4333-b333-333333333333';
      const appliedGenerationStartedAt = '2026-09-18T09:30:00Z';
      const client = makeGenerationClient(generationOutcome({
        stale_generation: true,
        created_count: 0,
        candidate_count: 0,
        active_after: 5,
        applied_generation_id: appliedGenerationId,
        applied_generation_started_at: appliedGenerationStartedAt,
      }));
      mockDataAccess.services.postgrestClient = client;

      const response = await brandsController.createPromptsByBrand({
        ...context,
        env: { ...mockEnv, PROMPT_GENERATION_RECONCILIATION_ENABLED: 'true' },
        attributes: { authInfo: serviceAuthInfo(true) },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{ prompt: 'P', regions: ['us'], origin: 'human' }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'citation_attempt',
          reconcile: true,
        },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(409);
      const body = await response.json();
      expect(body.prompts).to.deep.equal([]);
      expect(body.reconciliation).to.include({
        staleGeneration: true,
        refused: false,
        appliedGenerationId,
        appliedGenerationStartedAt,
      });
      expect(loggerStub.warn).to.have.been.calledWith(
        'Stale prompt generation rejected',
        sinon.match({ source: 'citation-attempt' }),
      );
      const staleMetric = logSpy.getCalls()
        .map((call) => call.args[0])
        .find((line) => typeof line === 'string' && line.includes('StalePromptGenerationRejected'));
      expect(staleMetric, 'expected a stale-generation EMF line').to.be.a('string');
      expect(JSON.parse(staleMetric).Source).to.equal('citation-attempt');
    });

    it('reports successful enabled reconciliation and warns on an invalid fraction override', async () => {
      const logSpy = sandbox.stub(console, 'log');
      const client = makeGenerationClient(generationOutcome({
        created_count: 0,
        updated_count: 1,
        refused: false,
        candidate_count: 1,
        expired_count: 1,
        active_after: 4,
        expire_fraction: 0.2,
      }));
      mockDataAccess.services.postgrestClient = client;

      const response = await brandsController.createPromptsByBrand({
        ...context,
        env: {
          ...mockEnv,
          PROMPT_GENERATION_RECONCILIATION_ENABLED: 'true',
          PROMPT_GENERATION_MAX_EXPIRE_FRACTION: 'invalid',
        },
        attributes: {
          authInfo: serviceAuthInfo(true),
        },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          prompts: [{
            id: 'existing-1',
            prompt: 'Existing prompt',
            regions: ['us'],
            origin: 'ai',
          }],
          generationId: GENERATION_ID,
          generationStartedAt: GENERATION_STARTED_AT,
          source: 'gsc',
          reconcile: true,
        },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      const successBody = await response.json();
      expect(successBody).to.include({ created: 0, updated: 1, skipped: 0 });
      expect(successBody.prompts).to.deep.equal([]);
      expect(successBody.reconciliation).to.deep.equal({
        staleGeneration: false,
        refused: false,
        candidateCount: 1,
        expiredCount: 1,
        activeAfter: 4,
        expireFraction: 0.2,
        appliedGenerationId: GENERATION_ID,
        appliedGenerationStartedAt: GENERATION_STARTED_AT,
      });
      expect(client.rpc.firstCall.args[1]).to.include({
        p_generation_id: GENERATION_ID,
        p_generation_started_at: GENERATION_STARTED_AT,
        p_max_expire_fraction: 0.9,
      });
      expect(client.rpc.firstCall.args[1].p_prompts[0]).to.include({
        origin: 'ai',
        source: 'gsc',
        generation_id: GENERATION_ID,
      });
      expect(loggerStub.warn).to.have.been.calledWith(
        'Invalid prompt generation max expire fraction; using default',
      );
      expect(loggerStub.info).to.have.been.calledWith(
        'Prompt generation reconciliation completed',
      );
      const emfLine = logSpy.getCalls()
        .map((call) => call.args[0])
        .find((line) => typeof line === 'string' && line.includes('ExpiredPromptCount'));
      expect(emfLine, 'expected a successful reconciliation EMF line').to.be.a('string');
      const envelope = JSON.parse(emfLine);
      expect(envelope.ExpiredPromptCount).to.equal(1);
      expect(envelope.Outcome).to.equal('completed');
    });

    it('createPromptsByBrand honours an S2S consumer\'s origin: ai (DRS contract, origin-dimension.md §3)', async () => {
      // An S2S consumer (e.g. DRS) authenticates with a JWT — authType is `jwt`,
      // identical to an end-user session — but is a SERVICE principal, identified
      // by the token's `is_s2s_consumer` claim (authInfo.isS2SConsumer()). Its
      // asserted `origin` rides through to the store; classifying it as a user by
      // auth type alone would relabel every DRS-written prompt `human` on write.
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const insertStub = sandbox.stub()
        .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
            insert: insertStub,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const response = await brandsController.createPromptsByBrand({
        ...context,
        attributes: {
          authInfo: {
            getType: () => 'jwt',
            isS2SConsumer: () => true,
            isS2SAdmin: () => false,
            profile: { email: 'drs@service' },
          },
        },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      const inserted = insertStub.firstCall.args[0];
      expect(inserted[0].origin).to.equal('ai');
    });

    it('createPromptsByBrand honours an S2S admin\'s origin: ai (is_s2s_admin claim over a JWT)', async () => {
      // An S2S admin also authenticates with a JWT (authType `jwt`) and is a
      // SERVICE principal, identified by the `is_s2s_admin` claim
      // (authInfo.isS2SAdmin()). Its asserted `origin` rides through to the store.
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const insertStub = sandbox.stub()
        .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
            insert: insertStub,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const response = await brandsController.createPromptsByBrand({
        ...context,
        attributes: {
          authInfo: {
            getType: () => 'jwt',
            isS2SConsumer: () => false,
            isS2SAdmin: () => true,
            profile: { email: 'svc-admin@service' },
          },
        },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      const inserted = insertStub.firstCall.args[0];
      expect(inserted[0].origin).to.equal('ai');
    });

    it('createPromptsByBrand coerces a plain end-user JWT\'s origin: ai to human (no S2S claim)', async () => {
      // Regression for the S2S-vs-user fix: a real end-user session JWT also has
      // authType `jwt`, but WITHOUT an `is_s2s_consumer`/`is_s2s_admin` claim it is
      // a user principal and its body `origin` is ignored — proving the fix keys
      // off the S2S claim, not merely off the auth type.
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const insertStub = sandbox.stub()
        .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
            insert: insertStub,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const response = await brandsController.createPromptsByBrand({
        ...context,
        attributes: {
          authInfo: {
            getType: () => 'jwt',
            isS2SConsumer: () => false,
            isS2SAdmin: () => false,
            profile: { email: 'user@test.com' },
          },
        },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      const inserted = insertStub.firstCall.args[0];
      expect(inserted[0].origin).to.equal('human');
    });

    it('createPromptsByBrand coerces a USER principal\'s origin: ai to human (body ignored, never rejected)', async () => {
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const insertStub = sandbox.stub()
        .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
            insert: insertStub,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const response = await brandsController.createPromptsByBrand({
        ...context,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      const inserted = insertStub.firstCall.args[0];
      expect(inserted[0].origin).to.equal('human');
    });

    it('createPromptsByBrand persists normalized intent from the request body', async () => {
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const insertStub = sandbox.stub()
        .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
            insert: insertStub,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        // legacy 'commercial' -> 'transactional'; uppercase lowercased; bogus -> null
        data: [{ prompt: 'P', regions: ['us'], intent: 'COMMERCIAL' }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      const inserted = insertStub.firstCall.args[0];
      expect(inserted[0].intent).to.equal('transactional');
    });

    // origin-dimension.md §3 gate 5 (v2 API arm): a USER principal may not assert
    // `origin` — the body value is ignored and `human` is derived and stored.
    it('createPromptsByBrand ignores a user-supplied origin and stores human (gate 5)', async () => {
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const insertStub = sandbox.stub()
        .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
            insert: insertStub,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const userContext = {
        ...context,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      };
      const response = await brandsController.createPromptsByBrand({
        ...userContext,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        // The user tries to assert `ai`; the server ignores it and derives `human`.
        data: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      expect(insertStub.firstCall.args[0][0].origin).to.equal('human');
    });

    // origin-dimension.md §3 gate 6: a SERVICE principal (auth type neither `ims`
    // nor `jwt`, e.g. DRS via admin x-api-key) IS believed — its `origin: 'ai'` is
    // honoured and stored. A regression here silently relabels every generated
    // prompt `human` on its next upsert (DRS contract).
    it('createPromptsByBrand honours a service principal origin=ai (gate 6)', async () => {
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const insertStub = sandbox.stub()
        .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
            insert: insertStub,
            update: () => ({ eq: () => thenable({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const serviceContext = {
        ...context,
        attributes: { authInfo: { getType: () => 'legacyApiKey', profile: {} } },
      };
      const response = await brandsController.createPromptsByBrand({
        ...serviceContext,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{
          prompt: 'P', regions: ['us'], origin: 'ai', source: 'gsc',
        }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(201);
      expect(insertStub.firstCall.args[0][0]).to.include({
        origin: 'ai',
        source: 'config',
      });
    });

    // FIX (MysticatBot nit): direct controller coverage of the fail-safe branch
    // (`!authType → user`, brands.js:584). An ABSENT or indeterminate auth type
    // must NEVER reach the privileged service path — a body-asserted `origin: 'ai'`
    // is coerced to `human`. Previously this branch was only exercised indirectly
    // via the `deriveV2PromptOrigin` unit tests, not through the controller wiring.
    [
      { label: 'authInfo entirely absent (attributes: {})', attributes: {} },
      { label: 'authInfo present but getType is not a function', attributes: { authInfo: { profile: {} } } },
    ].forEach(({ label, attributes }) => {
      it(`createPromptsByBrand fails safe to human when ${label} (gate 5 fail-safe)`, async () => {
        const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
        const insertStub = sandbox.stub()
          .returns({ select: () => thenable({ data: [{ prompt_id: 'new-1' }], error: null }) });
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
          if (table === 'prompts') {
            return {
              select: () => ({ eq: () => ({ eq: () => thenable({ data: [], error: null }) }) }),
              insert: insertStub,
              update: () => ({ eq: () => thenable({ error: null }) }),
            };
          }
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
          };
          if (table === 'llmo_customer_config') {
            chain.maybeSingle = sandbox.stub()
              .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
          }
          return chain;
        });

        const response = await brandsController.createPromptsByBrand({
          ...context,
          attributes,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          // A body-asserted `ai` must NOT be honoured for an unattributable caller.
          data: [{ prompt: 'P', regions: ['us'], origin: 'ai' }],
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(201);
        expect(insertStub.firstCall.args[0][0].origin).to.equal('human');
      });
    });

    it('createPromptsByBrand returns 400 when prompts not an array', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {},
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
    });

    it('createPromptsByBrand returns 400 when prompts is empty array', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
    });

    it('createPromptsByBrand returns 400 when prompts exceed 3000', async () => {
      const manyPrompts = Array.from({ length: 3001 }, (_, i) => ({ prompt: `Prompt ${i}`, regions: [] }));
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: manyPrompts,
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
    });

    it('createPromptsByBrand returns 500 when storage throws', async () => {
      const rejectingThenable = { then: (resolve, reject) => reject(new Error('Insert failed')) };
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({ eq: () => ({ eq: () => rejectingThenable }) }),
            insert: () => ({ select: () => rejectingThenable }),
            update: () => ({ eq: () => rejectingThenable }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });

      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(500);
    });

    it('createPromptsByBrand returns 409 and logs at warn (not error) when INSERT fails with 23505', async () => {
      const th = (v) => ({ then: (resolve) => resolve(v), catch: () => th(v) });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  ...th({ data: [], error: null }),
                  in: () => th({ data: [], error: null }),
                }),
              }),
            }),
            insert: () => ({
              select: () => th({
                data: null,
                error: {
                  code: '23505',
                  message: 'duplicate key value violates unique constraint "uq_prompt_text_region_per_brand"',
                },
              }),
            }),
            update: () => ({ eq: () => th({ error: null }) }),
          };
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        };
        if (table === 'llmo_customer_config') {
          chain.maybeSingle = sandbox.stub()
            .resolves({ data: { config: { customer: { brands: [] } } }, error: null });
        }
        return chain;
      });
      loggerStub.warn.resetHistory();
      loggerStub.error.resetHistory();

      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ id: 'p-1', prompt: 'Synthetic test prompt', regions: ['us'] }],
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(409);
      expect(loggerStub.warn).to.have.been.called;
      expect(loggerStub.error).to.not.have.been.called;
    });

    it('updatePromptByBrandAndId returns 200 when prompt updated', async () => {
      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated text' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.id).to.equal(PROMPT_ID);
    });

    it('updatePromptByBrandAndId persists normalized intent from the request body', async () => {
      const thenable = (v) => ({ then: (resolve) => resolve(v), catch: () => thenable(v) });
      const updatedRow = {
        prompt_id: PROMPT_ID,
        name: 'Test',
        text: 'Prompt text',
        regions: [],
        status: 'active',
        origin: 'human',
        intent: 'informational',
        updated_at: '2026-01-01T00:00:00Z',
        updated_by: 'system',
        brands: { id: BRAND_UUID, name: 'Test Brand' },
        categories: null,
        topics: null,
      };
      const single = (data) => ({ maybeSingle: () => thenable({ data, error: null }) });
      const updateStub = sandbox.stub().returns({
        eq: () => ({ eq: () => ({ eq: () => ({ select: () => single(updatedRow) }) }) }),
      });
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        if (table === 'brands') {
          return { select: () => ({ eq: () => ({ eq: () => single({ id: BRAND_UUID }) }) }) };
        }
        // prompts: update path + the getPromptById re-read
        return {
          update: updateStub,
          select: () => ({ eq: () => ({ eq: () => ({ eq: () => single(updatedRow) }) }) }),
        };
      });

      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        // legacy 'statistical' -> 'informational'
        data: { intent: 'Statistical' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect(updateStub.firstCall.args[0].intent).to.equal('informational');
      const body = await response.json();
      expect(body.intent).to.equal('informational');
    });

    it('updatePromptByBrandAndId uses empty object when data is undefined', async () => {
      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('updatePromptByBrandAndId uses system when no auth email', async () => {
      const contextNoEmail = { ...context, attributes: undefined };
      const response = await brandsController.updatePromptByBrandAndId({
        ...contextNoEmail,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('updatePromptByBrandAndId returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.updatePromptByBrandAndId({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(403);
    });

    it('updatePromptByBrandAndId returns 404 when prompt not found', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        neq: sandbox.stub().returnsThis(),
        order: sandbox.stub().returnsThis(),
        update: sandbox.stub().returnsThis(),
        range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
        maybeSingle: sandbox.stub().callsFake(() => {
          if (table === 'brands') {
            return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
          }
          if (table === 'llmo_customer_config') {
            return Promise.resolve({
              data: { config: { customer: { brands: [] } } }, error: null,
            });
          }
          if (table === 'prompts') {
            return Promise.resolve({ data: null, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        }),
      }));

      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: 'nonexistent' },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(404);
    });

    it('deletePromptByBrandAndId returns 204 when prompt deleted', async () => {
      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(204);
    });

    it('deletePromptByBrandAndId returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.deletePromptByBrandAndId({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(403);
    });

    it('deletePromptByBrandAndId returns 404 when prompt not found', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        neq: sandbox.stub().returnsThis(),
        order: sandbox.stub().returnsThis(),
        update: sandbox.stub().returnsThis(),
        range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
        maybeSingle: sandbox.stub().callsFake(() => {
          if (table === 'brands') {
            return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
          }
          if (table === 'llmo_customer_config') {
            return Promise.resolve({
              data: { config: { customer: { brands: [] } } }, error: null,
            });
          }
          if (table === 'prompts') {
            return Promise.resolve({ data: null, error: null });
          }
          return Promise.resolve({ data: null, error: null });
        }),
      }));

      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: 'nonexistent' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(404);
    });

    it('updatePromptByBrandAndId returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
            }
            if (table === 'llmo_customer_config') {
              return Promise.resolve({
                data: { config: { customer: { brands: [] } } }, error: null,
              });
            }
            if (table === 'prompts') {
              return Promise.reject(new Error('DB connection lost'));
            }
            return Promise.resolve({ data: null, error: null });
          }),
        };
        return chain;
      });

      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(500);
    });

    it('deletePromptByBrandAndId returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
            }
            if (table === 'llmo_customer_config') {
              return Promise.resolve({
                data: { config: { customer: { brands: [] } } }, error: null,
              });
            }
            if (table === 'prompts') {
              return Promise.reject(new Error('DB connection lost'));
            }
            return Promise.resolve({ data: null, error: null });
          }),
        };
        return chain;
      });

      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(500);
    });

    // --- listPromptsByBrand: params undefined & org not found ---

    it('listPromptsByBrand returns 400 when params is undefined', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('listPromptsByBrand returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('listPromptsByBrand returns 404 when brand not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: 'nonexistent' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    // --- getPromptByBrandAndId: validation, org not found, postgrest ---

    it('getPromptByBrandAndId returns 400 when params is undefined', async () => {
      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('getPromptByBrandAndId returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('getPromptByBrandAndId returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('getPromptByBrandAndId returns 400 when brandId is missing', async () => {
      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('getPromptByBrandAndId returns 400 when promptId is missing', async () => {
      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('getPromptByBrandAndId returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('getPromptByBrandAndId returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('getPromptByBrandAndId returns 404 when brand not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getPromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: 'nonexistent', promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    // --- createPromptsByBrand: validation, org not found, postgrest ---

    it('createPromptsByBrand returns 400 when params is undefined', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: undefined,
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('createPromptsByBrand returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { brandId: BRAND_UUID },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('createPromptsByBrand returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('createPromptsByBrand returns 400 when brandId is missing', async () => {
      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('createPromptsByBrand returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('createPromptsByBrand returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('createPromptsByBrand returns 404 when brand not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: 'nonexistent' },
        data: [{ prompt: 'New', regions: [] }],
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    // --- updatePromptByBrandAndId: validation, org not found, postgrest ---

    it('updatePromptByBrandAndId returns 400 when params is undefined', async () => {
      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: undefined,
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('updatePromptByBrandAndId returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('updatePromptByBrandAndId returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('updatePromptByBrandAndId returns 400 when brandId is missing', async () => {
      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('updatePromptByBrandAndId returns 400 when promptId is missing', async () => {
      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('updatePromptByBrandAndId returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('updatePromptByBrandAndId returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('updatePromptByBrandAndId returns 404 when brand not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updatePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: 'nonexistent', promptId: PROMPT_ID },
        data: { prompt: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    // --- deletePromptByBrandAndId: validation, org not found, postgrest ---

    it('deletePromptByBrandAndId returns 400 when params is undefined', async () => {
      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('deletePromptByBrandAndId returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('deletePromptByBrandAndId returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('deletePromptByBrandAndId returns 400 when brandId is missing', async () => {
      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('deletePromptByBrandAndId returns 400 when promptId is missing', async () => {
      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('deletePromptByBrandAndId returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('deletePromptByBrandAndId returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('deletePromptByBrandAndId returns 404 when brand not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deletePromptByBrandAndId({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: 'nonexistent', promptId: PROMPT_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });
  });

  describe('bulkDeletePromptsByBrand', () => {
    const BRAND_UUID = 'd1111111-1111-4111-b111-111111111111';

    // The removal-feedback branch calls the S3 recorder (prompt-removal-feedback).
    // We esmock the controller ONCE (esmock re-imports a heavy module tree; doing
    // it per test times out) with the recorder delegated to a swappable stub.
    let MockedBrandsController;
    let recordFeedbackImpl = () => Promise.resolve(false);
    before(async function esmockBrandsController() {
      this.timeout(30000);
      ({ default: MockedBrandsController } = await esmock('../../src/controllers/brands.js', {
        '../../src/support/prompt-removal-feedback.js': {
          ...promptRemovalFeedback,
          recordPromptRemovalFeedback: (...args) => recordFeedbackImpl(...args),
        },
      }));
    });

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => {
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            update: sandbox.stub().returnsThis(),
            range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
            maybeSingle: sandbox.stub().callsFake(() => {
              if (table === 'brands') {
                return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
              }
              if (table === 'llmo_customer_config') {
                return Promise.resolve({
                  data: { config: { customer: { brands: [] } } },
                  error: null,
                });
              }
              if (table === 'prompts') {
                return Promise.resolve({ data: { id: 'row-id' }, error: null });
              }
              return Promise.resolve({ data: null, error: null });
            }),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 400 when promptIds is missing', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.include('promptIds');
    });

    it('returns 400 when promptIds is empty', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: [] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when promptIds exceeds 100', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: Array.from({ length: 101 }, (_, i) => `p${i}`) },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: undefined,
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { brandId: BRAND_UUID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 200 with bulk delete result', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1', 'p2'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.have.property('metadata');
      expect(body.metadata).to.have.property('total', 2);
      expect(body.metadata).to.have.property('success');
      expect(body).to.have.property('failures').that.is.an('array');
    });

    // The removal reason is recorded as a product-feedback record in S3 (see
    // prompt-removal-feedback.js), NOT Postgres. Builds a
    // postgrestClient whose batch `prompts` soft-delete
    // (`.in('prompt_id', chunk).select('prompt_id')`) returns only
    // successPromptIds as deleted.
    // `liveIds` (default: every requested id) answers the pre-delete live-prompt
    // lookup; `liveError` makes that lookup fail.
    const buildFeedbackClient = ({ successPromptIds, liveIds = null, liveError = null }) => ({
      from: sandbox.stub().callsFake((table) => {
        if (table === 'prompts') {
          let chunk = [];
          let isUpdate = false;
          const rows = (ids) => ids.map((id) => ({ prompt_id: id }));
          const chain = {
            update: sandbox.stub().callsFake(() => {
              isUpdate = true;
              return chain;
            }),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            in: sandbox.stub().callsFake((col, vals) => {
              chunk = vals;
              return chain;
            }),
            select: sandbox.stub().returnsThis(),
            // Awaiting the chain resolves the batch UPDATE (only the ids that
            // matched == succeeded) or the live-prompt SELECT.
            then: (resolve, reject) => {
              let result;
              if (isUpdate) {
                const updated = chunk.filter((id) => successPromptIds.includes(id));
                result = { data: rows(updated), error: null };
              } else if (liveError) {
                result = { data: null, error: { message: liveError } };
              } else {
                const live = chunk.filter((id) => !liveIds || liveIds.includes(id));
                result = { data: rows(live), error: null };
              }
              return Promise.resolve(result).then(resolve, reject);
            },
          };
          return chain;
        }
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              // `id` for resolveBrandUuid.
              return Promise.resolve({ data: { id: BRAND_UUID, site_id: SITE_ID }, error: null });
            }
            if (table === 'llmo_customer_config') {
              return Promise.resolve({
                data: { config: { customer: { brands: [] } } },
                error: null,
              });
            }
            return Promise.resolve({ data: null, error: null });
          }),
        };
        return chain;
      }),
    });

    // Controller with the S3 recorder stubbed, so we can assert what it is given.
    const makeControllerWithRecorder = (recordStub) => {
      recordFeedbackImpl = recordStub;
      return MockedBrandsController(context, loggerStub, mockEnv);
    };
    const recordedIds = (recordStub) => recordStub.firstCall.args[1].prompts.map((p) => p.promptId);

    it('records removal feedback only for successfully deleted prompts (mixed batch)', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({ successPromptIds: ['p1'] });
      const recordStub = sandbox.stub().resolves(true);
      const controller = await makeControllerWithRecorder(recordStub);

      const response = await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1', 'p2'], reason: 'off_focus', note: 'not our focus' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect(recordStub.calledOnce).to.equal(true);
      // p2 failed the soft-delete, so only p1 is recorded.
      expect(recordStub.firstCall.args[1]).to.deep.equal({
        organizationId: ORGANIZATION_ID,
        brandId: BRAND_UUID,
        store: 'postgres',
        prompts: [{ promptId: 'p1' }],
        reason: 'OFF_FOCUS',
        note: 'not our focus',
      });
    });

    it('does not record feedback for ids that were already deleted (repeat delete)', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({
        successPromptIds: ['p1', 'p2'], liveIds: ['p1'],
      });
      const recordStub = sandbox.stub().resolves(true);
      const controller = await makeControllerWithRecorder(recordStub);

      const response = await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1', 'p2'], reason: 'redundant' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect(recordedIds(recordStub)).to.deep.equal(['p1']);
    });

    it('records a duplicated id once', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({ successPromptIds: ['p1'] });
      const recordStub = sandbox.stub().resolves(true);
      const controller = await makeControllerWithRecorder(recordStub);

      await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1', 'p1', 'p1'], reason: 'expired' },
        dataAccess: mockDataAccess,
      });

      expect(recordedIds(recordStub)).to.deep.equal(['p1']);
    });

    it('skips feedback but still deletes when the live-prompt lookup fails', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({
        successPromptIds: ['p1'], liveError: 'lookup down',
      });
      const recordStub = sandbox.stub().resolves(false);
      const controller = await makeControllerWithRecorder(recordStub);

      const response = await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'], reason: 'inaccurate' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect((await response.json()).metadata).to.have.property('success', 1);
      expect(recordStub.called).to.equal(false);
      expect(loggerStub.warn).to.have.been.calledWithMatch(/live-prompt lookup failed: .*lookup down/);
    });

    it('passes no prompts to the recorder when no prompt was deleted', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({ successPromptIds: [] });
      const recordStub = sandbox.stub().resolves(false);
      const controller = await makeControllerWithRecorder(recordStub);

      const response = await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'], reason: 'other' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect(recordedIds(recordStub)).to.deep.equal([]);
    });

    it('still returns the delete result when the feedback is not stored', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({ successPromptIds: ['p1'] });
      const recordStub = sandbox.stub().resolves(false);
      const controller = await makeControllerWithRecorder(recordStub);

      const response = await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'], reason: 'inaccurate' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.metadata).to.have.property('success', 1);
      expect(recordStub.calledOnce).to.equal(true);
    });

    it('records a note-only removal (no reason)', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({ successPromptIds: ['p1'] });
      const recordStub = sandbox.stub().resolves(true);
      const controller = await makeControllerWithRecorder(recordStub);

      const response = await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'], note: '  outdated wording  ' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect(recordStub.firstCall.args[1]).to.include({ reason: null, note: 'outdated wording' });
      expect(recordedIds(recordStub)).to.deep.equal(['p1']);
    });

    it('does not record feedback when neither reason nor note is provided', async () => {
      mockDataAccess.services.postgrestClient = buildFeedbackClient({ successPromptIds: ['p1'] });
      const recordStub = sandbox.stub().resolves(false);
      const controller = await makeControllerWithRecorder(recordStub);

      const response = await controller.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect(recordStub.called).to.equal(false);
    });

    it('returns 404 when brand not found', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              return Promise.resolve({ data: null, error: null });
            }
            if (table === 'llmo_customer_config') {
              return Promise.resolve({
                data: { config: { customer: { brands: [] } } },
                error: null,
              });
            }
            return Promise.resolve({ data: null, error: null });
          }),
        };
        return chain;
      });

      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: 'nonexistent' },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.bulkDeletePromptsByBrand({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { promptIds: ['p1'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });

    it('returns 400 when both params and data are undefined', async () => {
      const response = await brandsController.bulkDeletePromptsByBrand({
        ...context,
        params: undefined,
        data: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });
  });

  describe('checkPromptsByBrand', () => {
    const BRAND_UUID = 'd1111111-1111-4111-b111-111111111111';
    const VALID_PROMPTS = [
      { text: 'What are generative credits?', region: 'gb' },
      { text: 'How do I cancel?', region: 'us' },
    ];

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => {
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
            maybeSingle: sandbox.stub().callsFake(() => {
              if (table === 'brands') {
                return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
              }
              if (table === 'llmo_customer_config') {
                return Promise.resolve({
                  data: { config: { customer: { brands: [] } } },
                  error: null,
                });
              }
              return Promise.resolve({ data: null, error: null });
            }),
          };
          return chain;
        }),
        rpc: sandbox.stub().resolves({ data: [VALID_PROMPTS[0]], error: null }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: undefined,
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { brandId: BRAND_UUID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when prompts is missing', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.include('prompts');
    });

    it('returns 400 when prompts is empty', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when prompts exceeds 500', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: Array.from({ length: 501 }, (_, i) => ({ text: `p${i}`, region: 'us' })) },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when a prompt is missing region', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [{ text: 'some prompt' }] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when a prompt is missing text', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [{ region: 'us' }] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when a prompt item is null', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [null] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when prompt text is whitespace only', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [{ text: '   ', region: 'us' }] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when prompt region is whitespace only', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [{ text: 'some prompt', region: '   ' }] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when prompt text exceeds 2000 chars', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [{ text: 'x'.repeat(2001), region: 'us' }] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('accepts exactly 500 prompts', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: Array.from({ length: 500 }, (_, i) => ({ text: `p${i}`, region: 'us' })) },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('accepts prompt text of exactly 2000 chars', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: [{ text: 'x'.repeat(2000), region: 'us' }] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when brand is not found', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
        const chain = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              return Promise.resolve({ data: null, error: null });
            }
            if (table === 'llmo_customer_config') {
              return Promise.resolve({
                data: { config: { customer: { brands: [] } } },
                error: null,
              });
            }
            return Promise.resolve({ data: null, error: null });
          }),
        };
        return chain;
      });

      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: 'nonexistent' },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.checkPromptsByBrand({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 200 with matching results on happy path', async () => {
      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.have.property('results').that.is.an('array');
      expect(body.results).to.deep.equal([VALID_PROMPTS[0]]);
    });

    it('returns 500 when storage throws and logs structured error', async () => {
      const dbError = new Error('DB error');
      mockDataAccess.services.postgrestClient.rpc = sandbox.stub().rejects(dbError);

      const response = await brandsController.checkPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { prompts: VALID_PROMPTS },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
      expect(loggerStub.error).to.have.been.calledWith('Error checking prompts existence', {
        brandId: BRAND_UUID,
        error: dbError,
      });
    });
  });

  describe('getPromptStatsByBrand', () => {
    const BRAND_UUID = 'd1111111-1111-4111-b111-111111111111';
    // RPC returns flat intent_* fields; the storage layer transforms them to nested intents
    const STATS_RPC_ROW = {
      branded: 42,
      unbranded: 1208,
      intent_informational: 410,
      intent_instructional: 180,
      intent_comparative: 95,
      intent_transactional: 250,
      intent_planning: 60,
      intent_delegation: 15,
    };

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().callsFake(() => {
            if (table === 'brands') {
              return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
            }
            return Promise.resolve({ data: null, error: null });
          }),
        })),
        rpc: sandbox.stub().resolves({ data: STATS_RPC_ROW, error: null }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById = sinon.stub().resolves(null);
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access to the organization', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);
      const response = await unauthorizedController.getPromptStatsByBrand({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when brand is not found', async () => {
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake(() => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
      }));
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 200 with the flat stats shape on success', async () => {
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.have.property('branded', 42);
      expect(body).to.have.property('unbranded', 1208);
      expect(body.intents).to.deep.include({ informational: 410, delegation: 15 });
    });

    it('returns 500 when storage throws and logs the error', async () => {
      const dbError = new Error('RPC failure');
      mockDataAccess.services.postgrestClient.rpc = sandbox.stub().rejects(dbError);
      const response = await brandsController.getPromptStatsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
      expect(loggerStub.error).to.have.been.calledWith('Error fetching prompt stats', {
        brandId: BRAND_UUID,
        error: dbError,
      });
    });
  });

  describe('getPromptDeletionSummaryByBrand', () => {
    const BRAND_UUID = 'd1111111-1111-4111-b111-111111111111';
    // The org the brand belonged to when its earlier deletions were recorded.
    const EVENT_ORG_ID = 'e2222222-2222-4222-a222-222222222222';
    const SUMMARY_RPC = 'rpc_serenity_prompt_deletion_summary';
    let brandRows;
    let deletionRows;
    let brandLookups;
    let brandLookupError;

    // Brands resolve only inside the filtered org; deletion rows are summed by brand alone,
    // the same way the data-service summary function reads them.
    const sumFor = (brandId, reason) => deletionRows
      .filter((row) => row.brand_id === brandId && (!reason || row.reason === reason))
      .reduce((sum, row) => sum + row.prompt_count, 0);

    beforeEach(() => {
      brandRows = [{
        id: BRAND_UUID, organization_id: ORGANIZATION_ID, status: 'active', semrush_sub_workspace_id: 'ws-sub',
      }];
      deletionRows = [];
      brandLookups = [];
      brandLookupError = null;
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => {
          const filters = {};
          const query = {
            select: sandbox.stub().callsFake(() => query),
            eq: sandbox.stub().callsFake((column, value) => {
              filters[column] = value;
              return query;
            }),
            maybeSingle: sandbox.stub().callsFake(async () => {
              brandLookups.push({ table, ...filters });
              const row = table === 'brands'
                ? brandRows.find((b) => Object.entries(filters).every(([k, v]) => b[k] === v))
                : undefined;
              return { data: row ? { id: row.id } : null, error: brandLookupError };
            }),
          };
          return query;
        }),
        rpc: sandbox.stub().callsFake(async (fn, args) => ({
          data: {
            total: sumFor(args.p_brand_id),
            prompt: sumFor(args.p_brand_id, 'prompt'),
            market: sumFor(args.p_brand_id, 'market'),
            deactivate: sumFor(args.p_brand_id, 'deactivate'),
          },
          error: null,
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    const request = (params) => brandsController.getPromptDeletionSummaryByBrand({
      ...context,
      params,
      dataAccess: mockDataAccess,
    });

    const expectNoSummaryRead = () => {
      expect(mockDataAccess.services.postgrestClient.rpc).to.not.have.been.called;
    };

    it('returns 400 when params are absent', async () => {
      const response = await brandsController.getPromptDeletionSummaryByBrand({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
      expectNoSummaryRead();
    });

    it('returns 400 when spaceCatId is missing', async () => {
      const response = await request({ brandId: BRAND_UUID });
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('Organization ID required');
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await request({ spaceCatId: 'not-a-uuid', brandId: BRAND_UUID });
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('Organization ID must be a valid UUID');
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await request({ spaceCatId: ORGANIZATION_ID });
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('Brand ID required');
    });

    ['all', 'Lexus'].forEach((brandId) => {
      it(`returns 400 for the non-UUID brandId "${brandId}" without resolving a brand`, async () => {
        const response = await request({ spaceCatId: ORGANIZATION_ID, brandId });
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal('Brand ID must be a valid UUID');
        expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
        expectNoSummaryRead();
      });
    });

    it('returns 404 when the organization is not found', async () => {
      mockDataAccess.Organization.findById = sinon.stub().resolves(null);
      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });
      expect(response.status).to.equal(404);
      expectNoSummaryRead();
    });

    it('returns 403 when the caller lacks access to the organization', async () => {
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      }, loggerStub, mockEnv);
      const response = await unauthorizedController.getPromptDeletionSummaryByBrand({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
      expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
      expectNoSummaryRead();
    });

    it('returns 503 when PostgREST is not available', async () => {
      mockDataAccess.services.postgrestClient = null;
      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });
      expect(response.status).to.equal(503);
    });

    it('returns 404 for a brand that belongs to another organization', async () => {
      brandRows = [{ id: BRAND_UUID, organization_id: EVENT_ORG_ID, status: 'active' }];
      deletionRows = [{ brand_id: BRAND_UUID, reason: 'prompt', prompt_count: 1 }];

      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });

      expect(response.status).to.equal(404);
      expect(brandLookups).to.deep.equal([
        { table: 'brands', organization_id: ORGANIZATION_ID, id: BRAND_UUID },
      ]);
      expectNoSummaryRead();
    });

    it('returns 404 and skips the summary RPC when the brand lookup returns a database error', async () => {
      brandLookupError = { message: 'private database diagnostic' };

      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });

      expect(response.status).to.equal(404);
      expect(await response.json()).to.deep.equal({ message: `Brand not found: ${BRAND_UUID}` });
      expect(brandLookups).to.deep.equal([
        { table: 'brands', organization_id: ORGANIZATION_ID, id: BRAND_UUID },
      ]);
      expectNoSummaryRead();
    });

    it('returns 500 without echoing the database error when the summary RPC fails', async () => {
      mockDataAccess.services.postgrestClient.rpc = sandbox.stub().resolves({
        data: null, error: { message: 'permission denied for function' },
      });

      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });

      expect(response.status).to.equal(500);
      expect(await response.json()).to.deep.equal({ message: 'Internal server error' });
      expect(loggerStub.error).to.have.been.calledWith(
        'Error reading prompt deletion summary',
        sinon.match({ brandId: BRAND_UUID, error: sinon.match.instanceOf(Error) }),
      );
    });

    it('returns 500 when the RPC call throws', async () => {
      mockDataAccess.services.postgrestClient.rpc = sandbox.stub().rejects(new Error('socket hang up'));
      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });
      expect(response.status).to.equal(500);
    });

    it('returns 500 rather than a coerced count when a summary field is malformed', async () => {
      mockDataAccess.services.postgrestClient.rpc = sandbox.stub().resolves({
        data: {
          total: '3500', prompt: 3400, market: 50, deactivate: 50,
        },
        error: null,
      });

      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });

      expect(response.status).to.equal(500);
      expect(await response.json()).to.deep.equal({ message: 'Internal server error' });
    });

    it('returns the four counts for an active brand from a brand-only RPC call', async () => {
      deletionRows = [
        { brand_id: BRAND_UUID, reason: 'prompt', prompt_count: 1 },
        { brand_id: BRAND_UUID, reason: 'prompt', prompt_count: 1 },
        { brand_id: BRAND_UUID, reason: 'market', prompt_count: 7 },
        { brand_id: 'another-brand', reason: 'market', prompt_count: 99 },
      ];

      const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });

      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({
        total: 9, prompt: 2, market: 7, deactivate: 0,
      });
      expect(mockDataAccess.services.postgrestClient.rpc).to.have.been.calledOnceWithExactly(
        SUMMARY_RPC,
        { p_brand_id: BRAND_UUID },
      );
    });

    [
      {
        label: 'zeros for a pending brand that was never activated',
        rows: [],
        expected: {
          total: 0, prompt: 0, market: 0, deactivate: 0,
        },
      },
      {
        label: 'history for a deactivated brand whose sub-workspace pointer was cleared',
        rows: [
          { brand_id: BRAND_UUID, reason: 'deactivate', prompt_count: 12 },
          { brand_id: BRAND_UUID, reason: 'deactivate', prompt_count: 3 },
        ],
        expected: {
          total: 15, prompt: 0, market: 0, deactivate: 15,
        },
      },
    ].forEach(({ label, rows, expected }) => {
      it(`returns ${label} without any Serenity lookup`, async () => {
        brandRows = [{
          id: BRAND_UUID, organization_id: ORGANIZATION_ID, status: 'pending', semrush_sub_workspace_id: null,
        }];
        deletionRows = rows;

        const response = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });

        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal(expected);
        // One org-scoped brand lookup with no status filter, then the summary: no workspace,
        // Serenity flag or Semrush mapping read.
        expect(brandLookups).to.deep.equal([
          { table: 'brands', organization_id: ORGANIZATION_ID, id: BRAND_UUID },
        ]);
        expect(mockDataAccess.services.postgrestClient.from).to.have.been.calledOnceWithExactly('brands');
        expect(mockDataAccess.services.postgrestClient.rpc).to.have.been.calledOnce;
      });
    });

    it('keeps deletions recorded under the previous org after the brand is reparented', async () => {
      deletionRows = [
        {
          brand_id: BRAND_UUID, organization_id: EVENT_ORG_ID, reason: 'prompt', prompt_count: 1,
        },
        {
          brand_id: BRAND_UUID, organization_id: EVENT_ORG_ID, reason: 'market', prompt_count: 40,
        },
        {
          brand_id: BRAND_UUID, organization_id: ORGANIZATION_ID, reason: 'prompt', prompt_count: 1,
        },
      ];

      const current = await request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID });
      expect(current.status).to.equal(200);
      expect(await current.json()).to.deep.equal({
        total: 42, prompt: 2, market: 40, deactivate: 0,
      });
      expect(mockDataAccess.services.postgrestClient.rpc.firstCall.args[1])
        .to.deep.equal({ p_brand_id: BRAND_UUID });

      const previous = await request({ spaceCatId: EVENT_ORG_ID, brandId: BRAND_UUID });
      expect(previous.status).to.equal(404);
      expect(mockDataAccess.services.postgrestClient.rpc).to.have.been.calledOnce;
    });
  });

  describe('listBrandsForOrg', () => {
    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: [], error: null }),
          then: (resolve) => resolve({ data: [], error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 200 with brands list', async () => {
      const response = await brandsController.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('forwards ?status and ?include=candidates to storage (LLMO-7617)', async () => {
      const listBrandsStub = sinon.stub().resolves([]);
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/brands-storage.js': { listBrands: listBrandsStub },
      });
      const controller = Mocked(context, loggerStub, mockEnv);
      const list = (rawQueryString) => controller.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: { event: { rawQueryString } },
        dataAccess: mockDataAccess,
      });

      expect((await list('status=active')).status).to.equal(200);
      expect(listBrandsStub.firstCall.args[2])
        .to.deep.equal({ status: 'active', includeCandidates: false, includeProfile: true });
      expect((await list('include=candidates')).status).to.equal(200);
      expect(listBrandsStub.secondCall.args[2])
        .to.deep.equal({ status: undefined, includeCandidates: true, includeProfile: true });
    });

    it('filters brands to the ReBAC-viewable set when facs flag is set', async () => {
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/brands-storage.js': {
          listBrands: sinon.stub().resolves([{ id: 'brandA', name: 'A' }, { id: 'brandB', name: 'B' }]),
        },
        '../../src/support/state-access-mapping-utils.js': {
          listViewableResourceIds: sinon.stub().resolves(new Set(['brandA'])),
          resolveSubjectGroupIds: () => [],
        },
      });
      const controller = Mocked(context, loggerStub, mockEnv);
      const response = await controller.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
        attributes: {
          ...context.attributes,
          facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' },
        },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      // brandB is dropped — the caller has no can_view grant on it.
      expect(body.brands).to.be.an('array').with.lengthOf(1);
      expect(body.brands[0]).to.have.property('id', 'brandA');
    });

    [
      {
        name: 'more than 100 groups', groupCount: 101, brandCount: 2, drift: false,
      },
      {
        name: 'ignored grant counts without extra pages', groupCount: 0, brandCount: 2, drift: true,
      },
      {
        name: '201 brands without candidate chunking', groupCount: 0, brandCount: 201, drift: false,
      },
    ].forEach((scenario) => {
      it(`preserves bounded org-list visibility with ${scenario.name}`, async () => {
        const groups = Array.from({ length: scenario.groupCount }, (_, i) => String(i + 1));
        const brands = Array.from({ length: scenario.brandCount }, (_, i) => ({
          id: `brand${i}`, name: `Brand ${i}`,
        }));
        const grantQueries = [];
        const client = {
          from: sinon.stub().callsFake((table) => {
            let subjectType;
            let offset = 0;
            const query = {
              select: sinon.stub().returnsThis(),
              eq: sinon.stub().callsFake((key, value) => {
                if (key === 'subject_type') {
                  subjectType = value;
                }
                return query;
              }),
              is: sinon.stub().returnsThis(),
              in: sinon.stub().returnsThis(),
              order: sinon.stub().returnsThis(),
              range: sinon.stub().callsFake((start) => {
                offset = start;
                return query;
              }),
              then: (resolve) => {
                let count = subjectType === 'org' ? 1 : 0;
                if (subjectType === 'org' && scenario.drift) {
                  count = offset === 0 ? 2 : 3;
                }
                return resolve({
                  data: subjectType === 'org' && offset === 0 ? [{
                    id: 'grant1', resource_id: 'brand0', granted_capabilities: ['llmo/can_view'],
                  }] : [],
                  error: null,
                  count,
                });
              },
            };
            if (table === 'facs_access_mappings') {
              grantQueries.push(query);
            }
            return query;
          }),
        };
        const Mocked = await esmock('../../src/controllers/brands.js', {
          '../../src/support/brands-storage.js': {
            listBrands: sinon.stub().resolves(brands),
            readSerenityFlagScopes: sinon.stub().resolves({ orgRow: null, brandRows: new Map() }),
          },
        });
        const controller = Mocked(context, loggerStub, mockEnv);
        const response = await controller.listBrandsForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          dataAccess: {
            ...mockDataAccess, services: { ...mockDataAccess.services, postgrestClient: client },
          },
          attributes: {
            ...context.attributes,
            authInfo: new AuthInfo().withType('jwt').withScopes([{ name: 'admin' }])
              .withProfile({ is_admin: true, facs_grps: groups }),
            facs: {
              enabled: true,
              product: 'LLMO',
              subjectId: 'user@AdobeID',
              subjectGroupIds: groups.slice(0, 100),
            },
          },
        });
        expect(response.status).to.equal(200);
        expect(loggerStub.error).to.not.have.been.called;
        expect((await response.json()).brands.map((brand) => brand.id)).to.deep.equal(['brand0']);
        expect(grantQueries).to.have.lengthOf(scenario.groupCount ? 3 : 2);
        grantQueries.forEach((query) => {
          expect(query.select).to.have.been.calledOnceWithExactly('*');
          expect(query.in).to.not.have.been.calledWith('resource_id', sinon.match.any);
          expect(query.range).to.have.been.calledOnceWithExactly(0, 499);
        });
        if (scenario.groupCount) {
          expect(grantQueries[2].in).to.have.been.calledWith('subject_id', groups.slice(0, 100));
        }
      });
    });

    it('logs the request-local bounded visibility failure and returns 500 without brands', async () => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        is: sinon.stub().returnsThis(),
        order: sinon.stub().returnsThis(),
        range: sinon.stub().returnsThis(),
        then: (resolve) => resolve({
          data: null, error: { message: 'Visibility database unavailable' },
        }),
      };
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/brands-storage.js': {
          listBrands: sinon.stub().resolves([{ id: 'brand0', name: 'Brand 0' }]),
          readSerenityFlagScopes: sinon.stub().resolves({ orgRow: null, brandRows: new Map() }),
        },
      });
      const controller = Mocked(context, loggerStub, mockEnv);
      const before = loggerStub.error.callCount;
      const response = await controller.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: {
          ...mockDataAccess, services: { postgrestClient: { from: () => query } },
        },
        attributes: {
          ...context.attributes,
          facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' },
        },
      });
      const message = 'listFacsAccessMappings failed: Visibility database unavailable';
      expect(response.status).to.equal(500);
      expect(await response.json()).to.deep.equal({ message: 'Internal server error' });
      expect(response.headers.get('x-error')).to.equal('Internal server error');
      const calls = loggerStub.error.getCalls().slice(before);
      expect(calls).to.have.lengthOf(1);
      expect(calls[0].args[0]).to.equal(`Error listing brands for organization ${ORGANIZATION_ID}:`);
      expect(calls[0].args[1].error).to.equal(message);
      expect(query.select).to.have.been.calledWithExactly('*');
      expect(query.range).to.have.been.calledWithExactly(0, 499);
    });

    it('skips brand filter when JWT carries the federal can_view grant', async () => {
      const listViewableStub = sinon.stub().resolves(new Set(['brandA']));
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/brands-storage.js': {
          listBrands: sinon.stub().resolves([{ id: 'brandA', name: 'A' }, { id: 'brandB', name: 'B' }]),
        },
        '../../src/support/state-access-mapping-utils.js': {
          listViewableResourceIds: listViewableStub,
          resolveSubjectGroupIds: () => [],
        },
      });
      const controller = Mocked(context, loggerStub, mockEnv);
      const response = await controller.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
        attributes: {
          ...context.attributes,
          facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' },
          authInfo: new AuthInfo()
            .withType('jwt')
            .withProfile({ email: 'test@example.com', facs_permissions: ['llmo/can_view'] }),
        },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      // Both brands returned — the state-layer filter is bypassed.
      expect(body.brands).to.be.an('array').with.lengthOf(2);
      expect(listViewableStub).to.not.have.been.called;
    });

    it('skips the brand filter under ASO (brand is not a ReBAC resource for ASO)', async () => {
      // ASO ReBAC-scopes `site`, not `brand` — listing brands must NOT be
      // filtered even with a resource-scoped facs session active.
      const listViewableStub = sinon.stub().resolves(new Set(['brandA']));
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/brands-storage.js': {
          listBrands: sinon.stub().resolves([{ id: 'brandA', name: 'A' }, { id: 'brandB', name: 'B' }]),
        },
        '../../src/support/state-access-mapping-utils.js': {
          listViewableResourceIds: listViewableStub,
          resolveSubjectGroupIds: () => [],
        },
      });
      const controller = Mocked(context, loggerStub, mockEnv);
      const response = await controller.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
        attributes: {
          ...context.attributes,
          facs: { enabled: true, product: 'ASO', subjectId: 'user@AdobeID' },
        },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      // Both brands returned — cross-product bypass skips the state-layer query.
      expect(body.brands).to.be.an('array').with.lengthOf(2);
      expect(listViewableStub).to.not.have.been.called;
    });

    it('returns 404 when organization not found', async () => {
      mockDataAccess.Organization.findById = sinon.stub().resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.listBrandsForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.listBrandsForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.listBrandsForOrg({
        ...context,
        params: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.listBrandsForOrg({
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listBrandsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('updateBrandContextForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    let rpc;

    // from('brands') → getBrandIdentity; from('brand_context') → getBrandContext.
    const postgrestWith = (contextRow) => ({
      rpc,
      from: sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        is: sandbox.stub().returnsThis(),
        neq: sandbox.stub().returnsThis(),
        order: sandbox.stub().returnsThis(),
        ilike: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({
          data: table === 'brand_context' ? contextRow : { id: BRAND_UUID },
          error: null,
        }),
      })),
    });

    const patch = (data, params = { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }) => (
      brandsController.updateBrandContextForOrg({
        ...context, params, data, dataAccess: mockDataAccess,
      })
    );

    beforeEach(() => {
      rpc = sandbox.stub().resolves({ data: { created: false }, error: null });
      mockDataAccess.services.postgrestClient = postgrestWith({
        brand_id: BRAND_UUID,
        organization_id: ORGANIZATION_ID,
        company_name: 'Lovesac',
        company_website: 'https://www.lovesac.com',
        identity: { brand_tagline: 'Designed for Life' },
        field_provenance: { brand_tagline: 'Customer-Configured' },
        status: 'active',
      });
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('writes the given fields through the RPC and returns the brand context', async () => {
      const response = await patch({ brandTagline: ' Designed for Life ', keyProducts: ['Sactionals', 'sactionals'] });

      expect(response.status).to.equal(200);
      expect(rpc).to.have.been.calledOnceWith('wrpc_set_brand_profile', {
        p_organization_id: ORGANIZATION_ID,
        p_brand_id: BRAND_UUID,
        p_fields: { brand_tagline: 'Designed for Life', key_products: ['Sactionals'] },
        p_updated_by: 'system',
      });
      const body = await response.json();
      expect(body.identity.brandTagline).to.equal('Designed for Life');
      expect(body.identity.buyerPersonas).to.deep.equal([]);
    });

    it('returns the merged buyer personas in the writer-consistent response', async () => {
      mockDataAccess.services.postgrestClient = postgrestWith({
        brand_id: BRAND_UUID,
        organization_id: ORGANIZATION_ID,
        company_name: 'Lovesac',
        company_website: 'https://www.lovesac.com',
        identity: {
          buyer_persona_names: ['CFO', 'CTO'],
          buyer_personas: [
            {
              name: 'CFO',
              description: 'Owns budget',
              primary_product_lines: ['Payments'],
              topic_priorities: ['pricing'],
            },
            { name: 'CTO' },
            { description: 'has no name' },
          ],
        },
        field_provenance: { buyer_personas: 'Customer-Configured' },
        status: 'active',
      });
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await patch({
        buyerPersonas: { upsert: [{ name: 'CFO', description: 'Owns budget' }], remove: ['Old'] },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.identity.buyerPersonas).to.deep.equal([
        {
          name: 'CFO',
          description: 'Owns budget',
          primaryProductLines: ['Payments'],
          topicPriorities: ['pricing'],
        },
        {
          name: 'CTO',
          description: null,
          primaryProductLines: [],
          topicPriorities: [],
        },
      ]);
      expect(body.identity.buyerPersonaNames).to.deep.equal(['CFO', 'CTO']);
      expect(body.fieldProvenance.buyer_personas).to.equal('Customer-Configured');
    });

    it('passes a per-persona buyerPersonas edit to the RPC', async () => {
      const response = await patch({ buyerPersonas: { upsert: [{ name: ' CFO ' }], remove: ['Old'] } });

      expect(response.status).to.equal(200);
      expect(rpc.firstCall.args[1].p_fields).to.deep.equal({
        buyer_personas: {
          upsert: [{
            name: 'CFO', description: '', primary_product_lines: [], topic_priorities: [],
          }],
          remove: ['Old'],
        },
      });
    });

    it('returns 404 when the edit is stored but the record is not active', async () => {
      mockDataAccess.services.postgrestClient = postgrestWith(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await patch({ certifications: [] });

      expect(response.status).to.equal(404);
      expect((await response.json()).message).to.equal(`No active brand context for brand: ${BRAND_UUID}`);
      expect(rpc).to.have.been.calledOnce;
    });

    it('attributes the edit to the caller profile email', async () => {
      const authInfo = new AuthInfo()
        .withType('jwt')
        .withScopes([{ name: 'admin' }])
        .withProfile({ is_admin: true, email: 'editor@example.com' })
        .withAuthenticated(true);

      const response = await brandsController.updateBrandContextForOrg({
        ...context,
        attributes: { authInfo },
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandTagline: 'x' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      expect(rpc.firstCall.args[1].p_updated_by).to.equal('editor@example.com');
    });

    it('rejects invalid input before any write', async () => {
      const cases = [
        [{}, 'At least one brand profile field is required'],
        [{ brandTagline: 5 }, 'brandTagline must be a string or null'],
        [{ keyProducts: 'Sofa' }, 'keyProducts must be an array of strings'],
        [{ certifications: ['x'.repeat(201)] }, 'certifications items must be at most 200 characters'],
        [{ brandTagline: 'x', brandVoice: ['a'] }, 'Unknown brand profile field(s): brandVoice'],
      ];
      for (const [data, message] of cases) {
        // eslint-disable-next-line no-await-in-loop
        const response = await patch(data);
        expect(response.status).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await response.json()).message).to.equal(message);
      }
      expect(rpc).to.not.have.been.called;
    });

    it('rejects inherited Object.prototype names and a JSON __proto__ key before any write', async () => {
      const bodies = [
        { brandTagline: 'Edited', constructor: 'unexpected' },
        { brandTagline: 'Edited', toString: 'unexpected' },
        JSON.parse('{"brandTagline":"Edited","__proto__":{"brandTagline":"x"}}'),
      ];
      for (const body of bodies) {
        // eslint-disable-next-line no-await-in-loop
        const response = await patch(body);
        expect(response.status).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await response.json()).message).to.match(/^Unknown brand profile field\(s\): /);
      }
      expect(rpc).to.not.have.been.called;
      expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
    });

    it('answers 400, not 500, when an error message holds characters a header cannot carry', async () => {
      const fieldName = 'bad\r\nname \u2014 x';
      const personaName = 'A \u2014 B';
      const cases = [
        [{ brandTagline: 'x', [fieldName]: 1 }, `Unknown brand profile field(s): ${fieldName}`],
        [
          {
            buyerPersonas: {
              upsert: [{ name: personaName }, { name: personaName.toLowerCase() }],
            },
          },
          `buyerPersonas upsert holds the name "${personaName.toLowerCase()}" twice`,
        ],
      ];
      for (const [data, message] of cases) {
        // eslint-disable-next-line no-await-in-loop
        const response = await patch(data);
        expect(response.status).to.equal(400);
        // The JSON body keeps the full message; only the header copy is sanitized.
        // eslint-disable-next-line no-await-in-loop
        expect((await response.json()).message).to.equal(message);
        expect(response.headers.get('x-error')).to.match(/^[\x20-\x7e]+$/);
      }
      expect(rpc).to.not.have.been.called;
    });

    it('validates the organization and brand ids', async () => {
      expect((await patch({ brandTagline: 'x' }, { brandId: BRAND_UUID })).status).to.equal(400);
      expect((await patch({ brandTagline: 'x' }, { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID })).status).to.equal(400);
      expect((await patch({ brandTagline: 'x' }, { spaceCatId: ORGANIZATION_ID })).status).to.equal(400);
    });

    it('returns 404 for an unknown organization', async () => {
      mockDataAccess.Organization.findById = sinon.stub().resolves(null);
      expect((await patch({ brandTagline: 'x' })).status).to.equal(404);
    });

    it('returns 404 for an unknown brand', async () => {
      mockDataAccess.services.postgrestClient = {
        rpc,
        from: sandbox.stub().returns({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await patch({ brandTagline: 'x' })).status).to.equal(404);
      expect(rpc).to.not.have.been.called;
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await patch({ brandTagline: 'x' })).status).to.equal(503);
    });

    it('returns 403 without access to the organization', async () => {
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.updateBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandTagline: 'x' },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(403);
      expect(rpc).to.not.have.been.called;
    });

    it('returns a fixed 400 when the database rejects the edit, logging the raw detail as a warning', async () => {
      rpc.resolves({ data: null, error: { code: '22023', message: 'Brand x has no website' } });
      loggerStub.warn.resetHistory();
      loggerStub.error.resetHistory();

      const response = await patch({ brandTagline: 'x' });

      expect(response.status).to.equal(400);
      const { message } = await response.json();
      expect(message).to.match(/^Brand profile rejected/);
      expect(message).to.not.include('Brand x');
      expect(loggerStub.warn).to.have.been.calledWithMatch('Brand x has no website');
      expect(loggerStub.error).to.not.have.been.called;
    });

    it('returns 503 with a code while the database function is not deployed', async () => {
      rpc.resolves({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } });
      loggerStub.error.resetHistory();

      const response = await patch({ brandTagline: 'x' });

      expect(response.status).to.equal(503);
      expect((await response.json()).code).to.equal('brand_profile_unavailable');
      expect(loggerStub.error).to.have.been.calledWithMatch('PGRST202');
    });

    it('returns 500 on other database failures and logs them as errors', async () => {
      rpc.resolves({ data: null, error: { code: '57014', message: 'timeout' } });
      loggerStub.error.resetHistory();

      const response = await patch({ brandTagline: 'x' });

      expect(response.status).to.equal(500);
      expect(loggerStub.error).to.have.been.calledWithMatch(`Error updating brand context ${BRAND_UUID}`);
    });

    it('returns 500 and writes nothing when the brand lookup fails', async () => {
      mockDataAccess.services.postgrestClient = {
        rpc,
        from: sandbox.stub().returns({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: { message: 'timeout' } }),
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await patch({ brandTagline: 'x' })).status).to.equal(500);
      expect(rpc).to.not.have.been.called;
    });

    describe('section edit stamps', () => {
      let upsert;
      let written;

      const clientWith = (before, after) => withSectionEdits({
        rpc: sandbox.stub().callsFake(async () => {
          written = true;
          return { data: { created: false }, error: null };
        }),
        from: (table) => {
          let columns = '';
          const query = {
            select: (value) => {
              columns = value;
              return query;
            },
            eq: () => query,
            not: () => query,
            maybeSingle: async () => {
              if (table === 'brand_context') {
                return { data: { brand_id: BRAND_UUID, identity: {}, status: 'active' }, error: null };
              }
              if (columns.startsWith('id,status,')) {
                return { data: written ? after : before, error: null };
              }
              return { data: { id: BRAND_UUID, status: 'active' }, error: null };
            },
          };
          return query;
        },
      }, upsert);
      const profileRow = (tagline) => ({
        id: BRAND_UUID,
        status: 'active',
        profile: [{ id: 'p1', brand_tagline: tagline }],
        field_status: [{
          section: 'profile', field: 'brand_tagline', source: 'customer', status: 'active',
        }],
      });
      const patchAsPerson = () => brandsController.updateBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandTagline: 'Designed for Life' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: personAuthInfo() },
      });

      beforeEach(() => {
        written = false;
        upsert = sandbox.stub().resolves({ error: null });
      });

      it('stamps details.profile when the edit changes a profile field', async () => {
        mockDataAccess.services.postgrestClient = clientWith(profileRow('Old'), profileRow('Designed for Life'));

        expect((await patchAsPerson()).status).to.equal(200);
        expect(sectionEditRows(upsert)).to.deep.equal([['details.profile', 'editor@example.com']]);
      });

      it('does not stamp an edit that leaves the field unchanged', async () => {
        const row = profileRow('Designed for Life');
        mockDataAccess.services.postgrestClient = clientWith(row, row);

        expect((await patchAsPerson()).status).to.equal(200);
        expect(written).to.equal(true);
        expect(upsert).not.to.have.been.called;
      });
    });
  });

  describe('updateBrandContextForOrg read-after-write', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    let MockedController;
    let writerClient;
    let rpc;

    const contextRow = (tagline) => ({
      brand_id: BRAND_UUID,
      organization_id: ORGANIZATION_ID,
      company_name: 'Lovesac',
      company_website: 'https://www.lovesac.com',
      identity: { brand_tagline: tagline },
      field_provenance: { brand_tagline: 'Customer-Configured' },
      status: 'active',
    });
    const clientReading = (row) => ({
      rpc,
      from: sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({
          data: table === 'brand_context' ? row : { id: BRAND_UUID, status: 'active' },
          error: null,
        }),
      })),
    });
    const patch = (controller) => controller.updateBrandContextForOrg({
      ...context,
      params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
      data: { brandTagline: 'Fresh' },
      dataAccess: mockDataAccess,
    });

    before(async () => {
      ({ default: MockedController } = await esmock('../../src/controllers/brands.js', {
        '../../src/support/data-access.js': {
          createWriterPostgrestClient: (...args) => {
            if (!writerClient) {
              throw Object.assign(new Error('Writer-consistent PostgREST routing is unsupported'), {
                status: 503, code: 'shared_site_admission_unavailable', retryable: false,
              });
            }
            return writerClient(...args);
          },
        },
      }));
    });

    beforeEach(() => {
      rpc = sandbox.stub().resolves({ data: { created: true }, error: null });
      writerClient = null;
    });

    it('returns the committed context from the writer when the reader lags (old fields)', async () => {
      mockDataAccess.services.postgrestClient = clientReading(contextRow('Stale'));
      const writer = clientReading(contextRow('Fresh'));
      writerClient = () => writer;

      const response = await patch(MockedController(context, loggerStub, mockEnv));

      expect(response.status).to.equal(200);
      expect((await response.json()).identity.brandTagline).to.equal('Fresh');
      expect(writer.from).to.have.been.calledWith('brand_context');
    });

    it('returns a newly created context instead of a false 404 when the reader lags', async () => {
      mockDataAccess.services.postgrestClient = clientReading(null);
      writerClient = () => clientReading(contextRow('Fresh'));

      expect((await patch(MockedController(context, loggerStub, mockEnv))).status).to.equal(200);
    });

    it('reads from the primary client when no writer-consistent client is available', async () => {
      mockDataAccess.services.postgrestClient = clientReading(contextRow('Fresh'));

      const response = await patch(MockedController(context, loggerStub, mockEnv));

      expect(response.status).to.equal(200);
      expect(loggerStub.warn).to.have.been.calledWithMatch('writer-consistent read unavailable');
    });
  });

  describe('brand context details', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const ITEM_ID = 'b2222222-2222-4222-b222-222222222222';
    const DETAILS_ROW = {
      id: BRAND_UUID,
      aliases: [{
        id: ITEM_ID, organization_id: ORGANIZATION_ID, brand_id: BRAND_UUID, alias: 'Sac', position: 0, source: 'customer', status: 'active',
      }],
    };
    let rpc;
    let selects;

    // getBrandIdentity selects 'id, name, ...'; the details read selects 'id,status,<embeds>'.
    const postgrestWith = ({ identity = { id: BRAND_UUID, status: 'active' }, details = DETAILS_ROW, readError = null } = {}) => ({
      rpc,
      from: sandbox.stub().callsFake(() => {
        let select = '';
        const query = {
          select: sandbox.stub().callsFake((value) => {
            select = value;
            selects.push(value);
            return query;
          }),
          eq: sandbox.stub().returnsThis(),
          not: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().callsFake(async () => (select.startsWith('id, name')
            ? { data: identity, error: null }
            : { data: readError ? null : details, error: readError })),
        };
        return query;
      }),
    });
    const DEFAULT_PARAMS = { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID };
    const call = (handler, { params = DEFAULT_PARAMS, data } = {}) => (
      brandsController[handler]({
        ...context, params, data, dataAccess: mockDataAccess,
      })
    );
    const clientEditing = ({ before = DETAILS_ROW, after, upsert }) => {
      let written = false;
      const beforeClient = postgrestWith({ details: before });
      const afterClient = postgrestWith({ details: after });
      return withSectionEdits({
        rpc: sandbox.stub().callsFake(async (...args) => {
          written = true;
          return rpc(...args);
        }),
        from: (table) => (written ? afterClient : beforeClient).from(table),
      }, upsert);
    };

    beforeEach(() => {
      selects = [];
      rpc = sandbox.stub().resolves({
        data: { brand_id: BRAND_UUID, items: [{ section: 'aliases', id: ITEM_ID, current_id: ITEM_ID }], fields: [] },
        error: null,
      });
      mockDataAccess.services.postgrestClient = postgrestWith();
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    describe('getBrandContextDetailsForOrg', () => {
      it('returns the requested sections', async () => {
        const response = await call('getBrandContextDetailsForOrg', { data: { sections: 'aliases' } });

        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          brandId: BRAND_UUID,
          sections: {
            aliases: [{
              id: ITEM_ID, alias: 'Sac', position: 0, source: 'customer', status: 'active',
            }],
          },
        });
        expect(selects).to.deep.equal(['id,status,aliases:brand_context_aliases(*)']);
      });

      it('validates the ids and the sections', async () => {
        expect((await call('getBrandContextDetailsForOrg', { params: { spaceCatId: 'x', brandId: BRAND_UUID } })).status).to.equal(400);
        expect((await call('getBrandContextDetailsForOrg', { params: { spaceCatId: ORGANIZATION_ID, brandId: 'Lovesac' } })).status).to.equal(400);
        const response = await call('getBrandContextDetailsForOrg', { data: { sections: 'nope' } });
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.match(/^Unknown brand context section/);
      });

      it('returns 404 for an unknown organization or a deleted or unknown brand', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ details: { ...DETAILS_ROW, status: 'deleted' } });
        expect((await call('getBrandContextDetailsForOrg')).status).to.equal(404);
        mockDataAccess.services.postgrestClient = postgrestWith({ details: null });
        expect((await call('getBrandContextDetailsForOrg')).status).to.equal(404);
        mockDataAccess.Organization.findById = sinon.stub().resolves(null);
        expect((await call('getBrandContextDetailsForOrg')).status).to.equal(404);
      });

      it('returns 503 without PostgREST and 500 when the read fails', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ readError: { message: 'boom' } });
        expect((await call('getBrandContextDetailsForOrg')).status).to.equal(500);
        mockDataAccess.services.postgrestClient = null;
        expect((await call('getBrandContextDetailsForOrg')).status).to.equal(503);
      });
    });

    describe('updateBrandContextDetailsForOrg', () => {
      const body = { items: [{ section: 'aliases', id: ITEM_ID, status: 'active' }] };

      it('applies the changes through the RPC and reads back the touched sections', async () => {
        const response = await call('updateBrandContextDetailsForOrg', { data: body });

        expect(response.status).to.equal(200);
        expect(rpc).to.have.been.calledOnceWith('wrpc_edit_brand_context', {
          p_organization_id: ORGANIZATION_ID,
          p_brand_id: BRAND_UUID,
          p_changes: { items: [{ section: 'aliases', id: ITEM_ID, status: 'active' }] },
          p_updated_by: 'system',
        });
        const result = await response.json();
        expect(result.changes).to.deep.equal({
          items: [{ section: 'aliases', id: ITEM_ID, currentId: ITEM_ID }], fields: [],
        });
        expect(result.sections.aliases[0].alias).to.equal('Sac');
        expect(selects[selects.length - 1]).to.equal('id,status,aliases:brand_context_aliases(*)');
      });

      describe('read-back client', () => {
        let writerClient;
        let MockedController;
        const patchWith = () => MockedController(context, loggerStub, mockEnv)
          .updateBrandContextDetailsForOrg({
            ...context, params: DEFAULT_PARAMS, data: body, dataAccess: mockDataAccess,
          });

        before(async () => {
          ({ default: MockedController } = await esmock('../../src/controllers/brands.js', {
            '../../src/support/data-access.js': {
              createWriterPostgrestClient: (...args) => {
                if (!writerClient) {
                  throw new Error('Writer-consistent PostgREST routing is unsupported');
                }
                return writerClient(...args);
              },
            },
          }));
        });

        beforeEach(() => {
          writerClient = null;
        });

        it('returns the committed aliases from the writer when the reader lags', async () => {
          mockDataAccess.services.postgrestClient = postgrestWith({
            details: { ...DETAILS_ROW, aliases: [{ ...DETAILS_ROW.aliases[0], alias: 'Stale' }] },
          });
          const writer = postgrestWith({ details: { ...DETAILS_ROW, aliases: [{ ...DETAILS_ROW.aliases[0], alias: 'Fresh' }] } });
          writerClient = () => writer;

          const response = await patchWith();

          expect(response.status).to.equal(200);
          expect((await response.json()).sections.aliases[0].alias).to.equal('Fresh');
          expect(writer.from).to.have.been.calledWith('brands');
        });

        it('reads from the primary client and warns when no writer client is available', async () => {
          const response = await patchWith();

          expect(response.status).to.equal(200);
          expect((await response.json()).sections.aliases[0].alias).to.equal('Sac');
          expect(loggerStub.warn).to.have.been.calledWithMatch('writer-consistent read unavailable, reading brand context details');
        });
      });

      it('returns empty sections when the brand is gone at read-back', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ details: null });
        const response = await call('updateBrandContextDetailsForOrg', { data: body });
        expect(response.status).to.equal(200);
        expect((await response.json()).sections).to.deep.equal({});
      });

      it('returns the committed changes without sections when the read-back fails', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ readError: { message: 'boom' } });
        const response = await call('updateBrandContextDetailsForOrg', { data: body });
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          brandId: BRAND_UUID,
          changes: { items: [{ section: 'aliases', id: ITEM_ID, currentId: ITEM_ID }], fields: [] },
        });
        expect(loggerStub.warn).to.have.been.calledWithMatch('read-back failed', {
          error: 'Failed to read brand context details: boom',
        });
      });

      it('rejects invalid input before any write', async () => {
        const response = await call('updateBrandContextDetailsForOrg', { data: { items: [{ section: 'aliases', id: 'x', status: 'active' }] } });
        expect(response.status).to.equal(400);
        expect(response.headers.get('x-error')).to.equal('items[].id must be a valid UUID');
        expect((await call('updateBrandContextDetailsForOrg', { params: { spaceCatId: 'x', brandId: BRAND_UUID }, data: body })).status).to.equal(400);
        expect((await call('updateBrandContextDetailsForOrg', { params: { spaceCatId: ORGANIZATION_ID, brandId: 'x' }, data: body })).status).to.equal(400);
        expect(rpc).to.not.have.been.called;
      });

      it('returns 404 for a deleted or unknown brand without writing', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ identity: { id: BRAND_UUID, status: 'deleted' } });
        expect((await call('updateBrandContextDetailsForOrg', { data: body })).status).to.equal(404);
        mockDataAccess.services.postgrestClient = postgrestWith({ identity: null });
        expect((await call('updateBrandContextDetailsForOrg', { data: body })).status).to.equal(404);
        mockDataAccess.Organization.findById = sinon.stub().resolves(null);
        expect((await call('updateBrandContextDetailsForOrg', { data: body })).status).to.equal(404);
        expect(rpc).to.not.have.been.called;
      });

      it('returns 503 without PostgREST', async () => {
        mockDataAccess.services.postgrestClient = null;
        expect((await call('updateBrandContextDetailsForOrg', { data: body })).status).to.equal(503);
      });

      it('returns the database rejection as 400, a name clash as 409 and a retryable lock wait as 503', async () => {
        rpc.resolves({ data: null, error: { code: '22023', message: 'Unknown aliases item' } });
        let response = await call('updateBrandContextDetailsForOrg', { data: body });
        expect(response.status).to.equal(400);
        expect(await response.json()).to.include({ message: 'Unknown aliases item', code: 'brand_context_edit_rejected' });
        const rejections = loggerStub.warn.getCalls()
          .filter(({ args: [message] }) => String(message).startsWith('Error updating brand context details'));
        expect(rejections.map(({ args }) => args[1])).to.have.lengthOf(1);
        expect(rejections[0].args[1]).to.include({
          status: '400', code: 'brand_context_edit_rejected', detail: 'Unknown aliases item', providerCode: '22023',
        });

        rpc.resolves({ data: null, error: { code: '23505', message: 'duplicate key value violates "uq_x"' } });
        response = await call('updateBrandContextDetailsForOrg', { data: body });
        expect(response.status).to.equal(409);
        expect(await response.json()).to.deep.equal({
          message: 'The change gives two brand context items the same name', code: 'brand_context_edit_conflict',
        });

        rpc.resolves({ data: null, error: { code: '55P03', message: 'lock' } });
        response = await call('updateBrandContextDetailsForOrg', { data: body });
        expect(response.status).to.equal(503);
        expect((await response.json()).code).to.equal('brand_context_edit_busy');
        expect(loggerStub.error).to.have.been.calledWithMatch('Error updating brand context details', { providerCode: '55P03' });
      });
    });

    describe('updateBrandContextDetailsForOrg section edit stamps', () => {
      const body = { items: [{ section: 'aliases', id: ITEM_ID, values: { alias: 'Lovesac' } }] };
      const renamed = { ...DETAILS_ROW, aliases: [{ ...DETAILS_ROW.aliases[0], alias: 'Lovesac' }] };
      let upsert;
      const patchAsPerson = () => brandsController.updateBrandContextDetailsForOrg({
        ...context,
        params: DEFAULT_PARAMS,
        data: body,
        dataAccess: mockDataAccess,
        attributes: { authInfo: personAuthInfo() },
        log: loggerStub,
      });

      beforeEach(() => {
        upsert = sandbox.stub().resolves({ error: null });
      });

      it('stamps the edited section for a person', async () => {
        mockDataAccess.services.postgrestClient = clientEditing({ after: renamed, upsert });

        const response = await patchAsPerson();

        expect(response.status).to.equal(200);
        expect(sectionEditRows(upsert)).to.deep.equal([['details.aliases', 'editor@example.com']]);
      });

      it('does not stamp when the edit is rejected', async () => {
        mockDataAccess.services.postgrestClient = clientEditing({ after: renamed, upsert });
        rpc.resolves({ data: null, error: { code: '22023', message: 'Unknown aliases item' } });

        const response = await patchAsPerson();

        expect(response.status).to.equal(400);
        expect(upsert).not.to.have.been.called;
      });

      it('returns the unchanged response when the stamp fails', async () => {
        mockDataAccess.services.postgrestClient = clientEditing({ after: renamed, upsert });
        const baseline = await call('updateBrandContextDetailsForOrg', { data: body });
        expect(upsert).not.to.have.been.called;
        mockDataAccess.services.postgrestClient = clientEditing({ after: renamed, upsert });
        upsert.resolves({ error: { message: 'permission denied' } });

        const response = await patchAsPerson();

        expect(response.status).to.equal(200);
        expect(upsert).to.have.been.calledOnce;
        expect(await response.json()).to.deep.equal(await baseline.json());
        expect(loggerStub.warn).to.have.been.calledWithMatch('brand-section-edits: section edits not stamped', {
          phase: 'commit', keys: ['details.aliases'], error: 'Failed to stamp section edits: permission denied',
        });
      });
    });

    describe('brand context text', () => {
      const TEMPLATE = {
        template_status: 'generated',
        input_fingerprint: 'fp-1',
        text: 'New text',
        generated_at: 'g',
        approved_text: 'Old text',
        approved_at: '2026-11-01T00:00:00.123+00:00',
        approved_by: 'a@example.com',
        approved_source: 'customer',
        reviewed_fingerprint: null,
        reviewed_at: null,
      };
      const TEXT_ROW = { id: BRAND_UUID, status: 'active', template: TEMPLATE };
      const SAVED_ROW = {
        ...TEXT_ROW,
        template: {
          ...TEMPLATE, approved_text: 'New text', approved_at: 's', reviewed_fingerprint: 'fp-1', reviewed_at: 'r',
        },
      };
      const save = { text: ' New text ', expectedApprovedAt: TEMPLATE.approved_at, fingerprint: 'fp-1' };
      const dismiss = { fingerprint: 'fp-1' };
      const savedWith = (outcome, approvedSource = 'customer') => ({
        data: [{ outcome, approved_at: 's', approved_source: approvedSource }], error: null,
      });

      beforeEach(() => {
        rpc.resolves(savedWith('saved'));
      });

      it('returns the approved text, the suggestion and whether to show it', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ details: TEXT_ROW });

        const response = await call('getBrandContextTextForOrg');

        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          approved: {
            text: 'Old text', approvedAt: TEMPLATE.approved_at, approvedBy: 'a@example.com', source: 'customer',
          },
          suggestion: { text: 'New text', fingerprint: 'fp-1', generatedAt: 'g' },
          showSuggestion: true,
          reviewedFingerprint: null,
          reviewedAt: null,
        });
        expect(selects.at(-1)).to.match(/^id,status,template:brand_context_generated_template\(/);
      });

      it('saves the text through the RPC and reads it back', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ details: SAVED_ROW });
        const authInfo = new AuthInfo().withType('jwt').withScopes([{ name: 'admin' }])
          .withProfile({ is_admin: true, email: 'editor@example.com' })
          .withAuthenticated(true);

        const response = await brandsController.saveBrandContextTextForOrg({
          ...context,
          params: DEFAULT_PARAMS,
          data: save,
          dataAccess: mockDataAccess,
          attributes: { authInfo },
        });

        expect(response.status).to.equal(200);
        expect(await response.json()).to.include({ showSuggestion: false, reviewedFingerprint: 'fp-1' });
        expect(rpc).to.have.been.calledOnceWith('wrpc_save_brand_context_text', {
          p_organization_id: ORGANIZATION_ID,
          p_brand_id: BRAND_UUID,
          p_text: 'New text',
          p_expected_approved_at: TEMPLATE.approved_at,
          p_fingerprint: 'fp-1',
          p_updated_by: 'editor@example.com',
          p_source: 'customer',
        });
      });

      it('forwards source ai_generated to the RPC and returns it in the read-back fallback', async () => {
        rpc.resolves(savedWith('saved', 'ai_generated'));
        mockDataAccess.services.postgrestClient = postgrestWith({ readError: { message: 'boom' } });

        const response = await call('saveBrandContextTextForOrg', { data: { ...save, source: 'ai_generated' } });

        expect(response.status).to.equal(200);
        expect((await response.json()).approved).to.deep.equal({
          text: 'New text', approvedAt: 's', approvedBy: null, source: 'ai_generated',
        });
        expect(rpc).to.have.been.calledOnceWith('wrpc_save_brand_context_text', sinon.match({
          p_text: 'New text', p_fingerprint: 'fp-1', p_source: 'ai_generated',
        }));
      });

      it('rejects source ai_generated without a fingerprint before calling the RPC', async () => {
        const response = await call('saveBrandContextTextForOrg', {
          data: { text: 'x', expectedApprovedAt: null, source: 'ai_generated' },
        });

        expect(response.status).to.equal(400);
        expect(rpc).to.not.have.been.called;
      });

      it('returns the saved text with a 200 when the save committed but the read-back fails', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ readError: { message: 'boom' } });

        const response = await call('saveBrandContextTextForOrg', { data: save });

        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          approved: {
            text: 'New text', approvedAt: 's', approvedBy: null, source: 'customer',
          },
          suggestion: null,
          showSuggestion: false,
          reviewedFingerprint: null,
          reviewedAt: null,
        });
        expect(loggerStub.warn).to.have.been.calledWithMatch('saved, but the read-back failed');
        expect(loggerStub.error).to.not.have.been.called;
      });

      it('saves a plain edit without a fingerprint, and clears blank text', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ details: SAVED_ROW });

        const response = await call('saveBrandContextTextForOrg', { data: { text: '  ', expectedApprovedAt: null } });

        expect(response.status).to.equal(200);
        expect(rpc).to.have.been.calledOnceWith('wrpc_save_brand_context_text', sinon.match({
          p_text: null, p_expected_approved_at: null, p_fingerprint: null, p_updated_by: 'system', p_source: 'customer',
        }));
      });

      it('returns 409 brand_context_stale_write when the approved text changed since it was loaded', async () => {
        rpc.resolves(savedWith('conflict'));

        const response = await call('saveBrandContextTextForOrg', { data: save });

        expect(response.status).to.equal(409);
        expect(await response.json()).to.deep.equal({
          message: 'The Brand Context was changed since it was loaded - reload and reapply your edit.',
          code: 'brand_context_stale_write',
        });
        expect(response.headers.get('x-error')).to.match(/^The Brand Context was changed/);
      });

      it('records a dismissed suggestion through the RPC and reads it back', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ details: SAVED_ROW });
        rpc.resolves({ data: [{ matched: true, changed: true, reviewed_at: 'r' }], error: null });

        const response = await call('dismissBrandContextSuggestionForOrg', { data: dismiss });

        expect(response.status).to.equal(200);
        expect(await response.json()).to.include({ showSuggestion: false, reviewedAt: 'r' });
        expect(rpc).to.have.been.calledOnceWith('wrpc_set_brand_context_suggestion_reviewed', {
          p_organization_id: ORGANIZATION_ID, p_brand_id: BRAND_UUID, p_fingerprint: 'fp-1',
        });
      });

      it('validates the ids and the body before any write', async () => {
        const handlers = ['getBrandContextTextForOrg', 'saveBrandContextTextForOrg', 'dismissBrandContextSuggestionForOrg'];
        for (const handler of handlers) {
          const data = handler === 'saveBrandContextTextForOrg' ? save : dismiss;
          // eslint-disable-next-line no-await-in-loop
          expect((await call(handler, { params: { spaceCatId: 'x', brandId: BRAND_UUID }, data })).status).to.equal(400);
          // eslint-disable-next-line no-await-in-loop
          expect((await call(handler, { params: { spaceCatId: ORGANIZATION_ID, brandId: 'x' }, data })).status).to.equal(400);
          // eslint-disable-next-line no-await-in-loop
          const bare = await brandsController[handler]({
            ...context, data, dataAccess: mockDataAccess,
          });
          expect(bare.status).to.equal(400);
        }
        const missing = await call('saveBrandContextTextForOrg', { data: { text: 'x' } });
        expect(missing.status).to.equal(400);
        expect((await missing.json()).message).to.equal('expectedApprovedAt is required (null when there was no approved text)');
        expect((await call('saveBrandContextTextForOrg', { data: { ...save, text: 'x'.repeat(4001) } })).status).to.equal(400);
        expect((await call('saveBrandContextTextForOrg', { data: { ...save, expectedApprovedAt: 'now' } })).status).to.equal(400);
        expect((await call('dismissBrandContextSuggestionForOrg', { data: { fingerprint: ' ' } })).status).to.equal(400);
        expect((await call('dismissBrandContextSuggestionForOrg', {})).status).to.equal(400);
        expect(rpc).to.not.have.been.called;
      });

      it('returns 404 for an unknown organization or a deleted or unknown brand', async () => {
        mockDataAccess.services.postgrestClient = postgrestWith({ details: { ...TEXT_ROW, status: 'deleted' } });
        expect((await call('getBrandContextTextForOrg')).status).to.equal(404);
        for (const identity of [{ id: BRAND_UUID, status: 'deleted' }, null]) {
          mockDataAccess.services.postgrestClient = postgrestWith({ identity });
          // eslint-disable-next-line no-await-in-loop
          expect((await call('saveBrandContextTextForOrg', { data: save })).status).to.equal(404);
          // eslint-disable-next-line no-await-in-loop
          expect((await call('dismissBrandContextSuggestionForOrg', { data: dismiss })).status).to.equal(404);
        }
        expect(rpc).to.not.have.been.called;

        // The brand moved or was deleted between the lookup and the write, or the read-back.
        mockDataAccess.services.postgrestClient = postgrestWith();
        rpc.resolves(savedWith('not_found'));
        expect((await call('saveBrandContextTextForOrg', { data: save })).status).to.equal(404);
        rpc.resolves({ data: [], error: null });
        expect((await call('dismissBrandContextSuggestionForOrg', { data: dismiss })).status).to.equal(404);
        mockDataAccess.services.postgrestClient = postgrestWith({ details: null });
        rpc.resolves(savedWith('saved'));
        expect((await call('saveBrandContextTextForOrg', { data: save })).status).to.equal(404);
        expect(rpc).to.have.been.calledThrice;

        mockDataAccess.Organization.findById = sinon.stub().resolves(null);
        expect((await call('getBrandContextTextForOrg')).status).to.equal(404);
        expect((await call('saveBrandContextTextForOrg', { data: save })).status).to.equal(404);
        expect((await call('dismissBrandContextSuggestionForOrg', { data: dismiss })).status).to.equal(404);
      });

      it('returns 400 for an RPC input rejection, 500 when the read or the RPC fails, 503 without PostgREST', async () => {
        rpc.resolves({ data: null, error: { code: '22023', message: 'fingerprint is too long' } });
        let response = await call('saveBrandContextTextForOrg', { data: save });
        expect([response.status, (await response.json()).message]).to.deep.equal([400, 'fingerprint is too long']);
        expect((await call('dismissBrandContextSuggestionForOrg', { data: dismiss })).status).to.equal(400);
        expect(loggerStub.warn).to.have.been.calledWithMatch('Error saving brand context text', { status: '400' });
        expect(loggerStub.warn).to.have.been.calledWithMatch('Error dismissing brand context suggestion', { status: '400' });

        rpc.resolves({ data: null, error: { code: 'XX000', message: 'boom' } });
        response = await call('saveBrandContextTextForOrg', { data: save });
        expect([response.status, (await response.json()).message]).to.deep.equal([500, 'Internal server error']);
        expect((await call('dismissBrandContextSuggestionForOrg', { data: dismiss })).status).to.equal(500);
        expect(loggerStub.error).to.have.been.calledWithMatch('Error saving brand context text', { providerCode: 'XX000' });
        expect(loggerStub.error).to.have.been.calledWithMatch('Error dismissing brand context suggestion');

        rpc.resolves({ data: [], error: null });
        expect((await call('saveBrandContextTextForOrg', { data: save })).status).to.equal(500);
        expect(loggerStub.error).to.have.been.calledWithMatch('Error saving brand context text', { error: 'Unexpected brand context save outcome: null' });

        mockDataAccess.services.postgrestClient = postgrestWith({ readError: { message: 'boom' } });
        expect((await call('getBrandContextTextForOrg')).status).to.equal(500);
        expect(loggerStub.error).to.have.been.calledWithMatch('Error getting brand context text');

        mockDataAccess.services.postgrestClient = null;
        expect((await call('getBrandContextTextForOrg')).status).to.equal(503);
        expect((await call('saveBrandContextTextForOrg', { data: save })).status).to.equal(503);
        expect((await call('dismissBrandContextSuggestionForOrg', { data: dismiss })).status).to.equal(503);
      });

      describe('section edit stamps', () => {
        let upsert;
        const callAsPerson = (handler, data) => brandsController[handler]({
          ...context,
          params: DEFAULT_PARAMS,
          data,
          dataAccess: mockDataAccess,
          attributes: { authInfo: personAuthInfo() },
        });

        beforeEach(() => {
          upsert = sandbox.stub().resolves({ error: null });
          mockDataAccess.services.postgrestClient = clientEditing({
            before: TEXT_ROW, after: SAVED_ROW, upsert,
          });
        });

        it('stamps brandContextText when a person saves the text', async () => {
          expect((await callAsPerson('saveBrandContextTextForOrg', save)).status).to.equal(200);
          expect(sectionEditRows(upsert)).to.deep.equal([['brandContextText', 'editor@example.com']]);
        });

        it('does not stamp a stale save', async () => {
          rpc.resolves(savedWith('conflict'));
          expect((await callAsPerson('saveBrandContextTextForOrg', save)).status).to.equal(409);
          expect(upsert).not.to.have.been.called;
        });

        it('does not stamp when a person dismisses the suggestion', async () => {
          rpc.resolves({ data: [{ matched: true, changed: true, reviewed_at: 'r' }], error: null });
          expect((await callAsPerson('dismissBrandContextSuggestionForOrg', dismiss)).status).to.equal(200);
          expect(upsert).not.to.have.been.called;
        });
      });

      describe('read-back client', () => {
        let writerClient;
        let MockedController;
        const callMocked = (handler, data) => MockedController(
          context,
          loggerStub,
          mockEnv,
        )[handler]({
          ...context, params: DEFAULT_PARAMS, data, dataAccess: mockDataAccess,
        });

        before(async () => {
          ({ default: MockedController } = await esmock('../../src/controllers/brands.js', {
            '../../src/support/data-access.js': {
              createWriterPostgrestClient: (...args) => {
                if (!writerClient) {
                  throw new Error('Writer-consistent PostgREST routing is unsupported');
                }
                return writerClient(...args);
              },
            },
          }));
        });

        beforeEach(() => {
          writerClient = null;
        });

        it('reads the saved text from the writer when the reader lags', async () => {
          mockDataAccess.services.postgrestClient = postgrestWith({ details: TEXT_ROW });
          const writer = postgrestWith({ details: SAVED_ROW });
          writerClient = () => writer;

          const response = await callMocked('saveBrandContextTextForOrg', save);

          expect(response.status).to.equal(200);
          expect((await response.json()).approved.text).to.equal('New text');
          expect(writer.from).to.have.been.calledWith('brands');
        });

        it('reads from the primary client and warns when no writer client is available', async () => {
          mockDataAccess.services.postgrestClient = postgrestWith({ details: SAVED_ROW });
          rpc.resolves({ data: [{ matched: true, changed: true }], error: null });

          const response = await callMocked('dismissBrandContextSuggestionForOrg', dismiss);

          expect(response.status).to.equal(200);
          expect((await response.json()).reviewedFingerprint).to.equal('fp-1');
          expect(loggerStub.warn).to.have.been.calledWithMatch('writer-consistent read unavailable, reading brand context text');
        });
      });
    });
  });

  describe('getBrandContextForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const CONTEXT_ROW = {
      brand_id: BRAND_UUID,
      organization_id: ORGANIZATION_ID,
      company_name: 'Lovesac',
      company_website: 'https://www.lovesac.com',
      identity: {},
      focus_areas: [],
      field_provenance: {},
      references: [],
      status: 'active',
      brand: { business_goals: 'Win in the modular sofas market' },
    };

    // from('brands') → resolveBrandUuid; from('brand_context') → getBrandContext.
    let contextEqCalls;
    const postgrestWith = (contextRow) => ({
      from: sandbox.stub().callsFake((table) => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().callsFake(function eq(col, val) {
          if (table === 'brand_context') {
            contextEqCalls.push([col, val]);
          }
          return this;
        }),
        is: sandbox.stub().returnsThis(),
        neq: sandbox.stub().returnsThis(),
        order: sandbox.stub().returnsThis(),
        ilike: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({
          data: table === 'brand_context' ? contextRow : { id: BRAND_UUID },
          error: null,
        }),
      })),
    });

    beforeEach(() => {
      contextEqCalls = [];
    });

    it('returns 200 with the brand-context DTO', async () => {
      mockDataAccess.services.postgrestClient = postgrestWith(CONTEXT_ROW);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.companyName).to.equal('Lovesac');
      // Canonical goals surfaced from the embedded brands.business_goals.
      expect(body.businessGoals).to.equal('Win in the modular sofas market');
      expect(body.businessGoalsSource).to.equal('customer');
      expect(body).to.not.have.property('focusAreas');
      expect(body).to.not.have.property('extended');
      // The record read is org-scoped as well as brand-scoped.
      expect(contextEqCalls).to.deep.include(['organization_id', ORGANIZATION_ID]);
      expect(contextEqCalls).to.deep.include(['brand_id', BRAND_UUID]);
    });

    it('returns 404 when the brand has no context record', async () => {
      mockDataAccess.services.postgrestClient = postgrestWith(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.getBrandContextForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when the brand cannot be resolved', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 400 for a bad organization id or a missing brand id', async () => {
      const call = (params) => brandsController.getBrandContextForOrg({
        ...context, params, dataAccess: mockDataAccess,
      });
      expect((await call({ spaceCatId: 'not-a-uuid', brandId: BRAND_UUID })).status).to.equal(400);
      expect((await call({ spaceCatId: ORGANIZATION_ID })).status).to.equal(400);
    });

    it('returns 404 when the organization does not exist', async () => {
      mockDataAccess.Organization.findById = sinon.stub().resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when the user lacks access to the organization', async () => {
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.getBrandContextForOrg({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when the context read fails', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves(table === 'brand_context'
            ? { data: null, error: { message: 'boom' } }
            : { data: { id: BRAND_UUID }, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandContextForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('brand documents handlers', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const PREFIX = `brand_documents/org_${ORGANIZATION_ID}/brand_${BRAND_UUID}/`;

    function Cmd(input) {
      this.input = input;
    }

    let send;
    const s3With = () => ({
      s3Client: { send },
      s3Bucket: 'test-bucket',
      ListObjectsV2Command: Cmd,
      GetObjectCommand: Cmd,
      PutObjectCommand: Cmd,
    });

    const postgrestWithBrand = (brandRow) => ({
      from: sandbox.stub().callsFake(() => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({ data: brandRow, error: null }),
      })),
    });

    const call = (handler, params, extra = {}) => brandsController[handler]({
      ...context,
      params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, ...params },
      dataAccess: mockDataAccess,
      s3: s3With(),
      env: {},
      ...extra,
    });

    beforeEach(() => {
      send = sandbox.stub();
      mockDataAccess.services.postgrestClient = postgrestWithBrand({
        id: BRAND_UUID, name: 'Lovesac', site_id: null, status: 'active',
      });
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('lists the brand documents from its S3 prefix', async () => {
      send.resolves({
        Contents: [
          { Key: `${PREFIX}goals.md`, LastModified: new Date('2026-10-14T10:00:00Z') },
          { Key: `${PREFIX}audience.md` },
        ],
      });

      const response = await call('listBrandDocumentsForOrg', {});

      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({
        documents: [
          { name: 'goals', updatedAt: '2026-10-14T10:00:00.000Z' },
          { name: 'audience', updatedAt: null },
        ],
      });
      expect(send.firstCall.args[0].input).to.deep.equal({ Bucket: 'test-bucket', Prefix: PREFIX });
    });

    it('returns a document with its content and last writer', async () => {
      send.resolves({
        Body: { transformToString: sandbox.stub().resolves('# Goals') },
        LastModified: new Date('2026-10-14T10:00:00Z'),
        Metadata: { 'updated-by': 'user@AdobeID' },
      });

      const response = await call('getBrandDocumentForOrg', { name: 'goals' });

      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({
        name: 'goals',
        content: '# Goals',
        updatedAt: '2026-10-14T10:00:00.000Z',
        updatedBy: 'user@AdobeID',
      });
      expect(send.firstCall.args[0].input.Key).to.equal(`${PREFIX}goals.md`);
    });

    it('returns 404 when the document has never been written', async () => {
      send.rejects(Object.assign(new Error('missing'), { name: 'NoSuchKey' }));

      const response = await call('getBrandDocumentForOrg', { name: 'goals' });

      expect(response.status).to.equal(404);
    });

    it('creates or replaces a document, stamping the caller', async () => {
      send.resolves({});

      const response = await call('putBrandDocumentForOrg', { name: 'goals' }, {
        data: { content: '# Goals' },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'admin' }])
            .withProfile({ is_admin: true, user_id: 'user@AdobeID' })
            .withAuthenticated(true),
        },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.include({ name: 'goals', content: '# Goals', updatedBy: 'user@AdobeID' });
      expect(send.firstCall.args[0].input).to.deep.equal({
        Bucket: 'test-bucket',
        Key: `${PREFIX}goals.md`,
        Body: '# Goals',
        ContentType: 'text/markdown; charset=utf-8',
        Metadata: { 'updated-by': 'user@AdobeID' },
        ServerSideEncryption: 'AES256',
      });
    });

    it('returns 400 when the content is not a string', async () => {
      const response = await call('putBrandDocumentForOrg', { name: 'goals' }, { data: {} });

      expect(response.status).to.equal(400);
      expect(send).to.not.have.been.called;
    });

    it('returns 400 for invalid ids or document names', async () => {
      const bad = [
        { spaceCatId: 'not-a-uuid' },
        { brandId: 'Lovesac' },
        { name: '../secrets' },
        { name: 'Goals' },
      ];
      for (const params of bad) {
        // eslint-disable-next-line no-await-in-loop
        expect((await call('getBrandDocumentForOrg', { name: 'goals', ...params })).status)
          .to.equal(400);
      }
    });

    it('returns 404 when the brand is missing or soft-deleted', async () => {
      mockDataAccess.services.postgrestClient = postgrestWithBrand(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);
      expect((await call('listBrandDocumentsForOrg', {})).status).to.equal(404);

      mockDataAccess.services.postgrestClient = postgrestWithBrand({
        id: BRAND_UUID, name: 'Lovesac (deleted)', status: 'deleted',
      });
      brandsController = BrandsController(context, loggerStub, mockEnv);
      expect((await call('listBrandDocumentsForOrg', {})).status).to.equal(404);
      expect(send).to.not.have.been.called;
    });

    it('returns 404 when the organization does not exist', async () => {
      mockDataAccess.Organization.findById = sinon.stub().resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await call('listBrandDocumentsForOrg', {})).status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await call('listBrandDocumentsForOrg', {})).status).to.equal(503);
    });

    it('returns 403 when the user lacks access to the organization', async () => {
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.putBrandDocumentForOrg({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, name: 'goals' },
        dataAccess: mockDataAccess,
        data: { content: '# Goals' },
        s3: s3With(),
      });
      expect(response.status).to.equal(403);
      expect(send).to.not.have.been.called;
    });

    describe('brand lookup on the writer', () => {
      let createWriter;
      let WriterController;
      before(async () => {
        ({ default: WriterController } = await esmock('../../src/controllers/brands.js', {
          '../../src/support/data-access.js': {
            createWriterPostgrestClient: (...args) => createWriter(...args),
          },
        }));
      });

      it('finds a brand the reader does not have yet on the writer', async () => {
        const writer = postgrestWithBrand({
          id: BRAND_UUID, name: 'Lovesac', site_id: null, status: 'active',
        });
        createWriter = () => writer;
        mockDataAccess.services.postgrestClient = postgrestWithBrand(null);
        brandsController = WriterController(context, loggerStub, mockEnv);
        send.resolves({});

        const response = await call('putBrandDocumentForOrg', { name: 'brand' }, {
          data: { content: '# Lovesac' },
        });

        expect(response.status).to.equal(200);
        expect(send.firstCall.args[0].input.Key).to.equal(`${PREFIX}brand.md`);
      });

      it('returns 503 without reading the reader or S3 when no writer client can be built', async () => {
        ({ createWriterPostgrestClient: createWriter } = await import('../../src/support/data-access.js'));
        const reader = mockDataAccess.services.postgrestClient;
        brandsController = WriterController(context, loggerStub, mockEnv);

        // `call` passes `env: {}`, so the real factory has no POSTGREST_URL to route to.
        const response = await call('putBrandDocumentForOrg', { name: 'brand' }, {
          data: { content: '# Lovesac' },
        });

        expect(response.status).to.equal(503);
        expect((await response.json()).code).to.equal('shared_site_admission_unavailable');
        expect(reader.from).to.not.have.been.called;
        expect(send).to.not.have.been.called;
      });
    });

    it('returns 500 when S3 fails', async () => {
      send.rejects(new Error('AccessDenied'));

      expect((await call('listBrandDocumentsForOrg', {})).status).to.equal(500);
      expect((await call('getBrandDocumentForOrg', { name: 'goals' })).status).to.equal(500);
      expect((await call('putBrandDocumentForOrg', { name: 'goals' }, {
        data: { content: '# Goals' },
      })).status).to.equal(500);
    });
  });
  describe('knowledge base handlers (LLMO-10196)', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const FLAG_ON = [{ brand_id: null, flag_value: true }];

    let tables;
    let rpc;
    let queried;

    // Chainable PostgREST fake: every builder call returns the chain, awaiting it (or
    // maybeSingle) resolves the table's canned result.
    const fakePostgrest = () => ({
      rpc,
      from: (table) => {
        queried.push(table);
        const result = () => Promise.resolve(tables[table] ?? { data: null, error: null });
        const chain = new Proxy({}, {
          get(_, prop) {
            if (prop === 'then') {
              return (resolve, reject) => result().then(resolve, reject);
            }
            if (prop === 'maybeSingle' || prop === 'single') {
              return result;
            }
            return () => chain;
          },
        });
        return chain;
      },
    });

    const rpcRow = (overrides = {}) => ({
      id: 'k1',
      domain: 'who.int',
      source: 'customer',
      status: 'active',
      urls: [],
      urls_updated_at: null,
      reasoning: null,
      created_at: '2026-11-19T10:00:00Z',
      updated_at: '2026-11-19T10:00:00Z',
      changed: true,
      ...overrides,
    });

    const call = (handler, params = {}, extra = {}) => brandsController[handler]({
      ...context,
      params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, ...params },
      dataAccess: mockDataAccess,
      ...extra,
    });

    beforeEach(() => {
      queried = [];
      rpc = sandbox.stub().resolves({ data: rpcRow(), error: null });
      tables = {
        brands: { data: { id: BRAND_UUID, name: 'Lovesac', status: 'active' }, error: null },
        feature_flags: { data: FLAG_ON, error: null },
        brand_context_knowledge_base_domains: {
          data: [
            rpcRow({
              domain: 'who.int', source: 'ai_generated', urls: ['https://who.int/a'],
            }),
            rpcRow({ id: 'k2', domain: 'example.org' }),
          ],
          error: null,
        },
      };
      mockDataAccess.services.postgrestClient = fakePostgrest();
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns the active domains with readiness and the limit', async () => {
      const response = await call('getKnowledgeBaseDomainsForOrg');

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.include({ ready: true, limit: 100, customerCount: 1 });
      expect(body).to.not.have.property('initializedAt');
      expect(body).to.not.have.property('allow');
      expect(body.domains.map((d) => d.domain)).to.deep.equal(['who.int', 'example.org']);
      expect(body.domains[0].urls).to.deep.equal(['https://who.int/a']);
      expect(body.domains[0]).to.not.have.property('list');
    });

    it('reports not ready while the brand has no rows', async () => {
      tables.brand_context_knowledge_base_domains = { data: [], error: null };

      const body = await (await call('getKnowledgeBaseDomainsForOrg')).json();

      expect(body).to.deep.equal({
        ready: false, limit: 100, customerCount: 0, domains: [],
      });
    });

    it('reads the lists with the writer client, also without consistency=strong', async () => {
      const writer = fakePostgrest();
      const writerFrom = sinon.spy(writer, 'from');
      const factory = sinon.stub().returns(writer);
      const { default: Controller } = await esmock('../../src/controllers/brands.js', {
        '../../src/support/data-access.js': { createWriterPostgrestClient: factory },
      });
      queried = [];

      const response = await Controller(context, loggerStub, mockEnv)
        .getKnowledgeBaseDomainsForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          dataAccess: mockDataAccess,
          data: {},
        });

      expect(response.status).to.equal(200);
      expect(factory).to.have.been.calledOnce;
      expect(writerFrom).to.have.been.calledWith('brand_context_knowledge_base_domains');
      expect(writerFrom).to.not.have.been.calledWith('brands');
    });

    it('returns 503 knowledge_base_unavailable when there is no writer client', async () => {
      const factory = sinon.stub().throws(Object.assign(new Error('no writer'), { status: 503 }));
      const { default: Controller } = await esmock('../../src/controllers/brands.js', {
        '../../src/support/data-access.js': { createWriterPostgrestClient: factory },
      });

      const response = await Controller(context, loggerStub, mockEnv)
        .getKnowledgeBaseDomainsForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          dataAccess: mockDataAccess,
        });

      expect(response.status).to.equal(503);
      expect(await response.json()).to.include({ code: 'knowledge_base_unavailable', retryable: false });
      expect(queried).to.not.include('brand_context_knowledge_base_domains');
    });

    it('returns 404 with a code when the flag is off, before reading the lists', async () => {
      tables.feature_flags = { data: [], error: null };

      for (const [handler, params, data] of [
        ['getKnowledgeBaseDomainsForOrg', {}, undefined],
        ['addKnowledgeBaseDomainForOrg', {}, { domain: 'who.int' }],
        ['removeKnowledgeBaseDomainForOrg', { domain: 'who.int' }, undefined],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call(handler, params, { data });
        expect(response.status).to.equal(404);
        // eslint-disable-next-line no-await-in-loop
        expect(await response.json()).to.include({ code: 'knowledge_base_disabled' });
      }
      expect(queried).to.not.include('brand_context_knowledge_base_domains');
      expect(rpc).to.not.have.been.called;
    });

    it('honours a brand override that turns the flag off for one brand', async () => {
      tables.feature_flags = {
        data: [...FLAG_ON, { brand_id: BRAND_UUID, flag_value: false }],
        error: null,
      };

      expect((await call('getKnowledgeBaseDomainsForOrg')).status).to.equal(404);
    });

    it('returns 400 for invalid ids', async () => {
      expect((await call('getKnowledgeBaseDomainsForOrg', { spaceCatId: 'nope' })).status).to.equal(400);
      expect((await call('getKnowledgeBaseDomainsForOrg', { brandId: 'Lovesac' })).status).to.equal(400);
    });

    it('returns 404 when the organization does not exist', async () => {
      mockDataAccess.Organization.findById = sinon.stub().resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await call('getKnowledgeBaseDomainsForOrg')).status).to.equal(404);
    });

    it('returns 404 when the brand is missing or soft-deleted', async () => {
      // A brand of another organization is missing here: the lookup filters by organization.
      tables.brands = { data: null, error: null };
      expect((await call('getKnowledgeBaseDomainsForOrg')).status).to.equal(404);
      expect(queried).to.not.include('brand_context_knowledge_base_domains');

      tables.brands = { data: { id: BRAND_UUID, name: 'x (deleted)', status: 'deleted' }, error: null };
      expect((await call('removeKnowledgeBaseDomainForOrg', { domain: 'who.int' })).status).to.equal(404);
      expect(rpc).to.not.have.been.called;
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await call('getKnowledgeBaseDomainsForOrg')).status).to.equal(503);
    });

    it('returns 403 when the user has no access to the organization', async () => {
      sandbox.stub(AccessControlUtil.prototype, 'hasAccess').resolves(false);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      expect((await call('getKnowledgeBaseDomainsForOrg')).status).to.equal(403);
      expect(queried).to.not.include('brands');
    });

    it('returns 403 for an org member without LLMO product access', async () => {
      sandbox.stub(AccessControlUtil.prototype, 'hasAdminReadAccess').returns(false);
      sandbox.stub(AccessControlUtil.prototype, 'hasAccess').callsFake(
        async (_org, _sub, product) => {
          if (product === 'LLMO') {
            throw Object.assign(new Error('no LLMO'), { name: 'UnauthorizedProductError' });
          }
          return true;
        },
      );
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await call('getKnowledgeBaseDomainsForOrg');

      expect(response.status).to.equal(403);
      expect((await response.json()).message).to.match(/LLMO product access/);
    });

    it('adds a domain: 201 when the row changed, 200 when it was already there', async () => {
      const response = await call('addKnowledgeBaseDomainForOrg', {}, {
        data: { domain: 'HTTPS://www.WHO.int/news' },
      });

      expect(response.status).to.equal(201);
      expect(await response.json()).to.include({ domain: 'who.int', changed: true });
      expect(rpc).to.have.been.calledOnceWith('wrpc_set_knowledge_base_domain', {
        p_organization_id: ORGANIZATION_ID,
        p_brand_id: BRAND_UUID,
        p_domain: 'who.int',
        p_action: 'add',
        p_max_customer_domains: 100,
        p_updated_by: 'system',
      });

      rpc.resolves({ data: rpcRow({ changed: false }), error: null });
      expect((await call('addKnowledgeBaseDomainForOrg', {}, {
        data: { domain: 'who.int' },
      })).status).to.equal(200);
    });

    it('stamps the caller IMS user id, else the email, as the writer', async () => {
      await call('addKnowledgeBaseDomainForOrg', {}, {
        data: { domain: 'who.int' },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'admin' }])
            .withProfile({ is_admin: true, email: 'editor@example.com' })
            .withAuthenticated(true),
        },
      });

      expect(rpc.firstCall.args[1].p_updated_by).to.equal('editor@example.com');

      await call('addKnowledgeBaseDomainForOrg', {}, {
        data: { domain: 'who.int' },
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'admin' }])
            .withProfile({ is_admin: true, user_id: 'ims-user@AdobeID', email: 'editor@example.com' })
            .withAuthenticated(true),
        },
      });

      expect(rpc.secondCall.args[1].p_updated_by).to.equal('ims-user@AdobeID');
    });

    it('returns 500 when the flag read fails, before reading the lists', async () => {
      tables.feature_flags = { data: null, error: { message: 'flags down' } };

      expect((await call('getKnowledgeBaseDomainsForOrg')).status).to.equal(500);
      expect((await call('addKnowledgeBaseDomainForOrg', {}, {
        data: { domain: 'who.int' },
      })).status).to.equal(500);
      expect(queried).to.not.include('brand_context_knowledge_base_domains');
      expect(rpc).to.not.have.been.called;
    });

    it('rejects an invalid domain without calling the RPC', async () => {
      const cases = [
        [{}, 400, 'knowledge_base_domain_invalid'],
        [{ domain: 'not a domain' }, 422, 'knowledge_base_domain_invalid'],
        [{ domain: 42 }, 400, 'knowledge_base_domain_invalid'],
      ];
      for (const [data, status, code] of cases) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call('addKnowledgeBaseDomainForOrg', {}, { data });
        expect(response.status, JSON.stringify(data)).to.equal(status);
        if (code) {
          // eslint-disable-next-line no-await-in-loop
          expect((await response.json()).code).to.equal(code);
        }
      }
      expect(rpc).to.not.have.been.called;
    });

    it('removes a domain named in the path, decoding it, and answers 204', async () => {
      const response = await call('removeKnowledgeBaseDomainForOrg', { domain: 'WHO%2Eint' });

      expect(response.status).to.equal(204);
      expect(rpc.firstCall.args[1]).to.include({ p_domain: 'who.int', p_action: 'delete' });
      expect(rpc.firstCall.args[1]).to.not.have.property('p_rejected');
    });

    it('returns 400 when the path domain is not valid percent-encoding', async () => {
      const response = await call('removeKnowledgeBaseDomainForOrg', { domain: '%E0%A4%A' });

      expect(response.status).to.equal(400);
      expect(rpc).to.not.have.been.called;
    });

    it('returns 403 and writes nothing when the capability is missing', async () => {
      const capability = sandbox.stub(AccessControlUtil.prototype, 'hasOrgCapability')
        .resolves({ allowed: false, reason: 'missing', capability: 'llmo/can_configure' });
      brandsController = BrandsController(context, loggerStub, mockEnv);

      for (const [handler, params, data] of [
        ['addKnowledgeBaseDomainForOrg', {}, { domain: 'who.int' }],
        // Authorization runs first: an invalid body still gets 403, not 400/422.
        ['addKnowledgeBaseDomainForOrg', {}, { domain: 'not a domain' }],
        ['removeKnowledgeBaseDomainForOrg', { domain: 'who.int' }, undefined],
      ]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await call(handler, params, { data });
        expect(response.status).to.equal(403);
        // eslint-disable-next-line no-await-in-loop
        expect((await response.json()).message).to.equal('Missing required capability: llmo/can_configure');
      }
      expect(capability).to.have.been.calledWithMatch(
        sinon.match.any,
        'llmo/can_configure',
        { brandUuid: BRAND_UUID, legacy: 'llmo-admin' },
      );
      expect(rpc).to.not.have.been.called;
    });

    it('maps the database errors to API errors with a code', async () => {
      const cases = [
        ['55000', 409, 'knowledge_base_not_ready', undefined],
        ['54000', 422, 'knowledge_base_domain_limit_reached', undefined],
        ['P0002', 404, 'knowledge_base_domain_not_found', undefined],
        ['55P03', 503, 'knowledge_base_busy', true],
        ['PGRST202', 503, 'knowledge_base_unavailable', false],
      ];
      for (const [dbCode, status, code, retryable] of cases) {
        rpc.resolves({ data: null, error: { code: dbCode, message: 'db says no' } });
        // eslint-disable-next-line no-await-in-loop
        const response = await call('addKnowledgeBaseDomainForOrg', {}, {
          data: { domain: 'who.int' },
        });
        expect(response.status, dbCode).to.equal(status);
        // eslint-disable-next-line no-await-in-loop
        const body = await response.json();
        expect(body.code, dbCode).to.equal(code);
        expect(body.retryable, dbCode).to.equal(retryable);
      }
      expect(loggerStub.warn).to.have.been.calledWithMatch(/^Error adding a domain to the knowledge base/);
    });

    it('returns 500 and logs an error for an unexpected failure', async () => {
      rpc.resolves({ data: null, error: { code: 'XX000', message: 'boom' } });
      expect((await call('addKnowledgeBaseDomainForOrg', {}, {
        data: { domain: 'who.int' },
      })).status).to.equal(500);

      rpc.rejects(new Error('network'));
      expect((await call('removeKnowledgeBaseDomainForOrg', { domain: 'who.int' })).status).to.equal(500);

      tables.brand_context_knowledge_base_domains = { data: null, error: { message: 'read failed' } };
      expect((await call('getKnowledgeBaseDomainsForOrg')).status).to.equal(500);
      expect(loggerStub.error).to.have.been.calledWithMatch(/^Error reading knowledge base/);
    });
  });

  describe('review-candidate status handlers (LLMO-7617)', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const CASES = [
      {
        handler: 'setBrandSocialStatusForOrg',
        section: 'socialAccounts',
        table: 'brand_social_accounts',
        body: { url: 'https://x.com/lovesac' },
        row: {
          url: 'https://x.com/lovesac', regions: ['US'], source: 'discovered', status: 'active',
        },
        expected: {
          url: 'https://x.com/lovesac', regions: ['US'], source: 'discovered', status: 'active',
        },
      },
      {
        handler: 'setBrandUrlStatusForOrg',
        section: 'urls',
        table: 'brand_urls',
        body: { url: 'https://sactionals.com/' },
        row: { url: 'https://sactionals.com/', source: 'discovered', status: 'ignored' },
        expected: { value: 'https://sactionals.com/', source: 'discovered', status: 'ignored' },
      },
      {
        handler: 'setBrandCompetitorStatusForOrg',
        section: 'competitors',
        table: 'competitors',
        body: { name: 'La-Z-Boy' },
        row: {
          name: 'La-Z-Boy', url: 'https://la-z-boy.example', aliases: [], regions: [], source: 'ai_generated', status: 'active',
        },
        expected: {
          name: 'La-Z-Boy', url: 'https://la-z-boy.example', aliases: [], regions: [], source: 'ai_generated', status: 'active',
        },
      },
      {
        handler: 'setBrandAssociatedBrandStatusForOrg',
        section: 'relatedBrands',
        table: 'brand_associated_brands',
        body: { name: 'StealthTech' },
        row: {
          name: 'StealthTech', url: null, regions: [], source: 'ai_generated', status: 'active',
        },
        expected: {
          name: 'StealthTech', url: null, regions: [], source: 'ai_generated', status: 'active',
        },
      },
    ];

    // from('brands') → resolveBrandUuid; from(<candidate table>) → the status UPDATE.
    const clientFor = ({
      table, brand = { id: BRAND_UUID }, candidate = { data: null, error: null },
      candidateUpdate, calls,
    }) => ({
      from: sandbox.stub().callsFake((from) => {
        const chain = {
          select: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          update: sandbox.stub().callsFake((patch) => {
            calls?.update.push(patch);
            if (candidateUpdate !== undefined) {
              chain.maybeSingle.resolves(candidateUpdate);
            }
            return chain;
          }),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().callsFake((col, val) => {
            if (from === table) {
              calls?.neq.push([col, val]);
            }
            return chain;
          }),
          in: sandbox.stub().callsFake((col, vals) => {
            if (from === table) {
              calls?.in.push([col, vals]);
            }
            return chain;
          }),
          maybeSingle: sandbox.stub().resolves(
            from === table
              ? {
                ...candidate,
                data: candidate.data && Object.hasOwn(candidate.data, 'regions')
                  ? {
                    ...candidate.data,
                    brand: { semrush_sub_workspace_id: brand.semrush_sub_workspace_id ?? null },
                  } : candidate.data,
              } : { data: brand, error: null },
          ),
        };
        return chain;
      }),
    });

    CASES.forEach(({
      handler, section, table, body, row, expected,
    }) => {
      describe(handler, () => {
        const call = (overrides = {}) => brandsController[handler]({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { ...body, status: 'active' },
          dataAccess: mockDataAccess,
          ...overrides,
        });

        beforeEach(() => {
          mockDataAccess.services.postgrestClient = clientFor({ table });
          brandsController = BrandsController(context, loggerStub, mockEnv);
        });

        it('returns 200 with the updated candidate, scoped away from customer rows', async () => {
          const calls = { update: [], neq: [], in: [] };
          mockDataAccess.services.postgrestClient = clientFor({
            table, candidate: { data: row, error: null }, calls,
          });
          brandsController = BrandsController(context, loggerStub, mockEnv);

          const response = await call({ data: { ...body, status: row.status } });
          expect(response.status).to.equal(200);
          expect(await response.json()).to.deep.equal(expected);
          expect(calls.update[0]).to.include({ status: row.status });
          expect(calls.neq).to.deep.include(['source', 'customer']);
          // Soft-deleted / expired rows are never revived by a review decision.
          expect(calls.in).to.deep.include(['status', ['pending', 'active', 'ignored']]);
        });

        [
          ['stamps', 'pending', [[section, 'editor@example.com']]],
          ['does not stamp', 'active', []],
        ].forEach(([verb, before, stamped]) => {
          it(`${verb} ${section} when a person approves a ${before} candidate`, async () => {
            const upsert = sandbox.stub().resolves({ error: null });
            mockDataAccess.services.postgrestClient = withSectionEdits(clientFor({
              table,
              candidate: { data: { ...row, status: before }, error: null },
              candidateUpdate: { data: { ...row, status: 'active' }, error: null },
            }), upsert);
            brandsController = BrandsController(context, loggerStub, mockEnv);

            const response = await call({ attributes: { authInfo: personAuthInfo() } });
            expect(response.status).to.equal(200);
            expect(sectionEditRows(upsert)).to.deep.equal(stamped);
          });
        });

        it('returns 404 when the entry is not a review candidate on the brand', async () => {
          const response = await call();
          expect(response.status).to.equal(404);
          expect(response.headers.get('x-error')).to.include('candidate not found');
        });

        if (table === 'competitors') {
          it('returns 409 with the stale-write code when approval loses its guarded write', async () => {
            mockDataAccess.services.postgrestClient = clientFor({
              table,
              candidate: {
                data: {
                  ...row, id: 'rival-id', status: 'pending', updated_at: '2026-10-16T08:00:00Z',
                },
                error: null,
              },
              candidateUpdate: { data: null, error: null },
            });
            brandsController = BrandsController(context, loggerStub, mockEnv);

            const response = await call();
            expect(response.status).to.equal(409);
            expect(await response.json()).to.include({ code: 'brand_stale_write' });
          });
        }

        it('returns 400 for missing params, a bad org id, a missing brand id or key', async () => {
          expect((await call({ params: undefined })).status).to.equal(400);
          expect((await call({ params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID } })).status)
            .to.equal(400);
          expect((await call({ params: { spaceCatId: ORGANIZATION_ID } })).status).to.equal(400);
          expect((await call({ data: { status: 'active' } })).status).to.equal(400);
          expect((await call({ data: undefined })).status).to.equal(400);
        });

        it('returns 400 for a status other than active or ignored', async () => {
          const response = await call({ data: { ...body, status: 'pending' } });
          expect(response.status).to.equal(400);
        });

        it('returns 404 when the organization does not exist', async () => {
          mockDataAccess.Organization.findById = sinon.stub().resolves(null);
          brandsController = BrandsController(context, loggerStub, mockEnv);
          expect((await call()).status).to.equal(404);
        });

        it('returns 403 when the user lacks access to the organization', async () => {
          const unauthorizedController = BrandsController({
            dataAccess: mockDataAccess,
            pathInfo: { headers: { 'x-product': 'llmo' } },
            attributes: {
              authInfo: new AuthInfo()
                .withType('jwt')
                .withScopes([{ name: 'user' }])
                .withProfile({ is_admin: false })
                .withAuthenticated(true),
            },
          }, loggerStub, mockEnv);
          const response = await unauthorizedController[handler]({
            params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
            data: { ...body, status: 'active' },
            dataAccess: mockDataAccess,
          });
          expect(response.status).to.equal(403);
        });

        it('returns 503 when postgrestClient is unavailable', async () => {
          mockDataAccess.services.postgrestClient = null;
          brandsController = BrandsController(context, loggerStub, mockEnv);
          expect((await call()).status).to.equal(503);
        });

        it('returns 404 when the brand cannot be resolved', async () => {
          mockDataAccess.services.postgrestClient = clientFor({ table, brand: null });
          brandsController = BrandsController(context, loggerStub, mockEnv);
          const response = await call();
          expect(response.status).to.equal(404);
          expect(response.headers.get('x-error')).to.include('Brand not found');
        });

        it('returns 500 when the status update fails', async () => {
          mockDataAccess.services.postgrestClient = clientFor({
            table, candidate: { data: null, error: { message: 'boom' } },
          });
          brandsController = BrandsController(context, loggerStub, mockEnv);
          expect((await call()).status).to.equal(500);
        });
      });
    });
  });

  describe('brand-profile access (LLMO product)', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const memberAuth = (overrides = {}) => ({
      getType: () => 'jwt',
      getScopes: () => [],
      isAdmin: () => false,
      isReadOnlyAdmin: () => false,
      isS2SConsumer: () => false,
      isS2SAdmin: () => false,
      isLLMOAdministrator: () => false,
      hasOrganization: () => true,
      hasScope: () => true,
      profile: { email: 'member@test.com' },
      ...overrides,
    });
    const brandRow = {
      id: BRAND_UUID,
      name: 'Test Brand',
      status: 'active',
      origin: 'human',
      organization_id: ORGANIZATION_ID,
      updated_at: '2026-01-01T00:00:00Z',
      brand_aliases: [],
      competitors: [],
      brand_sites: [],
      brand_profile: [{
        status: 'active',
        organization_id: ORGANIZATION_ID,
        brand_tagline: 'Sit better',
        brand_tagline_label: 'Customer-Configured',
      }],
    };
    const contextRow = {
      brand_id: BRAND_UUID,
      organization_id: ORGANIZATION_ID,
      company_name: 'Acme',
      company_website: 'https://acme.example',
      identity: { brand_tagline: 'Sit better' },
      field_provenance: {},
      status: 'active',
    };
    let selects;

    beforeEach(() => {
      selects = [];
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => {
          const query = {
            select: sandbox.stub().callsFake((columns) => {
              selects.push([table, columns]);
              return query;
            }),
            eq: sandbox.stub().returnsThis(),
            not: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            ilike: sandbox.stub().returnsThis(),
            maybeSingle: sandbox.stub().resolves({
              data: table === 'brand_context' ? contextRow : brandRow,
              error: null,
            }),
            then: (resolve) => resolve({ data: [brandRow], error: null }),
          };
          return query;
        }),
      };
    });

    const controllerFor = (product, authInfo = memberAuth()) => {
      const ctx = {
        pathInfo: { headers: { 'x-product': product } },
        dataAccess: mockDataAccess,
        attributes: { authInfo },
      };
      return { ctx, controller: BrandsController(ctx, loggerStub, mockEnv) };
    };
    const call = (handler, ctx) => handler({
      ...ctx,
      params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
      invocation: {},
    });
    const profileReads = () => selects.filter(([, columns]) => columns.includes('brand_profile:brand_context('));

    it('does not return or read the profile for a member who selects another product', async () => {
      const { ctx, controller } = controllerFor('ACO');

      const one = await call(controller.getBrandForOrg, ctx);
      expect(one.status).to.equal(200);
      expect(await one.json()).to.not.have.property('brandTagline');

      const list = await call(controller.listBrandsForOrg, ctx);
      expect(list.status).to.equal(200);
      expect((await list.json()).brands[0]).to.not.have.property('brandTagline');

      expect(profileReads()).to.deep.equal([]);
    });

    it('rejects brand-context for a member who selects another product, before any read', async () => {
      const { ctx, controller } = controllerFor('ACO');

      const response = await call(controller.getBrandContextForOrg, ctx);

      expect(response.status).to.equal(403);
      expect(selects.map(([table]) => table)).to.not.include('brand_context');
    });

    it('rejects brand-context details for an S2S consumer of another tenant', async () => {
      // An S2S consumer passes the product and write gates, so only the tenant check can deny it.
      const data = { items: [{ section: 'aliases', id: BRAND_UUID, status: 'active' }] };
      const rpc = sandbox.stub().resolves({ data: null, error: null });
      mockDataAccess.services.postgrestClient.rpc = rpc;
      const foreign = controllerFor('ACO', memberAuth({
        isS2SConsumer: () => true,
        hasOrganization: () => false,
      }));

      const read = await call(foreign.controller.getBrandContextDetailsForOrg, foreign.ctx);
      const edit = await call(
        foreign.controller.updateBrandContextDetailsForOrg,
        { ...foreign.ctx, data },
      );

      expect([read.status, (await read.json()).message])
        .to.deep.equal([403, 'User does not have access to this organization']);
      expect([edit.status, (await edit.json()).message])
        .to.deep.equal([403, 'User does not have access to this organization']);
      expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
      expect(rpc).to.not.have.been.called;

      // The same credential in its own tenant gets through, so the denial above is the tenant.
      const own = controllerFor('ACO', memberAuth({ isS2SConsumer: () => true }));
      const ownRead = await call(own.controller.getBrandContextDetailsForOrg, own.ctx);
      expect(ownRead.status).to.equal(200);
    });

    it('rejects brand-context text reads, saves and dismissals without organization or LLMO access', async () => {
      const rpc = sandbox.stub().resolves({ data: null, error: null });
      mockDataAccess.services.postgrestClient.rpc = rpc;
      const save = { text: 'x', expectedApprovedAt: null };
      const dismiss = { fingerprint: 'fp-1' };
      const foreign = controllerFor('ACO', memberAuth({
        isS2SConsumer: () => true,
        hasOrganization: () => false,
      }));
      const other = controllerFor('ACO');

      const responses = await Promise.all([foreign, other].flatMap(({ controller, ctx }) => [
        call(controller.getBrandContextTextForOrg, ctx),
        call(controller.saveBrandContextTextForOrg, { ...ctx, data: save }),
        call(controller.dismissBrandContextSuggestionForOrg, { ...ctx, data: dismiss }),
      ]));

      expect(await Promise.all(responses.map(async (r) => [r.status, (await r.json()).message])))
        .to.deep.equal([
          [403, 'User does not have access to this organization'],
          [403, 'User does not have access to this organization'],
          [403, 'User does not have access to this organization'],
          [403, 'LLMO product access is required to read the brand context'],
          [403, 'LLMO product access is required to edit the brand context'],
          [403, 'LLMO product access is required to edit the brand context'],
        ]);
      expect(selects.map(([table]) => table)).to.not.include('brands');
      expect(rpc).to.not.have.been.called;
    });

    it('rejects brand-context details reads and edits for a member who selects another product', async () => {
      const { ctx, controller } = controllerFor('ACO');
      const rpc = sandbox.stub().resolves({ data: null, error: null });
      mockDataAccess.services.postgrestClient.rpc = rpc;

      const read = await call(controller.getBrandContextDetailsForOrg, ctx);
      const edit = await call(controller.updateBrandContextDetailsForOrg, {
        ...ctx, data: { items: [{ section: 'aliases', id: BRAND_UUID, status: 'active' }] },
      });

      expect([read.status, (await read.json()).message])
        .to.deep.equal([403, 'LLMO product access is required to read the brand context']);
      expect([edit.status, (await edit.json()).message])
        .to.deep.equal([403, 'LLMO product access is required to edit the brand context']);
      expect(selects.map(([table]) => table)).to.not.include('brands');
      expect(rpc).to.not.have.been.called;
    });

    it('serves the profile to an entitled member who selects LLMO', async () => {
      sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').resolves();
      const { ctx, controller } = controllerFor('LLMO');

      const one = await call(controller.getBrandForOrg, ctx);
      expect((await one.json()).brandTagline).to.deep.equal({ value: 'Sit better', source: 'customer' });
      const list = await call(controller.listBrandsForOrg, ctx);
      expect((await list.json()).brands[0].brandTagline.value).to.equal('Sit better');
      const brandContext = await call(controller.getBrandContextForOrg, ctx);
      expect(brandContext.status).to.equal(200);
    });

    it('withholds the profile from a member without an LLMO entitlement', async () => {
      const denial = Object.assign(new Error('Missing entitlement'), { name: 'EntitlementDenialError' });
      sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').rejects(denial);
      const { ctx, controller } = controllerFor('LLMO');

      const one = await call(controller.getBrandForOrg, ctx);
      expect(await one.json()).to.not.have.property('brandTagline');
      expect((await call(controller.getBrandContextForOrg, ctx)).status).to.equal(403);
      expect(profileReads()).to.deep.equal([]);
    });

    it('fails closed when the product check itself errors', async () => {
      sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').rejects(new Error('boom'));
      const { ctx, controller } = controllerFor('LLMO');

      expect((await call(controller.getBrandContextForOrg, ctx)).status).to.equal(403);
      expect(loggerStub.warn).to.have.been.calledWithMatch('could not verify LLMO access');
    });

    it('keeps serving verified admins and S2S consumers whatever product they select', async () => {
      const adminAuth = new AuthInfo()
        .withType('jwt')
        .withScopes([{ name: 'admin' }])
        .withProfile({ is_admin: true })
        .withAuthenticated(true);
      const s2sConsumer = memberAuth({ isS2SConsumer: () => true });
      const s2sAdmin = memberAuth({ isS2SAdmin: () => true });
      for (const authInfo of [adminAuth, s2sConsumer, s2sAdmin]) {
        const { ctx, controller } = controllerFor('ACO', authInfo);
        // eslint-disable-next-line no-await-in-loop
        const one = await call(controller.getBrandForOrg, ctx);
        // eslint-disable-next-line no-await-in-loop
        expect((await one.json()).brandTagline.value).to.equal('Sit better');
        // eslint-disable-next-line no-await-in-loop
        expect((await call(controller.getBrandContextForOrg, ctx)).status).to.equal(200);
      }
    });

    describe('PATCH brand-context', () => {
      let rpc;
      const patchCall = (controller, ctx) => controller.updateBrandContextForOrg({
        ...ctx,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandTagline: 'Edited' },
        invocation: {},
      });
      const touchedStorage = () => (
        mockDataAccess.services.postgrestClient.from.called || rpc.called
      );

      beforeEach(() => {
        rpc = sandbox.stub().resolves({ data: { created: false }, error: null });
        mockDataAccess.services.postgrestClient.rpc = rpc;
      });

      it('rejects a member who selects another product before any storage access', async () => {
        const { ctx, controller } = controllerFor('ACO');

        const response = await patchCall(controller, ctx);

        expect(response.status).to.equal(403);
        expect(touchedStorage()).to.equal(false);
      });

      it('rejects a member without an LLMO entitlement before any storage access', async () => {
        const denial = Object.assign(new Error('Missing entitlement'), { name: 'EntitlementDenialError' });
        sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').rejects(denial);
        const { ctx, controller } = controllerFor('LLMO');

        expect((await patchCall(controller, ctx)).status).to.equal(403);
        expect(touchedStorage()).to.equal(false);
      });

      it('fails closed when the product check itself errors', async () => {
        sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').rejects(new Error('boom'));
        const { ctx, controller } = controllerFor('LLMO');

        expect((await patchCall(controller, ctx)).status).to.equal(403);
        expect(touchedStorage()).to.equal(false);
      });

      it('rejects an entitled view-only member before the write (LLMO-8808)', async () => {
        sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').resolves();
        const { ctx, controller } = controllerFor('LLMO');

        const response = await patchCall(controller, ctx);

        expect(response.status).to.equal(403);
        expect((await response.json()).message).to.equal('Missing required capability: llmo/can_configure');
        expect(rpc).to.not.have.been.called;
        expect(loggerStub.info).to.have.been.calledWithMatch(
          sinon.match(/^\[acl\] Denied PATCH \/v2\/orgs\/:spaceCatId\/brands\/:brandId\/brand-context - /),
        );
      });

      it('lets an entitled LLMO administrator who selects LLMO edit the profile', async () => {
        sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').resolves();
        const { ctx, controller } = controllerFor('LLMO', memberAuth({ isLLMOAdministrator: () => true }));

        const response = await patchCall(controller, ctx);

        expect(response.status).to.equal(200);
        expect(rpc).to.have.been.calledOnce;
      });

      it('returns 500 and writes nothing when the brand lookup fails', async () => {
        sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').resolves();
        const { ctx, controller } = controllerFor('LLMO', memberAuth({ isLLMOAdministrator: () => true }));
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: { message: 'timeout' } }),
        }));

        const response = await patchCall(controller, ctx);

        expect(response.status).to.equal(500);
        expect(rpc).to.not.have.been.called;
      });

      it('returns 404 for a soft-deleted brand and 400 for a non-UUID brand id, without writing', async () => {
        sandbox.stub(AccessControlUtil.prototype, 'validateEntitlement').resolves();
        const { ctx, controller } = controllerFor('LLMO', memberAuth({ isLLMOAdministrator: () => true }));
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID, status: 'deleted' }, error: null }),
        }));

        expect((await patchCall(controller, ctx)).status).to.equal(404);
        const byName = await controller.updateBrandContextForOrg({
          ...ctx,
          params: { spaceCatId: ORGANIZATION_ID, brandId: 'Acme' },
          data: { brandTagline: 'Edited' },
          invocation: {},
        });
        expect(byName.status).to.equal(400);
        expect(rpc).to.not.have.been.called;
      });

      it('lets verified admins and S2S consumers edit whatever product they select', async () => {
        const adminAuth = new AuthInfo()
          .withType('jwt')
          .withScopes([{ name: 'admin' }])
          .withProfile({ is_admin: true })
          .withAuthenticated(true);
        for (const authInfo of [adminAuth, memberAuth({ isS2SConsumer: () => true })]) {
          const { ctx, controller } = controllerFor('ACO', authInfo);
          // eslint-disable-next-line no-await-in-loop
          expect((await patchCall(controller, ctx)).status).to.equal(200);
        }
        expect(rpc).to.have.been.calledTwice;
      });

      it('rejects an S2S consumer of another tenant at the organization check, before any storage access', async () => {
        // An S2S consumer passes the product and write gates whatever product it selects, so
        // only the tenant boundary can deny this caller.
        const foreignConsumer = memberAuth({
          isS2SConsumer: () => true,
          hasOrganization: () => false,
        });
        const { ctx, controller } = controllerFor('ACO', foreignConsumer);
        const writeGate = await AccessControlUtil.fromContext(ctx)
          .hasOrgCapability({ getImsOrgId: () => IMS_ORG_ID }, 'llmo/can_configure', { legacy: 'llmo-admin' });
        expect(writeGate.allowed).to.equal(true);

        const response = await patchCall(controller, ctx);

        expect(response.status).to.equal(403);
        expect((await response.json()).message).to.equal('User does not have access to this organization');
        expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
        expect(rpc).to.not.have.been.called;

        // The same credential in its own tenant is let through, so the denial above is the tenant.
        const own = controllerFor('ACO', memberAuth({ isS2SConsumer: () => true }));
        expect((await patchCall(own.controller, own.ctx)).status).to.equal(200);
        expect(rpc).to.have.been.calledOnce;
      });
    });
  });

  describe('consistency=strong brand reads', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const ROW = {
      id: BRAND_UUID,
      name: 'Test Brand',
      status: 'active',
      brand_aliases: [],
      competitors: [],
      brand_sites: [],
      aliases: [],
      template: null,
    };
    const params = { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID };
    const handlers = {
      getBrandForOrg: {},
      getBrandContextDetailsForOrg: { sections: 'aliases' },
      getBrandContextTextForOrg: {},
    };
    let writerClient;
    let MockedController;

    const recordingClient = () => {
      const queries = [];
      return {
        queries,
        from: (table) => {
          const calls = [`from(${table})`];
          queries.push(calls);
          const query = {};
          const record = (method) => (...args) => {
            calls.push(`${method}(${args.join(',')})`);
            return query;
          };
          Object.assign(query, {
            select: record('select'),
            eq: record('eq'),
            neq: record('neq'),
            not: record('not'),
            ilike: record('ilike'),
            order: record('order'),
            maybeSingle: async () => ({ data: ROW, error: null }),
            then: (resolve) => resolve({ data: [], error: null }),
          });
          return query;
        },
      };
    };

    const run = (handler, consistency) => MockedController(context, loggerStub, mockEnv)[handler]({
      ...context,
      params,
      data: { ...handlers[handler], ...(consistency === undefined ? {} : { consistency }) },
      dataAccess: mockDataAccess,
    });

    before(async () => {
      ({ default: MockedController } = await esmock('../../src/controllers/brands.js', {
        '../../src/support/data-access.js': {
          createWriterPostgrestClient: () => {
            if (!writerClient) {
              throw Object.assign(new Error('Writer-consistent PostgREST routing is unsupported'), {
                status: 503, code: 'shared_site_admission_unavailable', retryable: false,
              });
            }
            return writerClient;
          },
        },
      }));
    });

    let reader;
    beforeEach(() => {
      reader = recordingClient();
      mockDataAccess.services.postgrestClient = reader;
      writerClient = recordingClient();
    });

    Object.keys(handlers).forEach((handler) => {
      describe(handler, () => {
        it('reads through the reader without the flag', async () => {
          expect((await run(handler)).status).to.equal(200);

          expect(reader.queries).to.not.be.empty;
          expect(writerClient.queries).to.be.empty;
        });

        it('reads through the writer, not the reader, with consistency=strong, running the same queries', async () => {
          expect((await run(handler)).status).to.equal(200);
          const readerQueries = reader.queries.splice(0);

          expect((await run(handler, 'strong')).status).to.equal(200);

          expect(reader.queries).to.be.empty;
          expect(writerClient.queries).to.not.be.empty;
          expect(writerClient.queries).to.deep.equal(readerQueries);
        });

        ['weak', '', 'STRONG'].forEach((value) => {
          it(`keeps the reader for consistency=${JSON.stringify(value)}`, async () => {
            expect((await run(handler, value)).status).to.equal(200);

            expect(reader.queries).to.not.be.empty;
            expect(writerClient.queries).to.be.empty;
          });
        });

        it('answers 503 without reading the replica when no writer client is available', async () => {
          writerClient = null;

          const response = await run(handler, 'strong');

          expect(response.status).to.equal(503);
          expect(await response.json()).to.include({ code: 'shared_site_admission_unavailable', retryable: false });
          expect(reader.queries).to.be.empty;
        });
      });
    });
  });

  describe('getBrandForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              name: 'Test Brand',
              status: 'active',
              origin: 'human',
              updated_at: '2026-01-01T00:00:00Z',
              updated_by: 'user@test.com',
              brand_aliases: [],
              competitors: [],
              brand_sites: [],
            },
            error: null,
          }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 200 with the brand', async () => {
      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('lists pending review candidates only with ?include=candidates (LLMO-7617)', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              name: 'Test Brand',
              status: 'active',
              competitors: [
                {
                  name: 'Mine', url: null, aliases: [], regions: [], source: 'customer', status: 'active',
                },
                {
                  name: 'Found', url: null, aliases: [], regions: [], source: 'discovered', status: 'pending',
                },
              ],
            },
            error: null,
          }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
      const read = async (rawQueryString) => {
        const response = await brandsController.getBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          invocation: { event: { rawQueryString } },
          dataAccess: mockDataAccess,
        });
        expect(response.status).to.equal(200);
        const body = await response.json();
        return body.competitors.map((c) => c.name);
      };

      expect(await read(undefined)).to.deep.equal(['Mine']);
      expect(await read('include=other')).to.deep.equal(['Mine']);
      expect(await read('include=candidates')).to.deep.equal(['Mine', 'Found']);
      expect(await read('include=other%2C%20candidates')).to.deep.equal(['Mine', 'Found']);
    });

    it('asks storage for section edits only with ?include=sectionEdits', async () => {
      const getBrandByIdStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Test Brand' });
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/brands-storage.js': { getBrandById: getBrandByIdStub },
      });
      const controller = Mocked(context, loggerStub, mockEnv);
      const read = async (rawQueryString) => {
        const response = await controller.getBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          invocation: { event: { rawQueryString } },
          dataAccess: mockDataAccess,
        });
        expect(response.status).to.equal(200);
        return getBrandByIdStub.lastCall.args[3];
      };

      expect(await read(undefined)).to.include({
        includeSectionEdits: false,
        includeCandidates: false,
      });
      expect(await read('include=candidates')).to.include({
        includeSectionEdits: false,
        includeCandidates: true,
      });
      expect(await read('include=sectionEdits')).to.include({
        includeSectionEdits: true,
        includeCandidates: false,
      });
      expect(await read('include=candidates,sectionEdits')).to.include({
        includeSectionEdits: true,
        includeCandidates: true,
      });
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.getBrandForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when brand not found during resolve', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 404 when getBrandById returns null', async () => {
      // Stub by DEFAULT rather than by call position, so the test does not depend on how
      // many reads getBrandForOrg makes between resolveBrandUuid and getBrandById.
      const maybeSingleStub = sandbox.stub().resolves({ data: null, error: null });
      // resolveBrandUuid (first) succeeds; every later read finds nothing, so the brand
      // read returns null whatever order the intermediate best-effort calls run in.
      maybeSingleStub.onFirstCall().resolves({ data: { id: BRAND_UUID }, error: null });

      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: maybeSingleStub,
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.getBrandForOrg({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB connection lost')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.getBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('listBrandMarketsForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
    const PROJECT_ID = '66666666-1111-2222-3333-444444444444';

    function makeMarketRow({
      geoTargetId, languageCode, deletedAt = null, semrushProjectId = PROJECT_ID,
    }) {
      return {
        getGeoTargetId: () => geoTargetId,
        getLanguageCode: () => languageCode,
        getDeletedAt: () => deletedAt,
        getBrandId: () => BRAND_UUID,
        getSemrushProjectId: () => semrushProjectId,
      };
    }

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        })),
      };
      mockDataAccess.BrandSemrushProject = {
        allByBrandId: sandbox.stub().resolves([]),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    describe('projects identity projection', () => {
      const rootWorkspaceId = '11111111-1111-4111-8111-111111111111';
      const workspaceId = '22222222-2222-4222-8222-222222222222';
      const rowWorkspaceId = '33333333-3333-4333-8333-333333333333';
      const mode = sinon.stub();
      const writerFactory = sinon.stub();
      let ProjectionController;
      let inventory;
      let query;
      let request;

      before(async () => {
        ({ default: ProjectionController } = await esmock('../../src/controllers/brands.js', {
          '../../src/support/data-access.js': {
            createWriterDataAccess: writerFactory,
          },
          '../../src/support/serenity/serenity-active.js': {
            isSerenityV2ActiveForOrg: mode,
          },
        }));
      });

      beforeEach(() => {
        mode.reset();
        mode.resolves(false);
        writerFactory.reset();
        writerFactory.callsFake((ctx) => ctx.dataAccess);
        inventory = {
          data: [{
            brand_id: BRAND_UUID,
            semrush_project_id: PROJECT_ID,
            semrush_workspace_id: rowWorkspaceId,
            deleted_at: null,
          }],
          count: 1,
          error: null,
        };
        query = {
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          is: sandbox.stub().callsFake(async () => inventory),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              organization_id: ORGANIZATION_ID,
              semrush_sub_workspace_id: workspaceId,
            },
            error: null,
          }),
        };
        mockDataAccess.services.postgrestClient = { from: sandbox.stub().returns(query) };
        mockDataAccess.Organization.findById.resolves({
          getId: () => ORGANIZATION_ID,
          getSemrushWorkspaceId: () => rootWorkspaceId,
        });
        brandsController = ProjectionController(context, loggerStub, mockEnv);
        request = {
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { projection: 'projects' },
          dataAccess: mockDataAccess,
        };
      });

      it('returns the same identity schema using the current v1 binding or v2 row workspace', async () => {
        for (const serenityV2 of [false, true]) {
          mode.resolves(serenityV2);
          // eslint-disable-next-line no-await-in-loop
          const response = await brandsController.listBrandMarketsForOrg(request);
          expect(response.status).to.equal(200);
          // eslint-disable-next-line no-await-in-loop
          expect(await response.json()).to.deep.equal({
            projects: [{
              semrushProjectId: PROJECT_ID,
              semrushWorkspaceId: serenityV2 ? rowWorkspaceId : workspaceId,
            }],
          });
        }
        const modeOptions = {
          bypassCache: true, postgrestClient: mockDataAccess.services.postgrestClient,
        };
        expect(mode).to.have.been.calledWith(request, ORGANIZATION_ID, loggerStub, modeOptions);
        expect(mockDataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
      });

      it('uses one writer context for organization/root, mode, owner, v1 binding and inventory', async () => {
        const primaryClient = { from: sandbox.stub().returns(query) };
        const primaryOrganization = {
          getId: () => ORGANIZATION_ID,
          getSemrushWorkspaceId: sandbox.stub().returns(rootWorkspaceId),
        };
        const primary = {
          Organization: { findById: sandbox.stub().resolves(primaryOrganization) },
          services: { postgrestClient: primaryClient },
        };
        writerFactory.returns(primary);
        mockDataAccess.Organization.findById.rejects(new Error('stale reader must not be used'));
        mockDataAccess.services.postgrestClient.from.throws(new Error('stale reader must not be used'));
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          projects: [{ semrushProjectId: PROJECT_ID, semrushWorkspaceId: workspaceId }],
        });
        expect(writerFactory).to.have.been.calledOnceWith(request, loggerStub);
        expect(primary.Organization.findById).to.have.been.calledOnceWith(ORGANIZATION_ID);
        expect(primaryOrganization.getSemrushWorkspaceId).to.have.been.calledOnce;
        expect(primaryClient.from).to.have.been.calledWith('brands');
        expect(primaryClient.from).to.have.been.calledWith('brand_to_semrush_projects');
        expect(mode).to.have.been.calledWith(
          sinon.match.has('dataAccess', primary),
          ORGANIZATION_ID,
          loggerStub,
          { bypassCache: true, postgrestClient: primaryClient },
        );
        expect(mockDataAccess.Organization.findById).not.to.have.been.called;
        expect(mockDataAccess.services.postgrestClient.from).not.to.have.been.called;
      });

      it('fails closed without reader fallback when canonical writer routing is unavailable', async () => {
        writerFactory.throws(new ErrorWithStatusCode('Writer routing unavailable', 503));
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(503);
        expect(await response.json()).to.have.property('message', 'Writer routing unavailable');
        expect(mockDataAccess.Organization.findById).not.to.have.been.called;
        expect(mockDataAccess.services.postgrestClient.from).not.to.have.been.called;
        expect(mode).not.to.have.been.called;
      });

      it('returns confirmed empty independently of an absent v1 binding', async () => {
        inventory = { data: [], count: 0, error: null };
        query.maybeSingle.resolves({
          data: {
            id: BRAND_UUID,
            organization_id: ORGANIZATION_ID,
            semrush_sub_workspace_id: null,
          },
          error: null,
        });
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({ projects: [] });
      });

      it('treats wildcard characters in a projection brand name as literal text', async () => {
        request.params.brandId = 'Acme_100%\\Brand';
        query.maybeSingle.callsFake(async () => (
          query.ilike.calledWith('name', 'Acme\\_100\\%\\\\Brand')
            ? {
              data: { id: BRAND_UUID, organization_id: ORGANIZATION_ID }, error: null,
            }
            : { data: null, error: { code: 'PGRST116', message: 'multiple rows' } }
        ));
        mode.resolves(true);
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          projects: [{ semrushProjectId: PROJECT_ID, semrushWorkspaceId: rowWorkspaceId }],
        });
      });

      it('reports a failed projection ownership read as unavailable, not missing', async () => {
        query.maybeSingle.resolves({
          data: null,
          error: { code: '08006', message: 'connection failure' },
        });
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(503);
        expect(await response.json()).to.have.property('message', 'Brand ownership storage is unavailable');
        expect(mockDataAccess.services.postgrestClient.from).to.have.been.calledOnceWith('brands');
        expect(query.eq).to.have.been.calledWith('organization_id', ORGANIZATION_ID);
        expect(query.eq).to.have.been.calledWith('id', BRAND_UUID);
        expect(mode).not.to.have.been.called;
        expect(query.is).not.to.have.been.called;
      });

      it('preserves the default markets response for a failed ownership lookup', async () => {
        delete request.data.projection;
        query.maybeSingle.resolves({
          data: null,
          error: { code: '08006', message: 'connection failure' },
        });
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(404);
        expect(writerFactory).not.to.have.been.called;
        expect(mode).not.to.have.been.called;
        expect(mockDataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
      });

      it('returns 404 only after confirming the organization-scoped brand is absent', async () => {
        query.maybeSingle.resolves({ data: null, error: null });
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(404);
        expect(query.eq).to.have.been.calledWith('organization_id', ORGANIZATION_ID);
        expect(query.eq).to.have.been.calledWith('id', BRAND_UUID);
        expect(mode).not.to.have.been.called;
        expect(query.is).not.to.have.been.called;
      });

      it('returns 503 when the ownership query rejects', async () => {
        query.maybeSingle.rejects(new Error('connection failure'));
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(503);
        expect(await response.json()).to.have.property('message', 'Brand ownership storage is unavailable');
        expect(mode).not.to.have.been.called;
        expect(query.is).not.to.have.been.called;
      });

      it('rejects malformed or mismatched ownership acquisition before inventory discovery', async () => {
        for (const ownership of [
          { data: {}, error: null },
          { data: { id: 'invalid', organization_id: ORGANIZATION_ID }, error: null },
          { data: { id: BRAND_UUID, organization_id: rootWorkspaceId }, error: null },
          { data: { id: rootWorkspaceId, organization_id: ORGANIZATION_ID }, error: null },
          { data: null },
        ]) {
          query.maybeSingle.resolves(ownership);
          // eslint-disable-next-line no-await-in-loop
          const response = await brandsController.listBrandMarketsForOrg(request);
          expect(response.status).to.equal(503);
        }
        expect(mode).not.to.have.been.called;
        expect(query.is).not.to.have.been.called;
      });

      it('preserves organization-scoped legacy name resolution for project discovery', async () => {
        request.params.brandId = 'Fixture Brand';
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(200);
        expect(query.ilike).to.have.been.calledOnceWith('name', 'Fixture Brand');
        expect(query.eq).to.have.been.calledWith('organization_id', ORGANIZATION_ID);
      });

      ['', 'markets', ['projects'], null, 1].forEach((projection) => {
        it(`rejects a malformed or unknown projection: ${JSON.stringify(projection)}`, async () => {
          request.data.projection = projection;
          const response = await brandsController.listBrandMarketsForOrg(request);
          expect(response.status).to.equal(400);
          expect(mode).not.to.have.been.called;
          expect(writerFactory).not.to.have.been.called;
        });
      });

      it('does not interpret an unreadable mode as v1 or empty', async () => {
        mode.rejects(new ErrorWithStatusCode('Workspace model unavailable', 503));
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(503);
        expect(await response.json()).to.have.property('message', 'Workspace model unavailable');
      });

      it('distinguishes malformed live bindings from failed or truncated inventory', async () => {
        mode.resolves(true);
        inventory.data[0].semrush_workspace_id = rootWorkspaceId;
        expect((await brandsController.listBrandMarketsForOrg(request)).status).to.equal(409);
        inventory.count = 2;
        const incomplete = await brandsController.listBrandMarketsForOrg(request);
        expect(incomplete.status).to.equal(503);
        expect((await incomplete.json()).message).to.equal('Project workspace inventory is incomplete');
        inventory = { data: null, error: { message: 'unavailable' }, count: null };
        const unavailable = await brandsController.listBrandMarketsForOrg(request);
        expect(unavailable.status).to.equal(503);
        expect((await unavailable.json()).message).to.equal('Project workspace storage is unavailable');
      });

      it('does not read the mode or projection inventory for the default response', async () => {
        delete request.data.projection;
        mockDataAccess.BrandSemrushProject.allByBrandId.resolves([
          makeMarketRow({ geoTargetId: 2840, languageCode: 'en' }),
        ]);
        const response = await brandsController.listBrandMarketsForOrg(request);
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({
          markets: [{
            region: 'US', geoTargetId: 2840, languageCode: 'en', semrushProjectId: PROJECT_ID,
          }],
        });
        expect(mode).not.to.have.been.called;
        expect(writerFactory).not.to.have.been.called;
      });
    });

    it('returns 200 with the brand markets for a valid scope', async () => {
      mockDataAccess.BrandSemrushProject.allByBrandId
        .resolves([makeMarketRow({ geoTargetId: 2356, languageCode: 'en' })]);

      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        markets: [{
          region: 'IN', languageCode: 'en', geoTargetId: 2356, semrushProjectId: PROJECT_ID,
        }],
      });
      expect(mockDataAccess.BrandSemrushProject.allByBrandId).to.have.been.calledWith(BRAND_UUID);
    });

    it('returns 200 with an empty list when the brand has no market rows', async () => {
      mockDataAccess.BrandSemrushProject.allByBrandId.resolves([]);

      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({ markets: [] });
    });

    it('excludes a soft-deleted market row from markets', async () => {
      mockDataAccess.BrandSemrushProject.allByBrandId.resolves([
        makeMarketRow({ geoTargetId: 2356, languageCode: 'en' }),
        makeMarketRow({
          geoTargetId: 2276, languageCode: 'de', deletedAt: '2026-01-01T00:00:00Z',
        }),
      ]);

      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        markets: [{
          region: 'IN', languageCode: 'en', geoTargetId: 2356, semrushProjectId: PROJECT_ID,
        }],
      });
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when brand is not found during resolve', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
      expect(mockDataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.listBrandMarketsForOrg({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
      expect(mockDataAccess.services.postgrestClient.from).not.to.have.been.called;
      expect(mockDataAccess.BrandSemrushProject.allByBrandId).not.to.have.been.called;
    });

    it('returns 500 when storage throws', async () => {
      loggerStub.error.resetHistory();
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB connection lost')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listBrandMarketsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
      expect(loggerStub.error).to.have.been.called;
    });
  });

  describe('flag-aware handler failure diagnostics', () => {
    [
      'getBrandForOrg',
      'listBrandsForOrg',
      'createBrandForOrg',
      'updateBrandForOrg',
      'transitionBrandStatusForOrg',
    ].forEach((method) => {
      [
        'query-error', 'database-error', 'non-flag', 'status-less',
        'thrown-string', 'thrown-object', 'deep-stack', null, undefined,
      ].forEach((reason) => {
        it(`${method} explicitly logs bounded ${String(reason)} diagnostics`, async () => {
          const nullable = reason === null || reason === undefined;
          const statusLess = ['status-less', 'thrown-string', 'thrown-object'].includes(reason);
          const flagFailure = reason === 'query-error' || reason === 'database-error';
          const provider = Object.assign(new Error(`private_provider_${'x'.repeat(1024)}`), {
            code: 23503,
          });
          let message = 'Typed application failure';
          if (flagFailure) {
            message = 'Failed to read feature flag';
          } else if (statusLess) {
            message = 'private_PostgREST_query=https://provider.invalid/org/secret SELECT brands';
          }
          let failure;
          if (nullable) {
            failure = reason;
          } else if (reason === 'thrown-string') {
            failure = `private_thrown_string_${'s'.repeat(1024)}`;
          } else if (reason === 'thrown-object') {
            failure = { privateProvider: 'private_object_detail', query: 'SELECT secret FROM brands' };
          } else {
            failure = Object.assign(new Error(message, {
              ...(flagFailure ? { cause: { reason, error: provider, flagName: 'serenity' } } : {}),
            }), statusLess ? {} : { status: 503 });
          }
          const brandFrame = `    at ${method} (src/controllers/brands.js:1480:7)`;
          if (reason === 'deep-stack') {
            const prefix = Array.from({ length: 8 }, (_, i) => `    at driver_${i} (${'d'.repeat(80)}:1:1)`);
            const suffix = Array.from({ length: 20 }, (_, i) => `    at caller_${i} (${'c'.repeat(80)}:1:1)`);
            failure.stack = `Error: ${message}\n${[...prefix, brandFrame, ...suffix].join('\n')}`;
            expect(failure.stack.indexOf(brandFrame)).to.be.greaterThan(512 + message.length);
          }
          const originalStack = failure?.stack;
          const readScopes = sinon.stub().callsFake(async () => {
            throw failure;
          });
          const write = sinon.stub();
          const brandId = 'a1111111-1111-4111-b111-111111111111';
          mockDataAccess.services.postgrestClient.from().maybeSingle.resolves({
            data: { id: brandId }, error: null,
          });
          mockDataAccess.services.postgrestClient.from().neq = sinon.stub().returnsThis();
          const Mocked = await esmock('../../src/controllers/brands.js', {
            '../../src/support/brands-storage.js': {
              listBrands: sinon.stub().resolves([{ id: brandId, name: 'Brand' }]),
              getBrandById: sinon.stub().resolves({ id: brandId, name: 'Brand' }),
              readSerenityFlagScopes: readScopes,
              upsertBrand: write,
              updateBrand: write,
              setBrandStatus: write,
            },
            '../../src/support/serenity/serenity-active.js': {
              isSerenityActiveForOrg: sinon.stub().resolves(false),
            },
          });
          const controller = Mocked(context, loggerStub, mockEnv);
          const before = loggerStub.error.callCount;
          const response = await controller[method]({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID, brandId },
            data: { name: 'Brand', status: 'pending' },
            invocation: {},
            dataAccess: mockDataAccess,
          });
          expect(readScopes).to.have.been.calledOnce;
          expect(write).to.not.have.been.called;
          const publicMessage = nullable || statusLess ? 'Internal server error' : message;
          expect(response.status).to.equal(nullable || statusLess ? 500 : 503);
          expect(await response.json()).to.deep.equal({ message: publicMessage });
          expect(response.headers.get('x-error')).to.equal(publicMessage);
          const calls = loggerStub.error.getCalls().slice(before);
          expect(calls).to.have.lengthOf(1);
          if (reason === 'deep-stack') {
            expect(calls[0].args[1].stack).to.have.lengthOf(2048);
            expect(calls[0].args[1].stack).to.include(brandFrame);
          }
          let diagnosticMessage = nullable ? undefined : message;
          if (reason === 'thrown-object') {
            diagnosticMessage = undefined;
            expect(failure).to.deep.equal({
              privateProvider: 'private_object_detail', query: 'SELECT secret FROM brands',
            });
          } else if (reason === 'thrown-string') {
            diagnosticMessage = failure.slice(0, 512);
            expect(failure).to.have.lengthOf(1046);
          }
          expect(calls[0].args[1]).to.include({
            kind: failure === null ? 'null' : typeof failure,
            error: diagnosticMessage,
            status: nullable || statusLess ? undefined : '503',
            reason: flagFailure ? reason : undefined,
            flagName: flagFailure ? 'serenity' : undefined,
            providerCode: flagFailure ? '23503' : undefined,
          });
          expect(calls[0].args[1]).to.have.all.keys([
            'kind', 'error', 'status', 'code', 'reason', 'detail', 'providerCode', 'flagName',
            'stack', 'stackUnavailable',
          ]);
          if (flagFailure) {
            expect(calls[0].args[1].detail).to.have.lengthOf(512);
            expect(calls[0].args[1].detail).to.match(/^private_provider_/);
            expect(failure.cause.error).to.equal(provider);
          } else {
            expect(calls[0].args[1].detail).to.equal(undefined);
          }
          expect(calls[0].args[1].stackUnavailable).to.equal(undefined);
          if (nullable || reason === 'thrown-string' || reason === 'thrown-object') {
            expect(calls[0].args[1].stack).to.equal(undefined);
          } else {
            expect(calls[0].args[1].stack).to.match(/^ {4}at /);
            expect(calls[0].args[1].stack.length).to.be.at.most(2048);
            expect(failure.stack).to.equal(originalStack);
          }
          expect(provider.message).to.have.lengthOf(1041);
        });
      });
    });
  });

  describe('getBrandForOrgSite', () => {
    const SAMPLE_BRAND = {
      id: 'b1111111-1111-4111-b111-111111111111',
      name: 'Acme',
      status: 'active',
    };
    let lookupSandbox;
    let lookupFakes;
    let LookupController;

    before(async () => {
      LookupController = await esmock('../../src/controllers/brands.js', {
        '../../src/support/llmo-onboarding-mode.js': {
          resolveLlmoOnboardingMode: (...args) => lookupFakes.resolveLlmoOnboardingMode(...args),
          LLMO_ONBOARDING_MODE_V2: 'v2',
        },
        '../../src/support/brands-storage.js': Object.fromEntries([
          'listBrands', 'upsertBrand', 'updateBrand', 'deleteBrand', 'getBrandById',
          'getBrandBySite', 'getBrandsBySite',
        ].map((name) => [name, (...args) => lookupFakes[name](...args)])),
        '../../src/support/state-access-mapping-utils.js': {
          listViewableResourceIds: (...args) => lookupFakes.listViewableResourceIds(...args),
        },
      });
    });

    beforeEach(() => {
      lookupSandbox = sinon.createSandbox();
      lookupFakes = {
        resolveLlmoOnboardingMode: lookupSandbox.stub(),
        listBrands: lookupSandbox.stub().resolves([]),
        upsertBrand: lookupSandbox.stub(),
        updateBrand: lookupSandbox.stub(),
        deleteBrand: lookupSandbox.stub(),
        getBrandById: lookupSandbox.stub().resolves(null),
        getBrandBySite: lookupSandbox.stub(),
        getBrandsBySite: lookupSandbox.stub(),
        listViewableResourceIds: lookupSandbox.stub(),
      };
    });

    afterEach(() => lookupSandbox.restore());

    /**
     * Build a BrandsController instance with resolveLlmoOnboardingMode and
     * getBrandBySite mocked to controllable return values. Other helpers
     * (resolveBrandUuid, listBrands, …) come through unchanged.
     */
    async function buildController({
      mode,
      brand,
      brandError,
      brands = [],
      brandsError,
      viewable = new Set([SAMPLE_BRAND.id]),
      visibilityError,
    } = {}) {
      const resolveLlmoOnboardingModeStub = lookupFakes.resolveLlmoOnboardingMode.resolves(mode);
      const getBrandBySiteStub = brandError
        ? lookupFakes.getBrandBySite.rejects(brandError)
        : lookupFakes.getBrandBySite.resolves(brand);
      const getBrandsBySiteStub = brandsError
        ? lookupFakes.getBrandsBySite.rejects(brandsError)
        : lookupFakes.getBrandsBySite.resolves(brands);
      const viewableStub = visibilityError
        ? lookupFakes.listViewableResourceIds.rejects(visibilityError)
        : lookupFakes.listViewableResourceIds.resolves(viewable);

      return {
        controller: LookupController(context, loggerStub, mockEnv),
        resolveLlmoOnboardingModeStub,
        getBrandBySiteStub,
        getBrandsBySiteStub,
        viewableStub,
      };
    }

    const discoveryContext = (facs = false) => ({
      ...context,
      params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
      dataAccess: mockDataAccess,
      attributes: {
        ...context.attributes,
        ...(facs ? { facs: { enabled: true, product: 'LLMO', subjectId: 'user@AdobeID' } } : {}),
      },
    });

    [
      { status: 200, options: { mode: 'v2', brand: SAMPLE_BRAND } },
      { status: 404, options: { mode: 'v2' } },
      {
        status: 409,
        options: {
          mode: 'v2',
          brandError: Object.assign(new Error('Explicit brand ID required'), {
            status: 409, code: 'brand_site_ambiguous',
          }),
        },
      },
      { status: 500, options: { mode: 'v2', brandError: new Error('Storage unavailable') } },
    ].forEach(({ status, options }) => {
      it(`records privacy-safe deprecated caller usage while preserving ${status}`, async () => {
        const { controller } = await buildController(options);
        const request = discoveryContext();
        request.s2sConsumer = {
          getId: () => 'registered-consumer-id',
          getClientId: () => 'registered-client-id',
        };
        request.attributes.authInfo = {
          getType: () => 'jwt',
          getProfile: () => ({
            email: 'do-not-log@example.test',
            access_token: 'private-marker',
            client_secret: 'private-marker',
          }),
        };
        request.data = { unrelatedSecret: 'private-marker' };
        const before = loggerStub.info.callCount;
        const response = await controller.getBrandForOrgSite(request);
        expect(response.status).to.equal(status);
        const calls = loggerStub.info.getCalls().slice(before).filter(
          ({ args }) => args[0]?.event === 'deprecated-singular-route-used',
        );
        expect(calls).to.have.lengthOf(1);
        const [call] = calls;
        expect(call.args[0]).to.deep.equal({
          tag: 'site-brand-discovery',
          event: 'deprecated-singular-route-used',
          route: 'GET /v2/orgs/:spaceCatId/sites/:siteId/brand',
          authType: 'jwt',
          callerKind: 'registered-consumer',
          consumerId: 'registered-consumer-id',
          clientId: 'registered-client-id',
          status,
        });
        expect(JSON.stringify(call.args)).to.not.include('private-marker')
          .and.not.include('do-not-log@example.test').and.not.include(SAMPLE_BRAND.id);
      });
    });

    it('keeps unattributed singular callers visible without reading user profiles', async () => {
      const { controller } = await buildController({ mode: 'v2' });
      const request = discoveryContext();
      const getProfile = sinon.stub().throws(new Error('Profile must not be read for telemetry'));
      request.attributes.authInfo = { getType: () => 'ims', getProfile };
      expect((await controller.getBrandForOrgSite(request)).status).to.equal(404);
      expect(loggerStub.info).to.have.been.calledWithMatch({
        event: 'deprecated-singular-route-used',
        callerKind: 'unattributed',
        consumerId: 'unknown',
        clientId: 'unknown',
        status: 404,
      });
      expect(getProfile).to.not.have.been.called;
    });

    it('warns on telemetry failure without replacing a successful identity response', async () => {
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });
      const originalInfo = loggerStub.info;
      loggerStub.info = sinon.stub().throws(new Error('Telemetry unavailable'));
      try {
        const response = await controller.getBrandForOrgSite(discoveryContext());
        expect(response.status).to.equal(200);
        expect((await response.json()).id).to.equal(SAMPLE_BRAND.id);
        expect(loggerStub.warn).to.have.been.calledWithMatch({
          event: 'deprecated-singular-route-telemetry-failed',
        });
      } finally {
        loggerStub.info = originalInfo;
      }
    });

    it('does not serialize malformed attribution objects into usage telemetry', async () => {
      const { controller } = await buildController({ mode: 'v2' });
      const request = discoveryContext();
      request.attributes.authInfo = { getType: () => ({ access_token: 'private-marker' }) };
      request.s2sConsumer = {
        getId: () => ({ secret: 'private-marker' }), getClientId: () => ['private-marker'],
      };
      const before = loggerStub.info.callCount;
      expect((await controller.getBrandForOrgSite(request)).status).to.equal(404);
      const call = loggerStub.info.getCalls().slice(before).find(
        ({ args }) => args[0]?.event === 'deprecated-singular-route-used',
      );
      expect(call.args[0]).to.include({
        authType: 'unknown', consumerId: 'unknown', clientId: 'unknown',
      });
      expect(JSON.stringify(call.args)).to.not.include('private-marker');
    });

    it('preserves identity when both logger methods fail and surfaces a safe fallback warning', async () => {
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });
      const originalInfo = loggerStub.info;
      const originalWarn = loggerStub.warn;
      const fallback = sinon.stub(console, 'warn');
      loggerStub.info = sinon.stub().throws(new Error('private-marker'));
      loggerStub.warn = sinon.stub().throws(new Error('private-marker'));
      try {
        const response = await controller.getBrandForOrgSite(discoveryContext());
        expect(response.status).to.equal(200);
        expect((await response.json()).id).to.equal(SAMPLE_BRAND.id);
        expect(fallback).to.have.been.calledOnce;
        expect(fallback.firstCall.args[0]).to.include({
          event: 'deprecated-singular-route-telemetry-failed',
        });
        expect(JSON.stringify(fallback.firstCall.args)).to.not.include('private-marker');
      } finally {
        loggerStub.info = originalInfo;
        loggerStub.warn = originalWarn;
        fallback.restore();
      }
    });

    it('does not emit deprecated-route telemetry for plural discovery', async () => {
      const { controller } = await buildController();
      const before = loggerStub.info.callCount;
      expect((await controller.getBrandsForOrgSite(discoveryContext())).status).to.equal(200);
      expect(loggerStub.info.getCalls().slice(before).some(
        ({ args }) => args[0]?.event === 'deprecated-singular-route-used',
      )).to.equal(false);
    });

    it('returns plural empty discovery for a valid site without a v2 mode gate', async () => {
      const { controller, resolveLlmoOnboardingModeStub } = await buildController({ mode: 'v1' });
      const response = await controller.getBrandsForOrgSite(discoveryContext());
      expect(response.status).to.equal(200);
      expect(await response.json()).to.deep.equal({ brands: [] });
      expect(resolveLlmoOnboardingModeStub).to.not.have.been.called;
    });

    it('returns both primary owners with their UUIDs', async () => {
      const sibling = { ...SAMPLE_BRAND, id: 'a1111111-1111-4111-a111-111111111111', name: 'Sibling' };
      const { controller } = await buildController({ brands: [sibling, SAMPLE_BRAND] });
      const response = await controller.getBrandsForOrgSite(discoveryContext());
      expect(response.status).to.equal(200);
      expect((await response.json()).brands.map((brand) => brand.id))
        .to.deep.equal([sibling.id, SAMPLE_BRAND.id]);
    });

    it('filters plural owners using the existing per-brand visibility set', async () => {
      const { controller, viewableStub } = await buildController({
        brands: [SAMPLE_BRAND, { ...SAMPLE_BRAND, id: 'hidden-brand' }],
      });
      const response = await controller.getBrandsForOrgSite(discoveryContext(true));
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.brands.map((brand) => brand.id)).to.deep.equal([SAMPLE_BRAND.id]);
      expect(viewableStub).to.have.been.calledOnce;
      expect(viewableStub.firstCall.args[1]).to.include({ requireComplete: true });
      expect(viewableStub.firstCall.args[1].resourceIds).to.deep.equal([SAMPLE_BRAND.id, 'hidden-brand']);
    });

    ['getBrandsForOrgSite', 'getBrandForOrgSite'].forEach((method) => {
      [500, 503, 403, 409, 200].forEach((status) => {
        ['storage', 'visibility'].forEach((source) => {
          it(`${method} sanitizes unknown thrown ${status} ${source} errors`, async () => {
            const failure = Object.assign(new Error('private_status_bearing_message'), {
              status, code: 'private_status_bearing_code',
            });
            const visibility = source === 'visibility';
            const { controller, viewableStub } = await buildController({
              mode: 'v2',
              brand: SAMPLE_BRAND,
              brands: [SAMPLE_BRAND],
              ...(visibility
                ? { visibilityError: failure }
                : { brandError: failure, brandsError: failure }),
            });
            const response = await controller[method](discoveryContext(visibility));
            expect(response.status).to.equal(500);
            expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
            expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
            expect(failure.message).to.equal('private_status_bearing_message');
            expect(failure.code).to.equal('private_status_bearing_code');
            expect(failure.status).to.equal(status);
            if (visibility) {
              expect(viewableStub).to.have.been.calledOnce;
            } else {
              expect(viewableStub).to.not.have.been.called;
            }
          });
        });
      });

      ['storage', 'visibility'].forEach((source) => {
        it(`${method} rejects an ambiguity code with a non-409 ${source} status`, async () => {
          const failure = Object.assign(new Error('private_mismatched_ambiguity_message'), {
            status: 503, code: 'brand_site_ambiguous',
          });
          const visibility = source === 'visibility';
          const { controller, viewableStub } = await buildController({
            mode: 'v2',
            brand: SAMPLE_BRAND,
            brands: [SAMPLE_BRAND],
            ...(visibility
              ? { visibilityError: failure }
              : { brandError: failure, brandsError: failure }),
          });
          const response = await controller[method](discoveryContext(visibility));
          expect(response.status).to.equal(500);
          expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
          expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
          expect(failure.status).to.equal(503);
          expect(failure.code).to.equal('brand_site_ambiguous');
          if (visibility) {
            expect(viewableStub).to.have.been.calledOnce;
          } else {
            expect(viewableStub).to.not.have.been.called;
          }
        });
      });

      it(`${method} does not infer ambiguity from a visibility error with matching status and code`, async () => {
        const failure = Object.assign(new Error('private_visibility_ambiguity_message'), {
          status: 409, code: 'brand_site_ambiguous',
        });
        const { controller, viewableStub } = await buildController({
          mode: 'v2', brand: SAMPLE_BRAND, brands: [SAMPLE_BRAND], visibilityError: failure,
        });
        const response = await controller[method](discoveryContext(true));
        expect(response.status).to.equal(500);
        expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
        expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
        expect(viewableStub).to.have.been.calledOnce;
        expect(failure.status).to.equal(409);
        expect(failure.code).to.equal('brand_site_ambiguous');
      });

      it(`${method} reserves public ambiguity for the singular primary lookup`, async () => {
        const failure = Object.assign(new Error('private_ambiguity_provider_message'), {
          status: 409, code: 'brand_site_ambiguous',
        });
        const { controller } = await buildController({
          mode: 'v2', brandError: failure, brandsError: failure,
        });
        const response = await controller[method](discoveryContext());
        const message = BRAND_SITE_AMBIGUOUS_MESSAGE;
        if (method === 'getBrandForOrgSite') {
          expect(response.status).to.equal(409);
          expect(await response.json()).to.deep.equal({ message, code: 'brand_site_ambiguous' });
          expect(response.headers.get('x-error')).to.equal(message);
        } else {
          expect(response.status).to.equal(500);
          expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
          expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
        }
        expect(failure.message).to.equal('private_ambiguity_provider_message');
      });

      it(`${method} keeps unexpected exception messages and stacks out of public errors`, async () => {
        const failure = new TypeError('Unexpected private_exception_marker discovery failure');
        failure.stack = `TypeError: ${failure.message}\n    at private_stack_marker`;
        const { controller } = await buildController({
          mode: 'v2', brandError: failure, brandsError: failure,
        });
        const before = loggerStub.error.callCount;
        const response = await controller[method](discoveryContext());
        expect(response.status).to.equal(500);
        expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
        expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
        const calls = loggerStub.error.getCalls().slice(before);
        expect(calls).to.have.lengthOf(1);
        expect(calls[0].args[1]).to.include({
          error: failure.message, stack: '    at private_stack_marker',
        });
      });

      it(`${method} preserves bounded stack frames after a long multiline message`, async () => {
        const message = `private_long_message_${'x'.repeat(1024)}\nprivate_continuation_${'x'.repeat(1024)}`;
        const failure = new Error(message);
        const originalStack = failure.stack;
        const frames = originalStack.split('\n').filter((line) => line.startsWith('    at '));
        const { controller } = await buildController({
          mode: 'v2', brandError: failure, brandsError: failure,
        });
        const before = loggerStub.error.callCount;
        const response = await controller[method](discoveryContext());
        expect(response.status).to.equal(500);
        expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
        expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
        const calls = loggerStub.error.getCalls().slice(before);
        expect(calls).to.have.lengthOf(1);
        const diagnostic = calls[0].args[1];
        expect(diagnostic.error).to.have.lengthOf(512);
        expect(diagnostic.stack.length).to.equal(Math.min(frames.join('\n').length, 2048));
        expect(diagnostic.stack).to.include(frames[0]);
        expect(diagnostic.stack).to.not.include('private_long_message_');
        expect(diagnostic.stack).to.not.include('private_continuation_');
        expect(originalStack).to.include(diagnostic.stack);
        expect(failure.stack).to.equal(originalStack);
        expect(failure.message).to.equal(message);
      });

      it(`${method} excludes forged frame lines embedded in the error message`, async () => {
        const message = 'private_message\n    at forged_provider_frame\nprivate_continuation';
        const failure = new Error(message);
        const originalStack = failure.stack;
        const { controller } = await buildController({
          mode: 'v2', brandError: failure, brandsError: failure,
        });
        const before = loggerStub.error.callCount;
        const response = await controller[method](discoveryContext());
        expect(response.status).to.equal(500);
        const calls = loggerStub.error.getCalls().slice(before);
        expect(calls).to.have.lengthOf(1);
        const diagnostic = calls[0].args[1];
        expect(diagnostic.error).to.equal(message);
        expect(diagnostic.stack).to.match(/^ {4}at Context\./);
        expect(diagnostic.stack).to.not.include('forged_provider_frame');
        expect(diagnostic.stack).to.not.include('private_continuation');
        expect(diagnostic.stack.length).to.be.at.most(2048);
        expect(failure.stack).to.equal(originalStack);
        expect(failure.message).to.equal(message);
      });

      it(`${method} omits a stale stack after the multiline error message changes`, async () => {
        const failure = new Error('original_message\n    at forged_stale_frame\noriginal_continuation');
        const originalStack = failure.stack;
        failure.message = 'Replacement message';
        const { controller } = await buildController({
          mode: 'v2', brandError: failure, brandsError: failure,
        });
        const before = loggerStub.error.callCount;
        const response = await controller[method](discoveryContext());
        expect(response.status).to.equal(500);
        expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
        const calls = loggerStub.error.getCalls().slice(before);
        expect(calls).to.have.lengthOf(1);
        expect(calls[0].args[1]).to.include({
          error: 'Replacement message', stack: undefined, stackUnavailable: 'header-mismatch',
        });
        expect(failure.stack).to.equal(originalStack);
        expect(failure.message).to.equal('Replacement message');
      });

      [
        ['missing', undefined],
        ['numeric', 17],
        ['object', {}],
        ['frameless', 'Error: private_stackless_failure'],
      ].forEach(([name, stack]) => {
        it(`${method} omits a ${name} stack without changing the caught error`, async () => {
          const failure = new Error('private_stackless_failure');
          failure.stack = stack;
          const { controller } = await buildController({
            mode: 'v2', brandError: failure, brandsError: failure,
          });
          const firstError = loggerStub.error.callCount;
          const response = await controller[method](discoveryContext());
          expect(response.status).to.equal(500);
          expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
          const calls = loggerStub.error.getCalls().slice(firstError);
          expect(calls).to.have.lengthOf(1);
          expect(calls[0].args[1].error).to.equal(failure.message);
          expect(calls[0].args[1].stack).to.equal(undefined);
          expect(calls[0].args[1].stackUnavailable).to.equal(undefined);
          expect(failure.stack).to.equal(stack);
        });
      });

      [2047, 2048, 2049].forEach((length) => {
        it(`${method} enforces the separate frame budget for ${length} characters`, async () => {
          const failure = new Error('frame budget failure');
          const framePrefix = '    at driver (';
          const frames = `${framePrefix}${'x'.repeat(length - framePrefix.length - 1)})`;
          failure.stack = `Error: ${failure.message}\n${frames}`;
          const originalStack = failure.stack;
          const { controller } = await buildController({
            mode: 'v2', brandError: failure, brandsError: failure,
          });
          const before = loggerStub.error.callCount;
          const response = await controller[method](discoveryContext());
          expect(response.status).to.equal(500);
          const calls = loggerStub.error.getCalls().slice(before);
          expect(calls).to.have.lengthOf(1);
          expect(calls[0].args[1].stack.length).to.equal(Math.min(length, 2048));
          expect(calls[0].args[1].stackUnavailable).to.equal(undefined);
          expect(failure.stack).to.equal(originalStack);
        });
      });

      [
        { label: 'oversized strings', value: 'x'.repeat(513) },
        { label: 'finite numeric codes', value: 17, normalized: '17' },
        { label: 'zero numeric codes', value: 0, normalized: '0' },
        { label: 'negative numeric codes', value: -17, normalized: '-17' },
        { label: 'fractional numeric codes', value: 1.5, normalized: '1.5' },
        { label: 'NaN', value: Number.NaN },
        { label: 'positive infinity', value: Number.POSITIVE_INFINITY },
        { label: 'negative infinity', value: Number.NEGATIVE_INFINITY },
        { label: 'non-string objects', value: { private: 'provider_code_marker' } },
      ].forEach(({ label, value, normalized }) => {
        it(`${method} bounds scalar diagnostic fields for ${label} without changing the error`, async () => {
          const provider = { message: value, code: value };
          const cause = { reason: value, error: provider, flagName: value };
          const failure = Object.assign(new Error('Discovery failure', { cause }), {
            message: value, status: value, code: value, stack: 'Error: Discovery failure\n    at private_stack_marker',
          });
          const { controller } = await buildController({
            mode: 'v2', brandError: failure, brandsError: failure,
          });
          const before = loggerStub.error.callCount;
          const response = await controller[method](discoveryContext());
          expect(response.status).to.equal(500);
          expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
          expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
          const calls = loggerStub.error.getCalls().slice(before);
          expect(calls).to.have.lengthOf(1);
          const diagnostic = calls[0].args[1];
          ['error', 'status', 'code', 'internalCode', 'reason', 'detail', 'providerCode', 'flagName']
            .forEach((field) => {
              if (typeof value === 'string') {
                expect(diagnostic[field], field).to.have.lengthOf(Math.min(value.length, 512));
                expect(diagnostic[field], field).to.match(/^x+$/);
              } else {
                expect(diagnostic[field], field).to.equal(normalized);
              }
            });
          expect(diagnostic.stack).to.equal(undefined);
          expect(failure.stack).to.equal('Error: Discovery failure\n    at private_stack_marker');
          expect(Object.is(failure.message, value)).to.equal(true);
          expect(Object.is(failure.status, value)).to.equal(true);
          expect(Object.is(failure.code, value)).to.equal(true);
          expect(Object.is(provider.message, value)).to.equal(true);
          expect(Object.is(provider.code, value)).to.equal(true);
        });
      });

      [
        { label: 'plain cause', nested: false, length: 32 },
        { label: 'nested provider cause', nested: true, length: 32 },
        { label: '512-character provider cause', nested: true, length: 512 },
        { label: 'oversized plain cause', nested: false, length: 513 },
      ].forEach(({ label, nested, length }) => {
        it(`${method} records bounded ${label} detail and provider code privately`, async () => {
          const detail = Object.assign(new Error('x'.repeat(length)), { code: 'ECONNRESET' });
          const cause = nested ? { reason: 'query-error', error: detail } : detail;
          const failure = Object.assign(new Error('Failed to resolve brand for site', { cause }), {
            status: 500,
          });
          const { controller } = await buildController({
            mode: 'v2', brandError: failure, brandsError: failure,
          });
          const before = loggerStub.error.callCount;
          const response = await controller[method](discoveryContext());
          expect(response.status).to.equal(500);
          expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
          expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
          const calls = loggerStub.error.getCalls().slice(before);
          expect(calls).to.have.lengthOf(1);
          expect(calls[0].args[1]).to.include({
            error: failure.message,
            providerCode: 'ECONNRESET',
          });
          expect(calls[0].args[1].stack).to.have.lengthOf.at.most(2048);
          expect(calls[0].args[1].stack).to.match(/^ {4}at /);
          expect(failure.stack).to.include(calls[0].args[1].stack);
          expect(calls[0].args[1].detail).to.have.lengthOf(Math.min(length, 512));
          expect(calls[0].args[1].detail).to.match(/^x+$/);
          expect(detail.message).to.have.lengthOf(length);
        });
      });

      it(`${method} maps credential-limit responses without mutating the caught error`, async () => {
        const message = 'Incomplete FACS group discovery: subject group limit exceeded';
        const failure = Object.assign(new Error('private_group_limit_provider_message'), {
          status: 503, code: 'facs_group_limit_exceeded',
        });
        const { controller } = await buildController({
          mode: 'v2', brand: SAMPLE_BRAND, brands: [SAMPLE_BRAND], visibilityError: failure,
        });
        const errorsBefore = loggerStub.error.callCount;
        const before = loggerStub.warn.callCount;
        const response = await controller[method](discoveryContext(true));
        expect(failure.code).to.equal('facs_group_limit_exceeded');
        expect(failure.message).to.equal('private_group_limit_provider_message');
        expect(failure.status).to.equal(503);
        expect(response.status).to.equal(500);
        expect(await response.json()).to.deep.equal({
          message, code: 'brand_discovery_group_limit_exceeded',
        });
        expect(response.headers.get('x-error')).to.equal(message);
        expect(loggerStub.error.callCount).to.equal(errorsBefore);
        const calls = loggerStub.warn.getCalls().slice(before);
        expect(calls).to.have.lengthOf(1);
        expect(calls[0].args[1]).to.include({
          code: 'brand_discovery_group_limit_exceeded',
          internalCode: 'facs_group_limit_exceeded',
        });
        expect(calls[0].args[1]).to.not.have.property('stack');
      });

      it(`${method} returns a documented group-limit code without hiding owners`, async () => {
        const { controller, viewableStub } = await buildController({
          mode: 'v2', brand: SAMPLE_BRAND, brands: [SAMPLE_BRAND],
        });
        const request = discoveryContext(true);
        request.attributes.authInfo = {
          hasFacsPermission: () => false,
          getProfile: () => ({ facs_grps: Array.from({ length: 101 }, (_, i) => String(i + 1)) }),
        };
        const before = loggerStub.warn.callCount;
        const errorsBefore = loggerStub.error.callCount;
        const response = await controller[method](request);
        const message = 'Incomplete FACS group discovery: subject group limit exceeded';
        expect(response.status).to.equal(500);
        expect(await response.json()).to.deep.equal({
          message, code: 'brand_discovery_group_limit_exceeded',
        });
        expect(response.headers.get('x-error')).to.equal(message);
        expect(viewableStub).to.not.have.been.called;
        expect(loggerStub.error.callCount).to.equal(errorsBefore);
        const calls = loggerStub.warn.getCalls().slice(before);
        expect(calls).to.have.lengthOf(1);
        expect(calls[0].args[0])
          .to.equal(`Error resolving brand for org ${ORGANIZATION_ID} site ${SITE_ID}:`);
        expect(calls[0].args[1]).to.deep.equal({
          kind: 'object',
          error: message,
          status: '500',
          code: 'brand_discovery_group_limit_exceeded',
          internalCode: 'facs_group_limit_exceeded',
          reason: undefined,
          detail: undefined,
          providerCode: undefined,
          flagName: undefined,
          stackUnavailable: undefined,
        });
      });

      [false, true].forEach((rejected) => {
        it(`${method} sanitizes ${rejected ? 'rejected' : 'returned'} flag-read errors`, async () => {
          const detail = new Error('private_feature_flag_marker');
          const query = {
            select: sinon.stub().returnsThis(),
            eq: sinon.stub().returnsThis(),
            then: (resolve) => resolve({ data: null, error: detail }),
          };
          mockDataAccess.services.postgrestClient = {
            from: rejected ? sinon.stub().throws(detail) : sinon.stub().returns(query),
          };
          const { controller } = await buildController({
            mode: 'v2', brand: SAMPLE_BRAND, brands: [SAMPLE_BRAND],
          });
          const before = loggerStub.error.callCount;
          const response = await controller[method](discoveryContext());
          expect(response.status).to.equal(500);
          expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
          expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
          const calls = loggerStub.error.getCalls().slice(before);
          expect(calls).to.have.lengthOf(1);
          expect(calls[0].args[0])
            .to.equal(`Error resolving brand for org ${ORGANIZATION_ID} site ${SITE_ID}:`);
          expect(calls[0].args[1]).to.include({
            error: 'Failed to read feature flag',
            code: undefined,
            reason: rejected ? 'query-error' : 'database-error',
            detail: detail.message,
            flagName: 'serenity',
          });
          expect(calls[0].args[1].stack).to.match(/^ {4}at readFeatureFlagScopes /);
          expect(calls[0].args[1].stack).to.have.lengthOf.at.most(2048);
          expect(calls[0].args[1].stack).to.not.include('Failed to read feature flag');
        });
      });
    });

    it('returns 404 for a unique inaccessible owner', async () => {
      const { controller } = await buildController({
        mode: 'v2', brand: SAMPLE_BRAND, viewable: new Set(),
      });
      expect((await controller.getBrandForOrgSite(discoveryContext(true))).status).to.equal(404);
    });

    it('rejects ambiguous singular identity before applying restricted visibility', async () => {
      const error = Object.assign(new Error('Explicit brand ID required'), {
        status: 409, code: 'brand_site_ambiguous',
      });
      const { controller, viewableStub } = await buildController({ mode: 'v2', brandError: error });
      const before = loggerStub.error.callCount;
      const response = await controller.getBrandForOrgSite(discoveryContext(true));
      expect(response.status).to.equal(409);
      expect(await response.json()).to.deep.equal({
        message: BRAND_SITE_AMBIGUOUS_MESSAGE,
        code: 'brand_site_ambiguous',
      });
      expect(viewableStub).to.not.have.been.called;
      expect(loggerStub.error.callCount).to.equal(before);
    });

    it('does not expose database details in plural error bodies or headers', async () => {
      const query = {
        select: sinon.stub().returnsThis(),
        eq: sinon.stub().returnsThis(),
        order: sinon.stub().returnsThis(),
        range: sinon.stub().returnsThis(),
        then: (resolve) => resolve({
          error: { message: 'relation private_relation_marker does not exist' },
        }),
      };
      mockDataAccess.services.postgrestClient = { from: () => query };
      const controller = BrandsController(context, loggerStub, mockEnv);
      const before = loggerStub.error.callCount;
      const response = await controller.getBrandsForOrgSite(discoveryContext());
      expect(response.status).to.equal(500);
      expect(await response.json()).to.deep.equal({ message: 'Failed to resolve brand for site' });
      expect(response.headers.get('x-error')).to.equal('Failed to resolve brand for site');
      const calls = loggerStub.error.getCalls().slice(before);
      expect(calls).to.have.lengthOf(1);
      expect(calls[0].args[0])
        .to.equal(`Error resolving brand for org ${ORGANIZATION_ID} site ${SITE_ID}:`);
      expect(calls[0].args[1]).to.include({
        error: 'Failed to resolve brand for site',
        reason: 'database-error',
        detail: 'relation private_relation_marker does not exist',
      });
    });

    for (const [label, options, facs] of [
      ['database failure', { brandsError: new Error('DB unavailable') }, false],
      ['truncated discovery', { brandsError: new Error('Incomplete primary-brand discovery') }, false],
      ['visibility lookup failure', { brands: [SAMPLE_BRAND], visibilityError: new Error('Access unavailable') }, true],
    ]) {
      it(`returns an explicit error for plural ${label}`, async () => {
        const { controller } = await buildController(options);
        const before = loggerStub.error.callCount;
        const response = await controller.getBrandsForOrgSite(discoveryContext(facs));
        expect(response.status).to.equal(500);
        expect(await response.json()).to.not.have.property('brands');
        const calls = loggerStub.error.getCalls().slice(before);
        expect(calls).to.have.lengthOf(1);
        const failure = options.brandsError ?? options.visibilityError;
        expect(calls[0].args[0])
          .to.equal(`Error resolving brand for org ${ORGANIZATION_ID} site ${SITE_ID}:`);
        expect(calls[0].args[1]).to.include({
          error: failure.message,
          code: undefined,
          reason: undefined,
          detail: undefined,
        });
        expect(calls[0].args[1].stack).to.have.lengthOf.at.most(2048);
        expect(calls[0].args[1].stack).to.match(/^ {4}at /);
        expect(failure.stack).to.include(calls[0].args[1].stack);
      });
    }

    it('returns 503 instead of empty discovery when storage is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      const { controller } = await buildController();
      expect((await controller.getBrandsForOrgSite(discoveryContext())).status).to.equal(503);
    });

    it('validates plural identifiers before storage', async () => {
      const { controller, getBrandsBySiteStub } = await buildController();
      const request = discoveryContext();
      request.params.siteId = 'invalid';
      expect((await controller.getBrandsForOrgSite(request)).status).to.equal(400);
      expect(getBrandsBySiteStub).to.not.have.been.called;
    });

    it('rejects a plural cross-organization site before storage', async () => {
      mockDataAccess.Site.findById.resolves({ getOrganizationId: () => 'other-org' });
      const { controller, getBrandsBySiteStub } = await buildController();
      expect((await controller.getBrandsForOrgSite(discoveryContext())).status).to.equal(403);
      expect(getBrandsBySiteStub).to.not.have.been.called;
    });

    it('returns 200 with the brand when org is v2 and brand resolves', async () => {
      const {
        controller,
        resolveLlmoOnboardingModeStub,
        getBrandBySiteStub,
      } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      // The handler derives the per-brand serenity fields onto the payload; the
      // stubbed reader supplies everything else.
      expect(body).to.deep.equal({
        ...SAMPLE_BRAND,
        serenityActive: false,
        serenityActivatedAt: null,
      });
      expect(resolveLlmoOnboardingModeStub).to.have.been.calledOnce;
      const [orgArg, , optsArg] = resolveLlmoOnboardingModeStub.firstCall.args;
      expect(orgArg).to.equal(ORGANIZATION_ID);
      // The resolver is side-effect free since LLMO-7108 removed the legacy-site
      // cutoff (and with it the row-1 brandalf-revert write), so this GET no
      // longer passes a readOnly option.
      expect(optsArg).to.equal(undefined);
      expect(getBrandBySiteStub).to.have.been.calledOnce;
      expect(getBrandBySiteStub.firstCall.args[0]).to.equal(ORGANIZATION_ID);
      expect(getBrandBySiteStub.firstCall.args[1]).to.equal(SITE_ID);
    });

    it('returns 404 when resolver reports v1 (no v2 brand configured)', async () => {
      const { controller, getBrandBySiteStub } = await buildController({ mode: 'v1' });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(404);
      // Storage should not be called when resolver gates the request out.
      expect(getBrandBySiteStub).to.not.have.been.called;
    });

    it('returns 404 when org is v2 but site has no active brand', async () => {
      const { controller } = await buildController({ mode: 'v2', brand: null });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 400 when params is undefined', async () => {
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: 'not-a-uuid', siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when siteId is missing', async () => {
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when siteId is not a valid UUID', async () => {
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: 'not-a-uuid' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/llmo-onboarding-mode.js': {
          resolveLlmoOnboardingMode: sinon.stub().resolves('v2'),
          LLMO_ONBOARDING_MODE_V2: 'v2',
        },
        '../../src/support/brands-storage.js': {
          listBrands: sinon.stub().resolves([]),
          upsertBrand: sinon.stub(),
          updateBrand: sinon.stub(),
          deleteBrand: sinon.stub(),
          getBrandById: sinon.stub().resolves(null),
          getBrandBySite: sinon.stub().resolves(SAMPLE_BRAND),
        },
      });
      const unauthorizedController = Mocked({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.getBrandForOrgSite({
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 404 when site is not found', async () => {
      mockDataAccess.Site.findById.resolves(null);
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when site does not belong to the organization', async () => {
      const otherOrgSite = {
        getOrganizationId: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      };
      mockDataAccess.Site.findById.resolves(otherOrgSite);
      const { controller, getBrandBySiteStub } = await buildController({
        mode: 'v2',
        brand: SAMPLE_BRAND,
      });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
      // Resolver and storage should never be reached when site/org mismatch.
      expect(getBrandBySiteStub).to.not.have.been.called;
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      const { controller } = await buildController({ mode: 'v2', brand: SAMPLE_BRAND });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 500 when storage throws', async () => {
      const { controller } = await buildController({
        mode: 'v2',
        brandError: new Error('DB connection lost'),
      });

      const response = await controller.getBrandForOrgSite({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, siteId: SITE_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('listCategoriesForOrg', () => {
    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          then: (resolve) => resolve({ data: [], error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 200 with categories list', async () => {
      const response = await brandsController.listCategoriesForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.listCategoriesForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.listCategoriesForOrg({
        ...context,
        params: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.listCategoriesForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listCategoriesForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listCategoriesForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.listCategoriesForOrg({
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listCategoriesForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('createCategoryForOrg', () => {
    const CATEGORY_ROW = {
      id: 'cat-uuid',
      category_id: 'my-category',
      name: 'My Category',
      status: 'active',
      origin: 'human',
      updated_at: '2026-01-01T00:00:00Z',
      updated_by: 'user@test.com',
    };

    beforeEach(() => {
      // Lookup returns null (not found) on first .maybeSingle(), and .single()
      // (from insert path) resolves the happy-path row. Tests that want the
      // "existing row" path override maybeSingle to return CATEGORY_ROW.
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          insert: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
          single: sandbox.stub().resolves({
            data: CATEGORY_ROW,
            error: null,
          }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 201 when category is created', async () => {
      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'My Category' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(201);
      const body = await response.json();
      expect(body).to.have.property('name', 'My Category');
    });

    it('returns 400 when category data is missing', async () => {
      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: null,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when category name is missing', async () => {
      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { origin: 'human' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: undefined,
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid' },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.createCategoryForOrg({
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });

    it('returns 200 with the existing row when a category with the same name already exists (idempotent update)', async () => {
      const existingRow = {
        id: 'uuid-existing',
        category_id: 'baseurl-discovery-research',
        name: 'Discovery & Research',
        status: 'active',
        origin: 'human',
        updated_at: '2026-03-15T00:00:00Z',
        updated_by: 'tester@adobe.com',
      };
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          insert: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: existingRow, error: null }),
          single: sandbox.stub().resolves({ data: existingRow, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        // Client posts a stray `id`; it is ignored. The stable UUID PK is
        // authoritative and is what `id` reflects (LLMO-5515).
        data: { id: 'discovery-research', name: 'Discovery & Research' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'tester@adobe.com' } } },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      // `id` is now the UUID primary key (== `uuid`), not the retired
      // category_id business key.
      expect(body.id).to.equal('uuid-existing');
      expect(body.uuid).to.equal('uuid-existing');
    });

    it('returns 500 when the lookup-by-name query fails with a non-23505 PostgREST error', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          insert: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: null,
            error: {
              code: '23503',
              message: 'insert or update on table "categories" violates foreign key constraint "categories_org_fk"',
            },
          }),
          single: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'DupTest' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'tester@adobe.com' } } },
      });

      expect(response.status).to.equal(500);
      const body = await response.json();
      expect(body).to.deep.equal({ message: 'Internal server error' });
      expect(response.headers.get('x-error')).to.equal('Internal server error');
    });

    it('returns 409 and logs at warn (not error) when storage raises concurrent-hard-delete 409', async () => {
      // Storage surfaces the race as a typed 409. The controller must
      // mirror the topics pattern and demote these to WARN to avoid
      // re-polluting Coralogix ERROR severity — the explicit goal of
      // LLMO-4370.
      const existingRow = {
        id: 'uuid-vanishing',
        category_id: 'vanishing',
        name: 'Vanishing',
        status: 'active',
        origin: 'human',
        updated_at: '2026-01-01T00:00:00Z',
        updated_by: 'system',
      };
      // Shared across every .from() call, so the first maybeSingle() (the
      // lookup) finds the row and the second (post-update) returns null —
      // simulating the row being hard-deleted between the two round-trips.
      const sharedMaybeSingle = sandbox.stub();
      sharedMaybeSingle.onCall(0).resolves({ data: existingRow, error: null });
      sharedMaybeSingle.onCall(1).resolves({ data: null, error: null });
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sharedMaybeSingle,
        })),
      };
      loggerStub.warn.resetHistory();
      loggerStub.error.resetHistory();
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        // Force the update path (differing status) so the race path is hit.
        data: { name: 'Vanishing', status: 'pending' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'tester@adobe.com' } } },
      });

      expect(response.status).to.equal(409);
      expect(loggerStub.warn).to.have.been.called;
      expect(loggerStub.error).to.not.have.been.called;
    });

    it('logs the outcome tag for post-deploy Coralogix quantification', async () => {
      loggerStub.info.resetHistory();
      await brandsController.createCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'My Category' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      // info call includes {organization_id, category_id, outcome} for
      // aggregatable log-storm metrics — see LLMO-4370 #15.
      expect(loggerStub.info).to.have.been.called;
      const infoCall = loggerStub.info.getCalls().find(
        (c) => /Category POST resolved/.test(c.args[0] || ''),
      );
      expect(infoCall).to.exist;
      expect(infoCall.args[1]).to.have.property('outcome', 'insert');
      expect(infoCall.args[1]).to.have.property('organization_id', ORGANIZATION_ID);
    });
  });

  describe('updateCategoryForOrg', () => {
    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: 'cat-uuid',
              category_id: 'my-category',
              name: 'Updated Category',
              status: 'active',
              origin: 'human',
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'user@test.com',
            },
            error: null,
          }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 200 when category is updated', async () => {
      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        data: { name: 'Updated Category' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.have.property('name', 'Updated Category');
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: undefined,
        data: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', categoryId: CATEGORY_UUID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when categoryId is missing', async () => {
      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when categoryId is not a valid UUID (business keys retired, LLMO-5515)', async () => {
      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: 'my-category' },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when category not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.updateCategoryForOrg({
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });

    it('returns 409 and logs at warn when PATCH name collides with a sibling in the same org', async () => {
      // Storage layer maps 23505 on `uq_category_name_per_org` to a typed
      // 409. The controller must surface that at WARN to keep the PATCH
      // path symmetric with POST's no-storm contract. LLMO-4370 #9.
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: null,
            error: {
              code: '23505',
              message: 'duplicate key value violates unique constraint "uq_category_name_per_org"',
            },
          }),
        })),
      };
      loggerStub.warn.resetHistory();
      loggerStub.error.resetHistory();
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        data: { name: 'Collides With Sibling' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'tester@adobe.com' } } },
      });

      expect(response.status).to.equal(409);
      expect(loggerStub.warn).to.have.been.called;
      expect(loggerStub.error).to.not.have.been.called;
    });
  });

  describe('deleteCategoryForOrg', () => {
    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: 'cat-uuid' }, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 204 when category is deleted', async () => {
      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(204);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', categoryId: CATEGORY_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when categoryId is missing', async () => {
      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when categoryId is not a valid UUID (business keys retired, LLMO-5515)', async () => {
      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: 'my-category' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when category not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.deleteCategoryForOrg({
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB connection lost')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteCategoryForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, categoryId: CATEGORY_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('listTopicsForOrg', () => {
    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          then: (resolve) => resolve({ data: [], error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 200 with topics list', async () => {
      const response = await brandsController.listTopicsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.listTopicsForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is missing', async () => {
      const response = await brandsController.listTopicsForOrg({
        ...context,
        params: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.listTopicsForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listTopicsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listTopicsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.listTopicsForOrg({
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listTopicsForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        invocation: {},
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('createTopicForOrg', () => {
    beforeEach(() => {
      // createTopic in topics-storage.js uses .single() for the upsert and
      // then re-fetches the row with .maybeSingle() so the response carries
      // the topic_categories embed (categoryUuids). Both must be stubbed.
      const topicRow = {
        id: 'topic-uuid',
        topic_id: 'my-topic',
        name: 'My Topic',
        description: null,
        status: 'active',
        brand_id: null,
        updated_at: '2026-01-01T00:00:00Z',
        updated_by: 'user@test.com',
      };
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          single: sandbox.stub().resolves({ data: topicRow, error: null }),
          maybeSingle: sandbox.stub().resolves({ data: topicRow, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 201 when topic is created', async () => {
      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'My Topic' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(201);
      const body = await response.json();
      expect(body).to.have.property('name', 'My Topic');
    });

    it('returns 400 when topic data is missing', async () => {
      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: null,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when topic name is missing', async () => {
      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { description: 'some description' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.createTopicForOrg({
        ...context,
        params: undefined,
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid' },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.createTopicForOrg({
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;

      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Test' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });

    it('returns 409 and logs at warn (not error) when the storage layer raises a 23505 unique violation', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          single: sandbox.stub().resolves({
            data: null,
            error: {
              code: '23505',
              message: 'duplicate key value violates unique constraint "uq_topic_per_org"',
              details: '',
              hint: '',
            },
          }),
        })),
      };
      loggerStub.warn.resetHistory();
      loggerStub.error.resetHistory();
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'DupTopic' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'tester@adobe.com' } } },
      });

      expect(response.status).to.equal(409);
      const body = await response.json();
      expect(body.message).to.include('A topic with these attributes already exists');
      expect(loggerStub.warn).to.have.been.called;
      expect(loggerStub.error).to.not.have.been.called;
    });
  });

  describe('updateTopicForOrg', () => {
    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: 'topic-uuid',
              topic_id: 'my-topic',
              name: 'Updated Topic',
              description: null,
              status: 'active',
              brand_id: null,
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'user@test.com',
            },
            error: null,
          }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 200 when topic is updated', async () => {
      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        data: { name: 'Updated Topic' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.have.property('name', 'Updated Topic');
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: undefined,
        data: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', topicId: 'my-topic' },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when topicId is missing', async () => {
      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when topic not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'nonexistent' },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.updateTopicForOrg({
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        data: { name: 'Updated' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('deleteTopicForOrg', () => {
    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: 'topic-uuid' }, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 204 when topic is deleted', async () => {
      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(204);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', topicId: 'my-topic' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when topicId is missing', async () => {
      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when topic not found', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'nonexistent' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.deleteTopicForOrg({
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB connection lost')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteTopicForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, topicId: 'my-topic' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('listPromptsByBrand - query params forwarding', () => {
    const BRAND_UUID = 'd1111111-1111-4111-b111-111111111111';

    beforeEach(() => {
      const promptRow = {
        id: BRAND_UUID,
        prompt_id: 'prompt-1',
        name: 'Test Prompt',
        text: 'What is the best product?',
        regions: ['us'],
        status: 'active',
        origin: 'human',
        source: 'config',
        updated_at: '2026-01-01T00:00:00Z',
        updated_by: 'system',
        brands: { id: BRAND_UUID, name: 'Test Brand' },
        categories: null,
        topics: null,
      };
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => {
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            update: sandbox.stub().returnsThis(),
            or: sandbox.stub().returnsThis(),
            contains: sandbox.stub().returnsThis(),
            overlaps: sandbox.stub().returnsThis(),
            range: sandbox.stub().resolves({
              data: table === 'prompts' ? [promptRow] : [],
              error: null,
              count: 1,
            }),
            maybeSingle: sandbox.stub().callsFake(() => {
              if (table === 'brands') {
                return Promise.resolve({ data: { id: BRAND_UUID }, error: null });
              }
              return Promise.resolve({ data: null, error: null });
            }),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('forwards search param and returns 200', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString: 'search=product' } },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.items).to.be.an('array');
    });

    it('forwards sort and order params and returns 200', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString: 'sort=topic&order=asc' } },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('forwards region param and returns 200', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString: 'region=us' } },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('forwards origin param and returns 200', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString: 'origin=ai' } },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
    });

    it('forwards source param through to the prompts query as a source_canonical filter', async () => {
      // Recording client so the assertion fails if source stops being forwarded
      // from the controller through to listPrompts' source filter (matched on the
      // `source_canonical` generated column).
      const eqCalls = [];
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => {
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().callsFake((column, value) => {
              eqCalls.push({ column, value });
              return chain;
            }),
            in: sandbox.stub().callsFake((column, values) => {
              eqCalls.push({ column, values });
              return chain;
            }),
            neq: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            or: sandbox.stub().returnsThis(),
            contains: sandbox.stub().returnsThis(),
            overlaps: sandbox.stub().returnsThis(),
            range: sandbox.stub().resolves({ data: [], error: null, count: 0 }),
            maybeSingle: sandbox.stub().callsFake(() => (table === 'brands'
              ? Promise.resolve({ data: { id: BRAND_UUID }, error: null })
              : Promise.resolve({ data: null, error: null }))),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString: 'source=gsc' } },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
      expect(eqCalls).to.deep.include({ column: 'source_canonical', value: 'gsc' });
    });

    it('returns prompt items from normalized tables', async () => {
      const response = await brandsController.listPromptsByBrand({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.items[0]).to.have.property('id');
    });
  });

  describe('createBrandForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = stubBindingRpc({
        from: sandbox.stub().callsFake(() => ({
          then: (resolve) => resolve({ data: [], error: null, count: 0 }),
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          in: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          limit: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          insert: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          delete: sandbox.stub().returnsThis(),
          single: sandbox.stub().resolves({
            data: { id: BRAND_UUID, name: 'New Brand' },
            error: null,
          }),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              name: 'New Brand',
              // 'pending' = no active same-name brand exists (a fresh-create
              // precondition); avoids tripping the LLMO-5587 demotion guard, which
              // only fires when an upsert-by-name would demote an *active* brand.
              status: 'pending',
              origin: 'human',
              updated_at: '2026-01-01T00:00:00Z',
              updated_by: 'user@test.com',
              brand_aliases: [],
              brand_social_accounts: [],
              brand_earned_sources: [],
              competitors: [],
              brand_sites: [],
            },
            error: null,
          }),
        })),
      });
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 201 when brand is created', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        // baseSiteId keeps the brand active (an active brand requires a base site);
        // without it the upsert would compute `pending` onto the same-name active
        // brand the mock returns, which the LLMO-5587 demotion guard rejects.
        data: { name: 'New Brand', baseSiteId: 'b2222222-2222-4222-b222-222222222222' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(201);
    });

    it('returns 409 when a by-name create would demote an active brand to pending (LLMO-5587)', async () => {
      // An ACTIVE brand of the same name already exists; a create carrying
      // status:'pending' would silently demote it via the (org, name) upsert.
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          in: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          single: sandbox.stub().resolves({ data: { id: BRAND_UUID, name: 'New Brand' }, error: null }),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID, name: 'New Brand', site_id: 'site-1', status: 'active',
            },
            error: null,
          }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', status: 'pending' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(409);
    });

    it('returns 400 when brand data is missing', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: null,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('drops echoed review candidates before creating (LLMO-7617)', async () => {
      const upsertBrand = sinon.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/brands-storage.js': { upsertBrand },
      });
      const controller = Mocked.default(context, loggerStub, mockEnv);

      const response = await controller.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: {
          name: 'New Brand',
          relatedBrands: [
            { name: 'Mine', url: 'https://mine.example.com' },
            { name: 'Found', source: 'discovered', status: 'active' },
          ],
        },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(201);
      expect(upsertBrand.firstCall.args[0].brand.relatedBrands)
        .to.deep.equal([{ name: 'Mine', url: 'https://mine.example.com' }]);
    });

    describe('section edit stamps', () => {
      let written;
      let sectionUpsert;
      let upsertBrand;
      let BrandsControllerFactory;

      before(async () => {
        BrandsControllerFactory = (await esmock('../../src/controllers/brands.js', {
          '../../src/support/brands-storage.js': {
            // Resolve the current test's stub when called, not when the module loads.
            upsertBrand: (...args) => upsertBrand(...args),
          },
        })).default;
      });

      const clientWith = (existing, afterWrite) => {
        const baseFrom = mockDataAccess.services.postgrestClient.from;
        return {
          ...mockDataAccess.services.postgrestClient,
          from: sandbox.stub().callsFake((table) => {
            if (table === 'brand_section_edits') {
              return { upsert: sectionUpsert };
            }
            const query = baseFrom(table);
            if (table === 'brands') {
              query.maybeSingle = sandbox.stub().callsFake(async () => ({
                data: written ? afterWrite : existing, error: null,
              }));
            }
            return query;
          }),
        };
      };

      const create = (client, data = { name: 'New Brand', description: 'Fresh', vertical: 'Retail' }) => BrandsControllerFactory(context, loggerStub, mockEnv).createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data,
        dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
        attributes: { authInfo: imsPersonAuthInfo() },
      });

      beforeEach(() => {
        written = false;
        sectionUpsert = sandbox.stub().resolves({ error: null });
        upsertBrand = sandbox.stub().callsFake(async ({ onParentWritten }) => {
          written = true;
          onParentWritten();
          return { id: BRAND_UUID, name: 'New Brand' };
        });
      });

      it('stamps the changed sections when the POST updates an existing brand', async () => {
        const existing = {
          id: BRAND_UUID,
          organization_id: ORGANIZATION_ID,
          name: 'New Brand',
          status: 'pending',
          description: 'Old',
          vertical: 'Retail',
          updated_at: '2026-01-01T00:00:00Z',
        };
        const client = clientWith(existing, { ...existing, description: 'Fresh' });

        const response = await create(client);

        expect(response.status).to.equal(201);
        expect(upsertBrand).to.have.been.calledOnce;
        expect(client.from).to.have.been.calledWith('brand_section_edits');
        expect(sectionUpsert).to.have.been.calledOnceWith([{
          organization_id: ORGANIZATION_ID,
          brand_id: BRAND_UUID,
          section: 'description',
          updated_by: 'user@test.com',
        }], { onConflict: 'brand_id,section' });
      });

      it('stamps a description the POST clears by omitting it', async () => {
        const existing = {
          id: BRAND_UUID,
          organization_id: ORGANIZATION_ID,
          name: 'New Brand',
          status: 'pending',
          description: 'Old',
          vertical: 'Retail',
          updated_at: '2026-01-01T00:00:00Z',
        };
        const client = clientWith(existing, { ...existing, description: null });

        const response = await create(client, { name: 'New Brand', vertical: 'Retail' });

        expect(response.status).to.equal(201);
        expect(sectionUpsert).to.have.been.calledOnceWith([{
          organization_id: ORGANIZATION_ID,
          brand_id: BRAND_UUID,
          section: 'description',
          updated_by: 'user@test.com',
        }], { onConflict: 'brand_id,section' });
      });

      it('stamps what a partial POST save committed before its competitor conflict', async () => {
        const existing = {
          id: BRAND_UUID,
          organization_id: ORGANIZATION_ID,
          name: 'New Brand',
          status: 'pending',
          description: 'Old',
          vertical: 'Retail',
          updated_at: '2026-01-01T00:00:00Z',
        };
        const client = clientWith(existing, { ...existing, description: 'Fresh' });
        upsertBrand = sandbox.stub().callsFake(async ({ onParentWritten }) => {
          written = true;
          onParentWritten();
          throw Object.assign(new Error('Competitors changed since they were loaded'), {
            status: 409,
            code: 'brand_stale_write',
          });
        });

        const response = await create(client);

        expect(response.status).to.equal(409);
        expect(sectionUpsert).to.have.been.calledOnceWith([{
          organization_id: ORGANIZATION_ID,
          brand_id: BRAND_UUID,
          section: 'description',
          updated_by: 'user@test.com',
        }], { onConflict: 'brand_id,section' });
      });

      it('keeps a concurrent stamp when the POST is rejected before writing', async () => {
        const existing = {
          id: BRAND_UUID,
          organization_id: ORGANIZATION_ID,
          name: 'New Brand',
          status: 'pending',
          description: 'Old',
          vertical: 'Retail',
          updated_at: '2026-01-01T00:00:00Z',
        };
        // Another writer stored 'Fresh' after this request's snapshot.
        const client = clientWith(existing, { ...existing, description: 'Fresh' });
        upsertBrand = sandbox.stub().callsFake(async () => {
          written = true;
          throw Object.assign(new Error('The brand changed during creation'), {
            status: 409,
            code: 'brand_stale_write',
          });
        });

        const response = await create(client);

        expect(response.status).to.equal(409);
        expect(sectionUpsert).not.to.have.been.called;
      });

      it('does not touch brand_section_edits when the POST creates a new brand', async () => {
        const client = clientWith(null, null);

        const response = await create(client);

        expect(response.status).to.equal(201);
        expect(upsertBrand).to.have.been.calledOnce;
        expect(client.from).not.to.have.been.calledWith('brand_section_edits');
        expect(sectionUpsert).not.to.have.been.called;
      });
    });

    [
      ['not an array', { name: 'Mine', url: 'https://mine.example.com' }, 'relatedBrands must be an array'],
      ['an entry without a url', [{ name: 'Mine' }], 'relatedBrands[0] requires a name and an absolute http(s) url'],
      ['a scheme-less url', [{ name: 'Mine', url: 'https://ok.example.com' }, { name: 'Other', url: 'other.example.com' }], 'relatedBrands[1] requires a name and an absolute http(s) url'],
      ['an entry without a name', [{ url: 'https://mine.example.com' }], 'relatedBrands[0] requires a name and an absolute http(s) url'],
      ['a bare string entry', ['Mine'], 'relatedBrands[0] requires a name and an absolute http(s) url'],
    ].forEach(([label, relatedBrands, message]) => {
      it(`returns 400 when relatedBrands has ${label} (LLMO-7617)`, async () => {
        const response = await brandsController.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', relatedBrands },
          dataAccess: mockDataAccess,
        });
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal(message);
      });
    });

    describe('serenity-first provisioning (semrushMarket present)', () => {
      const semrushData = {
        name: 'New Brand',
        urls: [{ value: 'https://acme.com/path' }],
        semrushMarket: { market: 'us', languageCode: 'en' },
        semrushModelIds: ['model-a', 'model-b'],
      };

      const bareSentinel = {
        needsProvisioning: true,
        title: 'New Brand',
        chainedJobType: null,
        chainedPayload: null,
        parentWorkspaceId: 'parent-ws',
      };
      const startedJob = {
        jobId: 'job-1', jobType: 'serenity-provision-workspace', status: 'IN_PROGRESS',
      };
      let startEnqueueStub;
      let assertRepairStub;
      let provisioningSandbox;
      let provisioningFakes;
      let ProvisioningController;
      let realProvisioning;
      let realMappingRows;
      let realPromptGen;
      let realBrandStorage;

      before(async () => {
        // These real fallback modules are shared and currently stateless; revisit
        // this reuse if they gain a module-level cache or mutable rollout flag.
        [realProvisioning, realMappingRows, realPromptGen, realBrandStorage] = await Promise.all([
          import('../../src/support/serenity/brand-provisioning.js'),
          import('../../src/support/serenity/mapping-rows.js'),
          import('../../src/support/serenity/async-prompt-gen.js'),
          import('../../src/support/brands-storage.js'),
        ]);
        ProvisioningController = await esmock('../../src/controllers/brands.js', {
          '../../src/support/serenity/start-provisioning.js': {
            startAndEnqueueProvisioning: (...args) => startEnqueueStub(...args),
            assertRepairPointerStillFailed: (...args) => assertRepairStub(...args),
          },
          '../../src/support/serenity/brand-provisioning.js': {
            provisionBrandSubworkspace: (...args) => (
              provisioningFakes.provisionBrandSubworkspace(...args)
            ),
            provisionBrandSubworkspaceBare: (...args) => (
              provisioningFakes.provisionBrandSubworkspaceBare(...args)
            ),
            emptyProvisionedWorkspace: (...args) => (
              provisioningFakes.emptyProvisionedWorkspace(...args)
            ),
          },
          '../../src/support/serenity/site-linkage.js': {
            ensureMarketSite: (...args) => provisioningFakes.ensureMarketSite(...args),
          },
          '../../src/support/serenity/serenity-active.js': {
            isSerenityActiveForOrg: (...args) => provisioningFakes.isSerenityActiveForOrg(...args),
          },
          '../../src/support/serenity/async-prompt-gen.js': {
            isAsyncPromptGenEnabled: (...args) => (
              provisioningFakes.isAsyncPromptGenEnabled(...args)
            ),
            maybeEnqueueMarketGeneration: (...args) => (
              provisioningFakes.maybeEnqueueMarketGeneration(...args)
            ),
          },
          '../../src/support/brands-storage.js': {
            upsertBrand: (...args) => provisioningFakes.upsertBrand(...args),
          },
          '../../src/support/serenity/mapping-rows.js': {
            upsertMappingRow: (...args) => provisioningFakes.upsertMappingRow(...args),
            linkSiteToLiveRows: (...args) => provisioningFakes.linkSiteToLiveRows(...args),
            requiresCompleteProjectRows: (...args) => (
              provisioningFakes.requiresCompleteProjectRows(...args)
            ),
          },
        });
      });

      beforeEach(() => {
        provisioningSandbox = sinon.createSandbox();
        context.pathInfo = { headers: { ...context.pathInfo.headers, ...SEMRUSH_PAIR_HEADER } };
        startEnqueueStub = provisioningSandbox.stub().resolves(startedJob);
        assertRepairStub = provisioningSandbox.stub().resolves();
        provisioningFakes = {
          provisionBrandSubworkspaceBare: provisioningSandbox.stub().resolves(bareSentinel),
          ensureMarketSite: provisioningSandbox.stub().resolves('5175e000-0000-4000-8000-00000000000a'),
          isSerenityActiveForOrg: provisioningSandbox.stub().resolves(true),
          // serenity_v2 on by default: the P1b refusals below apply only to v2 orgs.
          requiresCompleteProjectRows: provisioningSandbox.stub().resolves(true),
          emptyProvisionedWorkspace: realProvisioning.emptyProvisionedWorkspace,
          upsertBrand: realBrandStorage.upsertBrand,
          upsertMappingRow: realMappingRows.upsertMappingRow,
          linkSiteToLiveRows: realMappingRows.linkSiteToLiveRows,
          isAsyncPromptGenEnabled: realPromptGen.isAsyncPromptGenEnabled,
          maybeEnqueueMarketGeneration: realPromptGen.maybeEnqueueMarketGeneration,
          unusedMappingWrite: provisioningSandbox.stub().resolves(),
          unusedMappingLink: provisioningSandbox.stub().resolves(),
        };
      });

      afterEach(() => provisioningSandbox.restore());

      async function buildController({
        provisionBrandSubworkspace, provisionBrandSubworkspaceBare, upsertBrand, ensureMarketSite,
        upsertMappingRow, linkSiteToLiveRows, emptyProvisionedWorkspace,
        maybeEnqueueMarketGeneration,
        // Serenity active by default (org-wide LLMO/serenity flag ON) so the
        // Semrush-mode create reaches provisioning. The inactive case overrides this.
        isSerenityActiveForOrg,
        requiresCompleteProjectRows,
      }) {
        provisioningFakes.provisionBrandSubworkspace = provisionBrandSubworkspace;
        if (requiresCompleteProjectRows) {
          provisioningFakes.requiresCompleteProjectRows = requiresCompleteProjectRows;
        }
        provisioningFakes.provisionBrandSubworkspaceBare = provisionBrandSubworkspaceBare
          || provisioningFakes.provisionBrandSubworkspaceBare;
        provisioningFakes.ensureMarketSite = ensureMarketSite || provisioningFakes.ensureMarketSite;
        provisioningFakes.isSerenityActiveForOrg = isSerenityActiveForOrg
          || provisioningFakes.isSerenityActiveForOrg;
        provisioningFakes.emptyProvisionedWorkspace = emptyProvisionedWorkspace
          || realProvisioning.emptyProvisionedWorkspace;
        provisioningFakes.upsertBrand = upsertBrand || realBrandStorage.upsertBrand;
        if (maybeEnqueueMarketGeneration) {
          provisioningFakes.isAsyncPromptGenEnabled = () => true;
          provisioningFakes.maybeEnqueueMarketGeneration = maybeEnqueueMarketGeneration;
        }
        if (upsertMappingRow || linkSiteToLiveRows) {
          provisioningFakes.upsertMappingRow = upsertMappingRow
            || provisioningFakes.unusedMappingWrite;
          provisioningFakes.linkSiteToLiveRows = linkSiteToLiveRows
            || provisioningFakes.unusedMappingLink;
        }
        return ProvisioningController.default(context, loggerStub, mockEnv);
      }

      [null, '', 'acme.com', 'https://user:password@acme.com'].forEach((url) => {
        it(`rejects competitor URL ${JSON.stringify(url)} before provisioning or persistence`, async () => {
          const provision = sinon.stub();
          const persist = sinon.stub();
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertBrand: persist,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { ...semrushData, competitors: [{ name: 'Invalid Rival', url }] },
            dataAccess: mockDataAccess,
          });
          expect(response.status).to.equal(400);
          expect((await response.json()).message).to.include('Invalid Rival');
          expect(provision).not.to.have.been.called;
          expect(persist).not.to.have.been.called;
        });
      });

      it('reads create rollout policy through the uncached boundary writer', async () => {
        const gate = sinon.stub().resolves(false);
        const controller = await buildController({
          provisionBrandSubworkspace: sinon.stub(),
          isSerenityActiveForOrg: gate,
          upsertBrand: sinon.stub().resolves({ id: BRAND_UUID, status: 'pending', name: 'Writer policy' }),
        });
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'Writer policy', status: 'pending' },
          dataAccess: mockDataAccess,
        });
        expect(response.status).to.equal(201);
        expect(gate.firstCall.args[3]).to.deep.equal({
          bypassCache: true,
          failClosed: true,
          postgrestClient: mockDataAccess.services.postgrestClient,
        });
      });

      function anchoredCreateClient(existing = null, owners = [
        { id: 'sibling', semrush_sub_workspace_id: 'sibling-ws' },
      ]) {
        return {
          rpc: sandbox.stub().callsFake((name, params) => {
            expect(name).to.equal('wrpc_admit_brand_primary_binding');
            return Promise.resolve(owners.some((owner) => owner.id !== params.p_brand_id)
              ? { data: null, error: { message: 'shared_site_not_eligible' } }
              : {
                data: {
                  admitted: true,
                  expected_updated_at: params.p_expected_updated_at,
                  qualification_revision: 'qualification-v1',
                },
                error: null,
              });
          }),
          from: sinon.stub().callsFake((table) => ({
            select: sinon.stub().returnsThis(),
            eq: sinon.stub().returnsThis(),
            neq: sinon.stub().returnsThis(),
            maybeSingle: sinon.stub().resolves({
              data: table === 'sites' ? { id: 'b2222222-2222-4222-b222-222222222222' }
                : existing && { updated_at: '2026-01-01T00:00:00Z', ...existing },
              error: null,
            }),
            then: (resolve) => resolve({
              data: table === 'brands' ? owners : [],
              count: table === 'brands' ? owners.length : 0,
              error: null,
            }),
          })),
        };
      }

      ['', ' '].forEach((workspace) => {
        it(`preserves a non-null legacy binding without first-workspace admission (${JSON.stringify(workspace)})`, async () => {
          const client = anchoredCreateClient({
            id: BRAND_UUID,
            site_id: SITE_ID,
            status: 'active',
            semrush_sub_workspace_id: workspace,
          });
          const provision = sandbox.stub();
          const bare = sandbox.stub();
          const upsert = sandbox.stub().resolves({
            id: BRAND_UUID, status: 'active', semrushSubWorkspaceId: workspace,
          });
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: bare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { ...semrushData, name: 'Legacy Bound' },
            dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
          });
          expect(response.status).to.equal(201);
          expect((await response.json()).semrushSubWorkspaceId).to.equal(workspace);
          expect(client.from.withArgs('brands')).to.have.been.calledOnce;
          expect(client.from).to.not.have.been.calledWith('sites');
          expect(upsert.firstCall.args[0]).to.not.have.property('semrushSubWorkspaceId');
          expect(upsert.firstCall.args[0]).to.not.have.property('expectedSemrushSubWorkspaceId');
          expect(provision).to.not.have.been.called;
          expect(bare).to.not.have.been.called;
        });
      });

      it('logs successful fresh pending upserts with their persisted identity', async () => {
        loggerStub.info.resetHistory();
        const created = { id: BRAND_UUID, name: 'New Draft', status: 'pending' };
        const upsert = sandbox.stub().resolves(created);
        const provision = sandbox.stub();
        const bare = sandbox.stub();
        const controller = await buildController({
          upsertBrand: upsert,
          provisionBrandSubworkspace: provision,
          provisionBrandSubworkspaceBare: bare,
        });
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData, name: 'New Draft', status: 'pending' },
          dataAccess: {
            ...mockDataAccess,
            services: { postgrestClient: anchoredCreateClient(null, []) },
          },
        });
        expect(response.status).to.equal(201);
        const diagnostic = loggerStub.info.withArgs(
          '[llmo-8295] brand upsert skips create-only market provisioning',
        );
        expect(diagnostic).to.have.been.calledOnce;
        expect(upsert).to.have.been.calledBefore(diagnostic);
        expect(diagnostic.firstCall.args[1]).to.include({
          brandId: BRAND_UUID, reason: 'pending_requested',
        });
        expect(provision).to.not.have.been.called;
        expect(bare).to.not.have.been.called;
      });

      [null, 'live-workspace'].forEach((workspace) => {
        [409, 500].forEach((status) => {
          it(`does not log skipped provisioning for rejected upserts (status=${status}, workspace=${workspace})`, async () => {
            loggerStub.info.resetHistory();
            const existing = {
              id: BRAND_UUID,
              site_id: SITE_ID,
              status: 'active',
              semrush_sub_workspace_id: workspace,
            };
            const error = Object.assign(new Error('write rejected'), {
              status,
              ...(status === 409 ? { code: 'brand_status_demotion_not_allowed' } : {}),
            });
            const upsert = sandbox.stub().rejects(error);
            const provision = sandbox.stub();
            const bare = sandbox.stub();
            const empty = sandbox.stub();
            const controller = await buildController({
              upsertBrand: upsert,
              provisionBrandSubworkspace: provision,
              provisionBrandSubworkspaceBare: bare,
              emptyProvisionedWorkspace: empty,
            });
            const response = await controller.createBrandForOrg({
              ...context,
              params: { spaceCatId: ORGANIZATION_ID },
              data: { ...semrushData, status: 'pending', generatePrompts: true },
              dataAccess: {
                ...mockDataAccess,
                services: { postgrestClient: anchoredCreateClient(existing) },
              },
            });
            expect(response.status).to.equal(status);
            expect(upsert).to.have.been.calledOnce;
            expect(upsert.firstCall.args[0]).to.not.have.property('expectedSemrushSubWorkspaceId');
            const diagnostics = loggerStub.info.getCalls().filter(({ args }) => (
              /skips create-only market provisioning/.test(args[0])
            ));
            expect(diagnostics).to.be.empty;
            for (const effect of [provision, bare, empty]) {
              expect(effect).to.not.have.been.called;
            }
          });
        });
      });

      [undefined, 'active'].forEach((status) => {
        [
          ['missing primary URL', { urls: [] }, 'A primary URL is required'],
          ['missing model IDs', { semrushModelIds: [] }, 'semrushModelIds must list'],
        ].forEach(([label, invalid, message]) => {
          it(`retains strict draft re-save validation for ${label} (status=${status})`, async () => {
            const existing = {
              id: BRAND_UUID,
              site_id: SITE_ID,
              status: 'pending',
              created_by: 'llmo-slack-onboarding',
            };
            const client = anchoredCreateClient(existing);
            const upsert = sandbox.stub();
            const provision = sandbox.stub();
            const bare = sandbox.stub();
            const controller = await buildController({
              upsertBrand: upsert,
              provisionBrandSubworkspace: provision,
              provisionBrandSubworkspaceBare: bare,
            });
            const response = await controller.createBrandForOrg({
              ...context,
              params: { spaceCatId: ORGANIZATION_ID },
              data: {
                ...semrushData, status, generatePrompts: true, ...invalid,
              },
              dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
            });
            expect(response.status).to.equal(400);
            expect((await response.json()).message).to.include(message);
            expect(client.from).to.not.have.been.called;
            for (const effect of [upsert, provision, bare]) {
              expect(effect).to.not.have.been.called;
            }
          });
        });
      });

      [undefined, 'active', 'pending'].forEach((status) => {
        [true, false].forEach((withMarket) => {
          [false, true].forEach((shared) => {
            it(`keeps Slack draft enrichment pending without ${withMarket ? 'market' : 'bare'} side effects (status=${status}, shared=${shared})`, async () => {
              loggerStub.info.resetHistory();
              const existing = {
                id: BRAND_UUID,
                site_id: SITE_ID,
                status: 'pending',
                created_by: 'llmo-slack-onboarding',
                semrush_sub_workspace_id: null,
              };
              const owners = [{ id: BRAND_UUID }, ...(shared ? [{ id: 'sibling' }] : [])];
              const client = anchoredCreateClient(existing, owners);
              const provision = sandbox.stub().resolves({
                semrushSubWorkspaceId: 'unexpected-workspace',
                projectId: 123,
                geoTargetId: 2840,
                languageCode: 'en',
              });
              const bare = sandbox.stub().resolves({ semrushSubWorkspaceId: 'unexpected-workspace' });
              const upsert = sandbox.stub().resolves({
                id: BRAND_UUID,
                name: 'Slack Draft',
                status: 'pending',
                baseSiteId: SITE_ID,
                semrushSubWorkspaceId: null,
                createdBy: 'llmo-slack-onboarding',
              });
              const mirror = sandbox.stub().resolves(SITE_ID);
              const mapping = sandbox.stub().resolves();
              const link = sandbox.stub().resolves();
              const empty = sandbox.stub().resolves();
              const enqueue = sandbox.stub().resolves({ jobId: 'unexpected-job' });
              const controller = await buildController({
                provisionBrandSubworkspace: provision,
                provisionBrandSubworkspaceBare: bare,
                upsertBrand: upsert,
                ensureMarketSite: mirror,
                upsertMappingRow: mapping,
                linkSiteToLiveRows: link,
                emptyProvisionedWorkspace: empty,
                maybeEnqueueMarketGeneration: enqueue,
              });
              const response = await controller.createBrandForOrg({
                ...context,
                params: { spaceCatId: ORGANIZATION_ID },
                data: {
                  name: 'Slack Draft',
                  status,
                  ...(withMarket ? { ...semrushData, name: 'Slack Draft', generatePrompts: true } : {}),
                },
                dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
              });
              expect(response.status).to.equal(201);
              expect(await response.json()).to.include({
                id: BRAND_UUID,
                status: 'pending',
                baseSiteId: SITE_ID,
                semrushSubWorkspaceId: null,
                createdBy: 'llmo-slack-onboarding',
              }).and.not.have.property('promptGeneration');
              for (const effect of [provision, bare, mirror, mapping, link, empty, enqueue]) {
                expect(effect).to.not.have.been.called;
              }
              expect(upsert).to.have.been.calledOnce;
              expect(upsert.firstCall.args[0]).to.include({
                forceBrandId: BRAND_UUID, semrushSubWorkspaceId: null,
              });
              const diagnostic = loggerStub.info.withArgs(
                '[llmo-8295] brand upsert skips create-only market provisioning',
              );
              if (withMarket) {
                expect(diagnostic).to.have.been.calledOnce;
                expect(diagnostic.firstCall.args[1]).to.deep.equal({
                  organizationId: ORGANIZATION_ID,
                  brandId: BRAND_UUID,
                  reason: 'slack_draft_pending',
                  market: 'us',
                  languageCode: 'en',
                  generatePrompts: true,
                });
              } else {
                expect(diagnostic).to.not.have.been.called;
              }
            });
          });
        });
      });

      [undefined, 'active', 'pending'].forEach((status) => {
        [true, false].forEach((withMarket) => {
          ['none', 'free', 'occupied'].forEach((anchor) => {
            it(`keeps an unanchored Slack draft vendor-free with ${anchor} requested site (${withMarket ? 'market' : 'bare'}, status=${status})`, async () => {
              loggerStub.info.resetHistory();
              const existing = {
                id: BRAND_UUID,
                site_id: null,
                status: 'pending',
                created_by: 'llmo-slack-onboarding',
                semrush_sub_workspace_id: null,
              };
              const client = anchoredCreateClient(existing, anchor === 'occupied' ? [{ id: 'sibling' }] : []);
              const effects = Array.from({ length: 7 }, () => sandbox.stub());
              const [provision, bare, mirror, mapping, link, empty, enqueue] = effects;
              const upsert = sandbox.stub().resolves({
                id: BRAND_UUID,
                name: 'Slack Draft',
                status: 'pending',
                baseSiteId: anchor === 'none' ? null : SITE_ID,
                semrushSubWorkspaceId: null,
                createdBy: 'llmo-slack-onboarding',
              });
              const controller = await buildController({
                provisionBrandSubworkspace: provision,
                provisionBrandSubworkspaceBare: bare,
                upsertBrand: upsert,
                ensureMarketSite: mirror,
                upsertMappingRow: mapping,
                linkSiteToLiveRows: link,
                emptyProvisionedWorkspace: empty,
                maybeEnqueueMarketGeneration: enqueue,
              });
              const response = await controller.createBrandForOrg({
                ...context,
                params: { spaceCatId: ORGANIZATION_ID },
                data: {
                  name: 'Slack Draft',
                  status,
                  ...(anchor === 'none' ? {} : { baseSiteId: SITE_ID }),
                  ...(withMarket ? { ...semrushData, name: 'Slack Draft', generatePrompts: true } : {}),
                },
                dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
              });
              expect(response.status).to.equal(anchor === 'occupied' ? 409 : 201);
              const body = await response.json();
              if (anchor === 'occupied') {
                expect(body.code).to.equal('shared_site_not_eligible');
                expect(upsert).to.not.have.been.called;
              } else {
                expect(body).to.include({
                  id: BRAND_UUID,
                  status: 'pending',
                  baseSiteId: anchor === 'none' ? null : SITE_ID,
                }).and.not.have.property('provisioningDeferred');
                expect(upsert).to.have.been.calledOnce;
              }
              effects.forEach((effect) => expect(effect).to.not.have.been.called);
              const siteReads = client.from.getCalls().filter(({ args }) => args[0] === 'sites');
              expect(siteReads).to.have.lengthOf(anchor === 'none' ? 0 : 1);
              if (siteReads.length) {
                expect(siteReads[0].returnValue.eq).to.have.been.calledWith('id', SITE_ID);
                expect(client.rpc).to.have.been.calledOnceWith(
                  'wrpc_admit_brand_primary_binding',
                  sinon.match({
                    p_organization_id: ORGANIZATION_ID,
                    p_site_id: SITE_ID,
                    p_brand_id: BRAND_UUID,
                    p_expected_updated_at: '2026-01-01T00:00:00Z',
                  }),
                );
              }
            });
          });
        });
      });

      [undefined, 'active', 'pending'].forEach((status) => {
        [true, false].forEach((withMarket) => {
          it(`retains ordinary pending ${status === 'pending' ? 'deferral' : 'promotion provisioning'} (${withMarket ? 'market' : 'bare'}, status=${status})`, async () => {
            loggerStub.info.resetHistory();
            const pending = status === 'pending';
            const existing = {
              id: BRAND_UUID,
              site_id: SITE_ID,
              status: 'pending',
              created_by: 'human',
              semrush_sub_workspace_id: null,
            };
            const client = anchoredCreateClient(existing, [{ id: BRAND_UUID }]);
            const provision = sandbox.stub().resolves({
              semrushSubWorkspaceId: 'ordinary-workspace',
              projectId: 'ordinary-project',
              geoTargetId: 2840,
              languageCode: 'en',
            });
            const bare = sandbox.stub().resolves(bareSentinel);
            const upsert = sandbox.stub().resolves({
              id: BRAND_UUID,
              name: 'Ordinary Pending',
              baseSiteId: SITE_ID,
              status: pending ? 'pending' : 'active',
              semrushSubWorkspaceId: pending || !withMarket ? null : 'ordinary-workspace',
            });
            const mapping = sandbox.stub().resolves();
            const mirror = sandbox.stub().resolves(SITE_ID);
            const link = sandbox.stub().resolves();
            const controller = await buildController({
              provisionBrandSubworkspace: provision,
              provisionBrandSubworkspaceBare: bare,
              upsertBrand: upsert,
              upsertMappingRow: mapping,
              ensureMarketSite: mirror,
              linkSiteToLiveRows: link,
            });
            const response = await controller.createBrandForOrg({
              ...context,
              params: { spaceCatId: ORGANIZATION_ID },
              data: {
                name: 'Ordinary Pending',
                status,
                ...(withMarket ? {
                  ...semrushData, name: 'Ordinary Pending', generatePrompts: false,
                } : {}),
              },
              dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
            });
            // Only the bare activation starts an attempt (202); pending and market creates do not.
            const startsAttempt = !pending && !withMarket;
            expect(response.status).to.equal(startsAttempt ? 202 : 201);
            expect(await response.json()).to.include({
              id: BRAND_UUID,
              baseSiteId: SITE_ID,
              status: pending ? 'pending' : 'active',
              semrushSubWorkspaceId: pending || !withMarket ? null : 'ordinary-workspace',
            }).and.not.have.property('provisioningDeferred');
            expect(startEnqueueStub.callCount).to.equal(startsAttempt ? 1 : 0);
            expect(provision.callCount).to.equal(!pending && withMarket ? 1 : 0);
            expect(bare.callCount).to.equal(!pending && !withMarket ? 1 : 0);
            expect(mapping.callCount).to.equal(!pending && withMarket ? 1 : 0);
            // P1b: resolved before provisioning, then linked after the brand row is written.
            expect(mirror.callCount).to.equal(!pending && withMarket ? 2 : 0);
            expect(link.callCount).to.equal(0);
            expect(upsert.firstCall.args[0]).to.include({
              forceBrandId: BRAND_UUID,
              semrushSubWorkspaceId: pending || !withMarket ? null : 'ordinary-workspace',
            });
            if (pending || !withMarket) {
              expect(upsert.firstCall.args[0]).to.not.have.property('expectedSemrushSubWorkspaceId');
            } else {
              expect(upsert.firstCall.args[0]).to.have.property('expectedSemrushSubWorkspaceId', null);
            }
            const diagnostic = loggerStub.info.withArgs(
              '[llmo-8295] brand upsert skips create-only market provisioning',
            );
            expect(diagnostic.callCount).to.equal(pending && withMarket ? 1 : 0);
            if (pending && withMarket) {
              expect(diagnostic.firstCall.args[1].reason).to.equal('pending_requested');
            }
          });
        });
      });

      ['deleted', 'Active', 'invalid', null, '', false, 0, [], {}].forEach((status) => {
        [true, false].forEach((withMarket) => {
          it(`rejects unsupported provided status ${JSON.stringify(status)} before reads or ${withMarket ? 'market' : 'bare'} provisioning`, async () => {
            const existing = {
              id: BRAND_UUID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
            };
            const client = anchoredCreateClient(existing);
            const provision = sandbox.stub().resolves({ semrushSubWorkspaceId: 'new-workspace' });
            const bare = sandbox.stub().resolves({ semrushSubWorkspaceId: 'new-workspace' });
            const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
            const controller = await buildController({
              provisionBrandSubworkspace: provision,
              provisionBrandSubworkspaceBare: bare,
              upsertBrand: upsert,
              linkSiteToLiveRows: sandbox.stub().resolves(),
            });
            const response = await controller.createBrandForOrg({
              ...context,
              params: { spaceCatId: ORGANIZATION_ID },
              data: {
                name: 'New Brand',
                status,
                ...(withMarket ? {
                  urls: semrushData.urls, semrushMarket: semrushData.semrushMarket,
                } : {}),
              },
              dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
            });
            expect(response.status).to.equal(400);
            expect((await response.json()).message).to.equal("status must be one of 'active' or 'pending'");
            expect(mockDataAccess.Organization.findById).to.not.have.been.called;
            expect(client.from).to.not.have.been.called;
            expect(provision).to.not.have.been.called;
            expect(bare).to.not.have.been.called;
            expect(upsert).to.not.have.been.called;
          });
        });
      });

      [
        { semrushMarket: { market: 'us' }, urls: [{ value: 'https://acme.com' }] },
        { semrushMarket: { market: 'us', languageCode: 'en' }, urls: [] },
        { generatePrompts: true },
        {
          semrushMarket: { market: 'us', languageCode: 'en' },
          urls: [{ value: 'https://acme.com' }],
          generatePrompts: true,
          semrushModelIds: [],
        },
      ].forEach((invalid) => {
        it('returns a cheap malformed-create 400 before primary-site reads or provisioning', async () => {
          const client = anchoredCreateClient();
          const provision = sinon.stub();
          const provisionBare = sinon.stub();
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: provisionBare,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: {
              name: 'New Brand', baseSiteId: 'b2222222-2222-4222-b222-222222222222', ...invalid,
            },
            dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
            attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
          });
          expect(response.status).to.equal(400);
          expect(client.from).to.not.have.been.called;
          expect(provision).to.not.have.been.called;
          expect(provisionBare).to.not.have.been.called;
        });
      });

      [null, { id: BRAND_UUID, site_id: null, status: 'pending' }].forEach((existing) => {
        [true, false].forEach((withMarket) => {
          it(`rejects an occupied ${existing ? 'first' : 'new'} anchor before ${withMarket ? 'market' : 'bare'} provisioning`, async () => {
            const provision = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-new' });
            const provisionBare = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-new' });
            const upsert = sinon.stub().resolves({ id: BRAND_UUID });
            const controller = await buildController({
              provisionBrandSubworkspace: provision,
              provisionBrandSubworkspaceBare: provisionBare,
              upsertBrand: upsert,
            });
            const data = {
              ...semrushData, baseSiteId: 'b2222222-2222-4222-b222-222222222222',
            };
            if (!withMarket) {
              delete data.semrushMarket;
            }
            const response = await controller.createBrandForOrg({
              ...context,
              params: { spaceCatId: ORGANIZATION_ID },
              data,
              dataAccess: {
                ...mockDataAccess,
                services: { postgrestClient: anchoredCreateClient(existing) },
              },
              attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
            });
            expect(response.status).to.equal(409);
            expect(await response.json()).to.have.property('code', 'shared_site_not_eligible');
            expect(provision).to.not.have.been.called;
            expect(provisionBare).to.not.have.been.called;
            expect(upsert).to.not.have.been.called;
          });
        });
      });

      [true, false].forEach((includeSite) => {
        it(`rejects an occupied by-name promotion before provisioning ${includeSite ? 'with' : 'without'} an input anchor`, async () => {
          const siteId = 'b2222222-2222-4222-b222-222222222222';
          const provision = sinon.stub();
          const provisionBare = sinon.stub();
          const upsert = sinon.stub();
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: provisionBare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { name: 'New Brand', ...(includeSite ? { baseSiteId: siteId } : {}) },
            dataAccess: {
              ...mockDataAccess,
              services: {
                postgrestClient: anchoredCreateClient({
                  id: BRAND_UUID, site_id: siteId, status: 'pending',
                }),
              },
            },
            attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
          });
          expect(response.status).to.equal(409);
          expect(await response.json()).to.have.property('code', 'shared_site_not_eligible');
          expect(provision).to.not.have.been.called;
          expect(provisionBare).to.not.have.been.called;
          expect(upsert).to.not.have.been.called;
        });
      });

      [true, false].forEach((sameAnchor) => {
        it(`preserves an existing shared pending by-name anchor with ${sameAnchor ? 'unchanged' : 'ignored changed'} input`, async () => {
          const originalSite = 'b2222222-2222-4222-b222-222222222222';
          const existing = { id: BRAND_UUID, site_id: originalSite, status: 'pending' };
          const client = anchoredCreateClient(existing);
          const provision = sinon.stub();
          const provisionBare = sinon.stub();
          const upsert = sinon.stub().resolves({
            id: BRAND_UUID, baseSiteId: originalSite, status: 'pending',
          });
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: provisionBare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: {
              name: 'New Brand',
              status: 'pending',
              baseSiteId: sameAnchor ? originalSite : 'c3333333-3333-4333-b333-333333333333',
            },
            dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
            attributes: { authInfo: imsPersonAuthInfo() },
          });
          expect(response.status).to.equal(201);
          expect(await response.json()).to.include({ baseSiteId: originalSite, status: 'pending' });
          expect(upsert).to.have.been.calledOnce;
          expect(provision).to.not.have.been.called;
          expect(provisionBare).to.not.have.been.called;
          expect(client.from.withArgs('brands')).to.have.been.calledThrice;
          expect(client.from).to.not.have.been.calledWith('sites');
        });
      });

      [
        { withMarket: false, generatePrompts: false },
        { withMarket: true, generatePrompts: false },
        { withMarket: true, generatePrompts: true },
      ].forEach(({ withMarket, generatePrompts }) => {
        it(`preserves an active shared by-name upsert after rollback (${withMarket ? 'market' : 'bare'}, prompts=${generatePrompts})`, async () => {
          const existing = {
            id: BRAND_UUID,
            organization_id: ORGANIZATION_ID,
            name: 'New Brand',
            status: 'active',
            site_id: SITE_ID,
            semrush_sub_workspace_id: 'existing-workspace',
            updated_at: '2026-01-01T00:00:00Z',
          };
          const sibling = {
            id: 'c1111111-1111-4111-b111-111111111111',
            organization_id: ORGANIZATION_ID,
            site_id: SITE_ID,
            status: 'active',
            semrush_sub_workspace_id: 'sibling-workspace',
          };
          let persisted = { ...existing };
          const writes = sandbox.spy();
          const filters = [];
          const flagValues = { serenity: true, shared_primary_sites: false };
          const client = {
            from: sandbox.stub().callsFake((table) => {
              const query = {
                select: sandbox.stub().returnsThis(),
                eq: sandbox.stub().callsFake((...args) => {
                  filters.push([table, ...args]);
                  return query;
                }),
                neq: sandbox.stub().callsFake((...args) => {
                  filters.push([table, ...args]);
                  return query;
                }),
                in: sandbox.stub().returnsThis(),
                or: sandbox.stub().returnsThis(),
                delete: sandbox.stub().returnsThis(),
                order: sandbox.stub().returnsThis(),
                not: sandbox.stub().callsFake((...args) => {
                  filters.push([table, 'NOT', ...args]);
                  return query;
                }),
                is: sandbox.stub().returnsThis(),
                update: sandbox.stub().callsFake((row) => {
                  if (table === 'brands') {
                    writes(row);
                    persisted = { ...persisted, ...row };
                  }
                  return query;
                }),
                upsert: sandbox.stub().callsFake((row) => {
                  if (table === 'brands') {
                    writes(row);
                    persisted = { ...persisted, ...row };
                  }
                  return query;
                }),
                single: sandbox.stub().callsFake(async () => ({
                  data: { id: persisted.id, name: persisted.name }, error: null,
                })),
                maybeSingle: sandbox.stub().callsFake(async () => ({
                  data: { ...persisted }, error: null,
                })),
                then: (resolve) => {
                  const flagName = query.eq.args.find(([key]) => key === 'flag_name')?.[1];
                  let data = table === 'brands' ? [persisted, sibling].filter((row) => (
                    query.eq.args.every(([key, value]) => row[key] === value)
                    && query.neq.args.every(([key, value]) => row[key] !== value)
                  )) : [];
                  if (table === 'feature_flags') {
                    expect(flagValues).to.have.property(flagName);
                    data = [{
                      brand_id: null,
                      flag_value: flagValues[flagName],
                      updated_at: '2026-01-01T00:00:00Z',
                    }];
                  }
                  return resolve({
                    data,
                    error: null,
                    count: data.length,
                  });
                },
              };
              return query;
            }),
          };
          mockDataAccess.services.postgrestClient = stubBindingRpc(client);
          const provision = sandbox.stub().resolves({ semrushSubWorkspaceId: 'replacement-workspace' });
          const bare = sandbox.stub().resolves({ semrushSubWorkspaceId: 'replacement-workspace' });
          const mirror = sandbox.stub().resolves(SITE_ID);
          const storage = await import('../../src/support/brands-storage.js');
          const upsert = sinon.spy(storage.upsertBrand);
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: bare,
            ensureMarketSite: mirror,
            upsertBrand: upsert,
          });
          const infoCallsBefore = loggerStub.info.callCount;
          const response = await controller.createBrandForOrg({
            ...context,
            env: { ...context.env, AWS_ENV: 'test' },
            params: { spaceCatId: ORGANIZATION_ID },
            data: {
              name: existing.name,
              status: 'active',
              baseSiteId: SITE_ID,
              ...(withMarket ? {
                urls: [{ value: 'https://site1.com' }],
                semrushMarket: { market: 'us', languageCode: 'en' },
                generatePrompts,
                semrushModelIds: ['model-a'],
              } : {}),
            },
            dataAccess: mockDataAccess,
          });

          expect(response.status).to.equal(201);
          expect(await response.json()).to.include({
            id: BRAND_UUID,
            baseSiteId: SITE_ID,
            semrushSubWorkspaceId: 'existing-workspace',
            serenityActive: true,
          });
          expect(persisted).to.include(existing);
          expect(writes).to.have.been.calledOnce;
          expect(upsert.firstCall.args[0]).to.have.property('forceBrandId', BRAND_UUID);
          expect(upsert.firstCall.args[0]).to.not.have.property('semrushSubWorkspaceId');
          expect(provision).to.not.have.been.called;
          expect(bare).to.not.have.been.called;
          expect(mirror).to.not.have.been.called;
          const ignoredInputLogs = loggerStub.info.getCalls().slice(infoCallsBefore)
            .filter(({ args }) => args[0]
              === '[llmo-8295] brand upsert skips create-only market provisioning');
          expect(ignoredInputLogs).to.have.lengthOf(withMarket ? 1 : 0);
          if (withMarket) {
            expect(ignoredInputLogs[0].args[1]).to.deep.equal({
              organizationId: ORGANIZATION_ID,
              brandId: BRAND_UUID,
              reason: 'already_provisioned',
              market: 'us',
              languageCode: 'en',
              generatePrompts,
            });
          }
          expect(filters).to.deep.include(['brands', 'organization_id', ORGANIZATION_ID]);
          expect(filters).to.deep.include(['brands', 'name', existing.name]);
          expect(filters).to.deep.include(['brands', 'id', BRAND_UUID]);
          expect(mockDataAccess.services.postgrestClient.rpc).to.have.been.calledOnceWith(
            'wrpc_write_brand_primary_binding',
            sinon.match({
              p_brand_id: BRAND_UUID,
              p_organization_id: ORGANIZATION_ID,
              p_site_id: SITE_ID,
              p_status: 'active',
              p_expected_updated_at: existing.updated_at,
              p_environment: 'test',
            }),
          );
          expect(filters.some(([table, column]) => table === 'brands' && column === 'site_id'))
            .to.equal(false);
        });
      });

      it('fails an existing-name lookup before any provisioning or brand write', async () => {
        const query = mockDataAccess.services.postgrestClient.from();
        query.maybeSingle.resolves({ data: null, error: { message: 'lookup unavailable' } });
        mockDataAccess.services.postgrestClient.from.returns(query);
        const provision = sandbox.stub();
        const bare = sandbox.stub();
        const upsert = sandbox.stub();
        const controller = await buildController({
          provisionBrandSubworkspace: provision,
          provisionBrandSubworkspaceBare: bare,
          upsertBrand: upsert,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', status: 'active', baseSiteId: SITE_ID },
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(500);
        expect((await response.json()).message).to.not.include('lookup unavailable');
        expect(loggerStub.error).to.have.been.called;
        expect(provision).to.not.have.been.called;
        expect(bare).to.not.have.been.called;
        expect(upsert).to.not.have.been.called;
      });

      it('never empties an existing live workspace when a re-upsert fails', async () => {
        const existing = {
          id: BRAND_UUID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: 'live-workspace',
        };
        const bare = sandbox.stub();
        const provision = sandbox.stub();
        const empty = sandbox.stub();
        const upsert = sandbox.stub().rejects(new Error('brand save failed'));
        const controller = await buildController({
          provisionBrandSubworkspace: provision,
          provisionBrandSubworkspaceBare: bare,
          emptyProvisionedWorkspace: empty,
          upsertBrand: upsert,
        });
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', status: 'active', baseSiteId: SITE_ID },
          dataAccess: {
            ...mockDataAccess,
            services: { postgrestClient: anchoredCreateClient(existing) },
          },
        });
        expect(response.status).to.equal(500);
        expect(upsert).to.have.been.calledOnce;
        expect(upsert.firstCall.args[0]).to.have.property('forceBrandId', BRAND_UUID);
        expect(upsert.firstCall.args[0]).to.not.have.property('semrushSubWorkspaceId');
        expect(bare).to.not.have.been.called;
        expect(provision).to.not.have.been.called;
        expect(empty).to.not.have.been.called;
      });

      describe('on-request repair of a FAILED existing pointer (LLMO-8443 step D)', () => {
        const repairExisting = (over = {}) => ({
          id: BRAND_UUID,
          site_id: SITE_ID,
          status: 'active',
          semrush_sub_workspace_id: 'ws-failed',
          semrush_provisioning_status: 'failed',
          ...over,
        });
        const runRepair = async ({
          existing, env = {}, bare, data = {},
        }) => {
          const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
          const controller = await buildController({
            provisionBrandSubworkspace: sandbox.stub(),
            provisionBrandSubworkspaceBare: bare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            env: { ...context.env, ...env },
            params: { spaceCatId: ORGANIZATION_ID },
            data: {
              name: 'New Brand', status: 'active', baseSiteId: SITE_ID, ...data,
            },
            dataAccess: {
              ...mockDataAccess,
              services: { postgrestClient: anchoredCreateClient(existing) },
            },
          });
          return { response, upsert };
        };

        it('hands the exact failed pointer to the provisioning start (202) and keeps the pointer in the upsert', async () => {
          const bare = sandbox.stub().resolves(bareSentinel);

          const { response, upsert } = await runRepair({ existing: repairExisting(), bare });

          expect(response.status).to.equal(202);
          expect(startEnqueueStub).to.have.been.calledOnce;
          expect(startEnqueueStub.firstCall.args[1].sentinel).to.include({
            needsProvisioning: true, repairWorkspaceId: 'ws-failed',
          });
          // The row is never given a different pointer; an already-active brand keeps its status.
          expect(upsert.firstCall.args[0].semrushSubWorkspaceId).to.equal(null);
          expect(upsert.firstCall.args[0].brand.status).to.equal('active');
          expect(startEnqueueStub).to.have.been.calledAfter(upsert);
        });

        it('refuses a moved failed pointer with a 409 before any write', async () => {
          const conflict = Object.assign(new Error('moved'), { status: 409 });
          assertRepairStub.rejects(conflict);
          const bare = sandbox.stub().resolves(bareSentinel);

          const { response, upsert } = await runRepair({ existing: repairExisting(), bare });

          expect(response.status).to.equal(409);
          expect(assertRepairStub.firstCall.args[1]).to.include({
            organizationId: ORGANIZATION_ID, brandId: BRAND_UUID, repairWorkspaceId: 'ws-failed',
          });
          expect(upsert).to.not.have.been.called;
          expect(startEnqueueStub).to.not.have.been.called;
        });

        [
          ['a ready pointer', { semrush_provisioning_status: 'ready' }],
          ['a legacy pointer with no provisioning state', { semrush_provisioning_status: null }],
          ['a pending (live) attempt', { semrush_provisioning_status: 'pending' }],
        ].forEach(([label, over]) => {
          it(`never repairs ${label}`, async () => {
            const bare = sandbox.stub().resolves(bareSentinel);

            const { response } = await runRepair({ existing: repairExisting(over), bare });

            expect(response.status).to.equal(201);
            expect(bare).to.not.have.been.called;
            expect(startEnqueueStub).to.not.have.been.called;
          });
        });

        it('does not repair on the market-bearing create path', async () => {
          const bare = sandbox.stub().resolves(bareSentinel);

          await runRepair({
            existing: repairExisting(),
            bare,
            data: { semrushMarket: { market: 'us', languageCode: 'en' } },
          });

          expect(bare).to.not.have.been.called;
          expect(startEnqueueStub).to.not.have.been.called;
        });

        it('answers 503 before any write while paused', async () => {
          const bare = sandbox.stub().resolves(bareSentinel);

          const { response, upsert } = await runRepair({
            existing: repairExisting(), env: { SERENITY_ASYNC_PROVISIONING_PAUSED: 'true' }, bare,
          });

          expect(response.status).to.equal(503);
          expect(upsert).to.not.have.been.called;
          expect(startEnqueueStub).to.not.have.been.called;
        });
      });

      [
        { requestedStatus: 'pending', workspace: null, expectedStatus: 409 },
        { requestedStatus: 'active', workspace: 'live-workspace', expectedStatus: 201 },
      ].forEach(({ requestedStatus, workspace, expectedStatus }) => {
        it(`excludes ${requestedStatus} requests with workspace=${workspace} from provisioning admission despite a sibling`, async () => {
          const existing = {
            id: BRAND_UUID,
            site_id: SITE_ID,
            status: 'active',
            semrush_sub_workspace_id: workspace,
          };
          const sibling = {
            id: 'c1111111-1111-4111-b111-111111111111',
            site_id: SITE_ID,
            status: 'active',
            semrush_sub_workspace_id: 'sibling-workspace',
          };
          const client = anchoredCreateClient(existing, [existing, sibling]);
          const provision = sandbox.stub();
          const bare = sandbox.stub();
          const storage = await import('../../src/support/brands-storage.js');
          const upsert = requestedStatus === 'pending'
            ? sinon.spy(storage.upsertBrand)
            : sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: bare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { name: 'New Brand', status: requestedStatus },
            dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
          });
          expect(response.status).to.equal(expectedStatus);
          if (requestedStatus === 'pending') {
            expect((await response.json()).code).to.equal('brand_status_demotion_not_allowed');
          } else {
            expect(upsert.firstCall.args[0]).to.have.property('forceBrandId', BRAND_UUID);
            expect(upsert.firstCall.args[0]).to.not.have.property('semrushSubWorkspaceId');
          }
          expect(upsert).to.have.been.calledOnce;
          expect(upsert.firstCall.args[0].brand.status).to.equal(requestedStatus);
          expect(client.from).to.not.have.been.calledWith('sites');
          expect(client.from.withArgs('brands').callCount)
            .to.equal(requestedStatus === 'pending' ? 2 : 1);
          expect(provision).to.not.have.been.called;
          expect(bare).to.not.have.been.called;
        });
      });

      it('answers 503 semrushProvisioningPaused with no pending row and no enqueue while paused', async () => {
        const bare = sandbox.stub().resolves(bareSentinel);
        const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
        const provision = sandbox.stub();
        const controller = await buildController({
          provisionBrandSubworkspace: provision,
          provisionBrandSubworkspaceBare: bare,
          upsertBrand: upsert,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          env: { ...context.env, SERENITY_ASYNC_PROVISIONING_PAUSED: 'true' },
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', status: 'active', baseSiteId: SITE_ID },
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(503);
        expect(response.headers.get('retry-after')).to.equal('300');
        expect((await response.json()).error).to.equal('semrushProvisioningPaused');
        expect(upsert).to.not.have.been.called;
        expect(startEnqueueStub).to.not.have.been.called;
        // never the sync fallback
        expect(provision).to.not.have.been.called;
      });

      it('starts provisioning (202) for a new unanchored brand: pending row, NO pointer, persisted UUID', async () => {
        const bare = sandbox.stub().resolves(bareSentinel);
        const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: sandbox.stub(),
          provisionBrandSubworkspaceBare: bare,
          upsertBrand: upsert,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', status: 'active', baseSiteId: SITE_ID },
          dataAccess: mockDataAccess,
        });

        expect(response.status).to.equal(202);
        expect(await response.json()).to.include({
          jobId: 'job-1', jobType: 'serenity-provision-workspace', jobStatus: 'IN_PROGRESS',
        });
        expect(bare.firstCall.args[1].brandId).to.equal(BRAND_UUID);
        expect(bare.firstCall.args[1].onUnresolvedWorkspace).to.equal('enqueue');
        // AC1/R10: an accepted-but-unready workspace id is never persisted; a fresh row is pending.
        expect(upsert.firstCall.args[0]).to.include({
          forceBrandId: BRAND_UUID,
          semrushSubWorkspaceId: null,
        });
        expect(upsert.firstCall.args[0].brand.status).to.equal('pending');
        expect(upsert.firstCall.args[0]).to.not.have.property('expectedSemrushSubWorkspaceId');
        // The attempt starts only AFTER the row exists.
        expect(startEnqueueStub).to.have.been.calledAfter(upsert);
        expect(startEnqueueStub).to.have.been.calledOnce;
        expect(startEnqueueStub.firstCall.args[1]).to.include({
          organizationId: ORGANIZATION_ID,
          brandId: BRAND_UUID,
          parentWorkspaceId: 'parent-ws',
        });
        expect(startEnqueueStub.firstCall.args[1].sentinel).to.equal(bareSentinel);
      });

      [
        ['forwards the raw caller promise token, typed, without exchanging it', { 'x-promise-token': 'raw-caller-token' }, { promise_token: 'raw-caller-token' }],
        ['omits promiseToken when the caller sent none, so an IMS caller still mints', {}, undefined],
      ].forEach(([title, tokenHeaders, expected]) => {
        it(`bare create ${title}`, async () => {
          const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
          const controller = await buildController({
            provisionBrandSubworkspace: sandbox.stub(),
            provisionBrandSubworkspaceBare: sandbox.stub().resolves(bareSentinel),
            upsertBrand: upsert,
          });

          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { name: 'New Brand', status: 'active', baseSiteId: SITE_ID },
            pathInfo: { headers: { ...SEMRUSH_PAIR_HEADER, ...tokenHeaders } },
            dataAccess: mockDataAccess,
          });

          expect(response.status).to.equal(202);
          const params = startEnqueueStub.firstCall.args[1];
          if (expected) {
            expect(params.promiseToken).to.deep.equal(expected);
          } else {
            expect(params).to.not.have.property('promiseToken');
          }
        });
      });

      [true, false].forEach((withMarket) => {
        ['active', undefined].forEach((status) => {
          it(`provisions an active own-only anchor with its persisted UUID (${withMarket ? 'market' : 'bare'}, status=${status})`, async () => {
            const existing = {
              id: BRAND_UUID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
            };
            const client = anchoredCreateClient(existing, [existing]);
            const provision = sandbox.stub().resolves({ semrushSubWorkspaceId: 'new-workspace' });
            const bare = sandbox.stub().resolves(bareSentinel);
            const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
            const controller = await buildController({
              provisionBrandSubworkspace: provision,
              provisionBrandSubworkspaceBare: bare,
              upsertBrand: upsert,
              linkSiteToLiveRows: sandbox.stub().resolves(),
            });
            const response = await controller.createBrandForOrg({
              ...context,
              env: { ...context.env, AWS_ENV: 'test' },
              params: { spaceCatId: ORGANIZATION_ID },
              data: {
                name: 'New Brand',
                ...(status === undefined ? {} : { status }),
                ...(withMarket ? {
                  baseSiteId: 'b3333333-3333-4333-b333-333333333333',
                  urls: semrushData.urls,
                  semrushMarket: semrushData.semrushMarket,
                } : {}),
              },
              dataAccess: {
                ...mockDataAccess,
                services: { postgrestClient: client },
              },
            });
            expect(response.status).to.equal(withMarket ? 201 : 202);
            expect(startEnqueueStub.callCount).to.equal(withMarket ? 0 : 1);
            expect(withMarket ? provision : bare).to.have.been.calledOnce;
            expect(withMarket ? bare : provision).to.not.have.been.called;
            expect((withMarket ? provision : bare).firstCall.args[1].brandId).to.equal(BRAND_UUID);
            if (withMarket) {
              expect(provision.firstCall.args[1]).to.include({
                brandDomain: 'acme.com', primaryUrl: 'acme.com/path',
              });
            }
            expect(upsert.firstCall.args[0]).to.include({
              forceBrandId: BRAND_UUID,
              semrushSubWorkspaceId: withMarket ? 'new-workspace' : null,
            });
            expect(client.from.withArgs('brands')).to.have.been.calledOnce;
            expect(client.rpc).to.have.been.calledOnceWith(
              'wrpc_admit_brand_primary_binding',
              sinon.match({
                p_site_id: SITE_ID,
                p_brand_id: BRAND_UUID,
                p_expected_updated_at: '2026-01-01T00:00:00Z',
                p_provisioning: true,
                p_environment: 'test',
              }),
            );
            expect(upsert.firstCall.args[0].admission).to.include({
              expected_updated_at: '2026-01-01T00:00:00Z',
              qualification_revision: 'qualification-v1',
            });
            if (!withMarket) {
              // An existing active row keeps its status; no pointer is written before readiness.
              expect(upsert.firstCall.args[0].brand.status).to.not.equal('pending');
              expect(startEnqueueStub.firstCall.args[1].freshRow).to.equal(false);
            }
            expect(client.from.withArgs('sites')).to.have.been.calledOnce;
            expect(client.from.withArgs('sites').firstCall.returnValue.eq)
              .to.have.been.calledWith('id', SITE_ID);
          });
        });
      });

      [false, true].forEach((withMarket) => {
        async function createWithSavedSiteError(siteError) {
          const existing = {
            id: BRAND_UUID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
          };
          const client = anchoredCreateClient(existing, [existing]);
          const originalFrom = client.from;
          client.from = sandbox.stub().callsFake((table) => {
            const query = originalFrom(table);
            if (table === 'sites') {
              query.maybeSingle.resolves({
                data: null, error: siteError,
              });
            }
            return query;
          });
          const provision = sandbox.stub();
          const bare = sandbox.stub();
          const upsert = sandbox.stub();
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: bare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: {
              name: 'New Brand',
              status: 'active',
              ...(withMarket ? {
                urls: semrushData.urls, semrushMarket: semrushData.semrushMarket,
              } : {}),
            },
            dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
          });
          return {
            response, client, provision, bare, upsert,
          };
        }

        it(`rejects a foreign or missing saved site before ${withMarket ? 'market' : 'bare'} provisioning`, async () => {
          const {
            response, client, provision, bare, upsert,
          } = await createWithSavedSiteError(null);
          expect(response.status).to.equal(409);
          const body = await response.json();
          expect(body.code).to.equal('brand_site_org_mismatch');
          expect(body.message).to.include('brand "New Brand"');
          expect(client.from.withArgs('sites')).to.have.been.calledOnce;
          expect(client.from.withArgs('brands')).to.have.been.calledOnce;
          expect(provision).not.to.have.been.called;
          expect(bare).not.to.have.been.called;
          expect(upsert).not.to.have.been.called;
        });

        it(`sanitizes a saved-site lookup failure before ${withMarket ? 'market' : 'bare'} provisioning`, async () => {
          const {
            response, client, provision, bare, upsert,
          } = await createWithSavedSiteError({
            message: 'private-site-lookup-detail',
            details: 'private-site-lookup-detail',
            hint: 'private-site-lookup-detail',
          });
          expect(response.status).to.equal(503);
          const body = await response.json();
          expect(body).to.include({ code: 'shared_site_admission_unavailable', retryable: true });
          expect(body.message).to.equal('Primary-site admission is temporarily unavailable.');
          expect(response.headers.get('x-error')).to.equal(body.message);
          expect(JSON.stringify(body)).not.to.include('private-site-lookup-detail');
          expect(JSON.stringify(loggerStub.error.args)).not.to.include('private-site-lookup-detail');
          expect(client.from.withArgs('sites')).to.have.been.calledOnce;
          expect(client.from.withArgs('brands')).to.have.been.calledOnce;
          expect(provision).to.not.have.been.called;
          expect(bare).to.not.have.been.called;
          expect(upsert).to.not.have.been.called;
        });
      });

      [true, false].forEach((withMarket) => {
        it(`rejects an occupied active anchored brand with omitted status before ${withMarket ? 'market' : 'bare'} provisioning`, async () => {
          const existing = {
            id: BRAND_UUID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
          };
          const client = anchoredCreateClient(existing);
          const provision = sandbox.stub().resolves({ semrushSubWorkspaceId: 'new-workspace' });
          const bare = sandbox.stub().resolves({ semrushSubWorkspaceId: 'new-workspace' });
          const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: bare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: {
              name: 'New Brand',
              ...(withMarket ? {
                urls: semrushData.urls, semrushMarket: semrushData.semrushMarket,
              } : {}),
            },
            dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
          });
          expect(response.status).to.equal(409);
          expect((await response.json()).code).to.equal('shared_site_not_eligible');
          expect(provision).to.not.have.been.called;
          expect(bare).to.not.have.been.called;
          expect(upsert).to.not.have.been.called;
        });
      });

      it('preserves a flat active anchored re-save without new workspace admission', async () => {
        const existing = {
          id: BRAND_UUID, site_id: SITE_ID, status: 'active', semrush_sub_workspace_id: null,
        };
        const client = anchoredCreateClient(existing);
        const provision = sandbox.stub();
        const bare = sandbox.stub();
        const upsert = sandbox.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: provision,
          provisionBrandSubworkspaceBare: bare,
          upsertBrand: upsert,
          isSerenityActiveForOrg: sandbox.stub().resolves(false),
        });
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', status: 'active' },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
        });
        expect(response.status).to.equal(201);
        expect(client.from.withArgs('brands')).to.have.been.calledOnce;
        expect(provision).to.not.have.been.called;
        expect(bare).to.not.have.been.called;
      });

      describe('idempotent create (Idempotency-Key, LLMO-8443)', () => {
        const KEY = 'create-brand-attempt-1';
        const OTHER_ORG = '11111111-2222-4333-8444-555555555555';
        const EXISTING_ID = 'e0000000-0000-4000-8000-000000000001';
        const SITES = [
          ['market site', { ...semrushData, name: 'Idem Brand' }, 'provision'],
          ['bare site', { name: 'Idem Brand' }, 'bare'],
        ];

        // Answers brand lookups by id (replay) and by name (assertPrimarySiteAvailable)
        // separately, honouring the organization filter like PostgREST would.
        function idemClient({
          byId = {}, byName = null, idError = null, flagError = null,
        } = {}) {
          const lookups = { id: [], name: [], state: [] };
          const client = {
            lookups,
            from: sinon.stub().callsFake((table) => {
              const filters = {};
              const chain = {
                select: sinon.stub().returnsThis(),
                neq: sinon.stub().returnsThis(),
                eq: sinon.stub().callsFake((col, val) => {
                  filters[col] = val;
                  return chain;
                }),
                maybeSingle: sinon.stub().callsFake(async () => {
                  if (table !== 'brands') {
                    return { data: null, error: null };
                  }
                  if (filters.id !== undefined) {
                    if (filters.organization_id === undefined) {
                      // The provisioning-state read selects by id alone.
                      lookups.state.push({ ...filters });
                      return { data: byId[filters.id] || null, error: null };
                    }
                    lookups.id.push({ ...filters });
                    const row = byId[filters.id];
                    return {
                      data: row && row.organization_id === filters.organization_id ? row : null,
                      error: idError,
                    };
                  }
                  lookups.name.push({ ...filters });
                  return { data: byName, error: null };
                }),
                then: (resolve) => resolve({ data: [], count: 0, error: table === 'brands' ? null : flagError }),
              };
              return chain;
            }),
          };
          return client;
        }

        const row = (overrides) => ({
          id: EXISTING_ID,
          organization_id: ORGANIZATION_ID,
          name: 'Idem Brand',
          status: 'active',
          origin: 'human',
          ...overrides,
        });

        async function create({
          client, data, headers, orgId = ORGANIZATION_ID, env,
        }) {
          const provision = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1', projectId: null });
          const bare = sinon.stub().resolves(bareSentinel);
          const upsert = sinon.stub().resolves({ id: 'persisted', name: 'Idem Brand' });
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            provisionBrandSubworkspaceBare: bare,
            upsertBrand: upsert,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: orgId },
            data,
            pathInfo: { headers: { ...SEMRUSH_PAIR_HEADER, ...headers } },
            ...(env ? { env: { ...context.env, ...env } } : {}),
            dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
          });
          return {
            response, provision, bare, upsert,
          };
        }

        SITES.forEach(([label, data, which]) => {
          describe(`${label}`, () => {
            const provisioned = (r) => (which === 'provision' ? r.provision : r.bare);

            it('without a key mints a random id and never looks a brand up by id', async () => {
              const client = idemClient();
              const r = await create({ client, data });
              expect(r.response.status).to.equal(which === 'provision' ? 201 : 202);
              const { brandId } = provisioned(r).firstCall.args[1];
              expect(brandId).to.match(/^[0-9a-f-]{36}$/);
              expect(brandId).to.not.equal(deriveIdempotentBrandId(ORGANIZATION_ID, KEY));
              expect(r.upsert.firstCall.args[0].forceBrandId).to.equal(brandId);
              expect(client.lookups.id).to.have.length(0);
              if (which !== 'provision') {
                // No existing row: the helper may record a start failure on the row it created.
                expect(startEnqueueStub.firstCall.args[1].freshRow).to.equal(true);
                expect(r.upsert.firstCall.args[0].brand.status).to.equal('pending');
              }
            });

            it('with a key and no name match provisions under the derived id', async () => {
              const client = idemClient();
              const r = await create({ client, data, headers: { 'Idempotency-Key': KEY } });
              const derived = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
              expect(r.response.status).to.equal(which === 'provision' ? 201 : 202);
              expect(provisioned(r).firstCall.args[1].brandId).to.equal(derived);
              expect(r.upsert.firstCall.args[0].forceBrandId).to.equal(derived);
              expect(client.lookups.id).to.deep.equal([
                { organization_id: ORGANIZATION_ID, id: derived },
              ]);
            });

            it('with a key AND a different-id name match resolves to the existing id (no duplicate, no 409)', async () => {
              const client = idemClient({
                byName: {
                  id: EXISTING_ID, site_id: null, status: 'pending', semrush_sub_workspace_id: null,
                },
              });
              const r = await create({ client, data, headers: { 'Idempotency-Key': KEY } });
              expect(r.response.status).to.equal(which === 'provision' ? 201 : 202);
              expect(provisioned(r).calledOnce).to.equal(true);
              expect(provisioned(r).firstCall.args[1].brandId).to.equal(EXISTING_ID);
              expect(r.upsert.calledOnce).to.equal(true);
              expect(r.upsert.firstCall.args[0].forceBrandId).to.equal(EXISTING_ID);
            });

            it('re-applies the create to an already-created brand: no re-provisioning, children re-synced', async () => {
              const derived = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
              const client = idemClient({
                byId: { [derived]: row({ id: derived, name: data.name }) },
                byName: {
                  id: derived, status: 'active', semrush_sub_workspace_id: 'ws-1', name: data.name,
                },
              });
              const r = await create({ client, data, headers: { 'idempotency-key': KEY } });
              expect(r.response.status).to.equal(201);
              expect(r.response.headers.get('idempotent-replayed')).to.equal('true');
              expect(r.provision).to.not.have.been.called;
              expect(r.bare).to.not.have.been.called;
              expect(r.upsert).to.have.been.calledOnce;
            });

            it('a keyed retry after a failed first write re-runs the write instead of replaying a partial brand', async () => {
              const derived = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
              const client = idemClient({
                byId: { [derived]: row({ id: derived, name: data.name, status: 'pending' }) },
                byName: {
                  id: derived, status: 'pending', semrush_sub_workspace_id: null, name: data.name,
                },
              });
              const r = await create({ client, data, headers: { 'idempotency-key': KEY } });
              expect(r.response.headers.get('idempotent-replayed')).to.equal('true');
              expect(r.upsert).to.have.been.calledOnce;
              expect(r.upsert.firstCall.args[0].forceBrandId).to.equal(derived);
            });

            it('a keyed retry of a brand stored pending (no anchor site) with a bound sub-workspace does not provision again', async () => {
              const derived = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
              const client = idemClient({
                byId: { [derived]: row({ id: derived, name: data.name, status: 'pending' }) },
                byName: {
                  id: derived,
                  status: 'pending',
                  semrush_sub_workspace_id: 'ws-bound',
                  name: data.name,
                },
              });
              const r = await create({ client, data, headers: { 'idempotency-key': KEY } });
              expect(r.response.status).to.equal(201);
              expect(r.response.headers.get('idempotent-replayed')).to.equal('true');
              expect(r.provision).to.not.have.been.called;
              expect(r.bare).to.not.have.been.called;
              expect(r.upsert).to.have.been.calledOnce;
              const args = r.upsert.firstCall.args[0];
              expect(args).to.not.have.property('forceBrandId');
              expect(args).to.not.have.property('semrushSubWorkspaceId');
            });
          });
        });

        describe('replay of an in-flight provisioning attempt (AC7)', () => {
          const derived = () => deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
          const pendingRow = (overrides) => row({
            id: derived(),
            status: 'pending',
            semrush_provisioning_status: 'pending',
            semrush_provisioning_attempt_id: 'attempt-1',
            semrush_provisioning_job_id: 'job-live',
            semrush_provisioning_started_at: new Date().toISOString(),
            ...overrides,
          });
          const replay = (client, env) => create({
            client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': KEY }, env,
          });
          const expectNothingStarted = (r) => {
            expect(startEnqueueStub).to.not.have.been.called;
            expect(r.bare).to.not.have.been.called;
            expect(r.provision).to.not.have.been.called;
            expect(r.upsert).to.not.have.been.called;
          };

          it('returns 202 with the live job so the poller keeps working', async () => {
            const client = idemClient({ byId: { [derived()]: pendingRow() } });
            const r = await replay(client);
            expect(r.response.status).to.equal(202);
            expect(r.response.headers.get('idempotent-replayed')).to.equal('true');
            const body = await r.response.json();
            expect(body).to.include({
              id: derived(),
              status: 'pending',
              semrushProvisioningStatus: 'pending',
              jobId: 'job-live',
              jobType: 'serenity-provision-workspace',
              jobStatus: 'IN_PROGRESS',
            });
            expectNothingStarted(r);
          });

          it('is not refused by the operator pause switch (it writes nothing)', async () => {
            const client = idemClient({ byId: { [derived()]: pendingRow() } });
            const r = await replay(client, { SERENITY_ASYNC_PROVISIONING_PAUSED: 'true' });
            expect(r.response.status).to.equal(202);
            expect((await r.response.json()).jobId).to.equal('job-live');
            expectNothingStarted(r);
          });

          it('answers a retriable 503 while the job id is not persisted yet', async () => {
            const client = idemClient({
              byId: {
                [derived()]: pendingRow({
                  semrush_provisioning_job_id: null,
                  semrush_provisioning_started_at: new Date().toISOString(),
                }),
              },
            });
            const r = await replay(client);
            expect(r.response.status).to.equal(503);
            expect(r.response.headers.get('retry-after')).to.equal('2');
            const body = await r.response.json();
            expect(body.error).to.equal('provisioning_job_not_ready');
            expect(body).to.not.have.property('jobId');
            expectNothingStarted(r);
          });

          ['ready', 'failed'].forEach((terminal) => {
            it(`keeps 201 with the ${terminal} DTO and no job for a terminal attempt`, async () => {
              const client = idemClient({
                byId: {
                  [derived()]: pendingRow({
                    status: terminal === 'ready' ? 'active' : 'pending',
                    semrush_provisioning_status: terminal,
                    semrush_provisioning_job_id: 'job-done',
                  }),
                },
              });
              const r = await replay(client);
              expect(r.response.status).to.equal(201);
              expect(r.response.headers.get('idempotent-replayed')).to.equal('true');
              const body = await r.response.json();
              expect(body.semrushProvisioningStatus).to.equal(terminal);
              expect(body).to.not.have.property('jobId');
              expect(client.lookups.state).to.have.length(0);
              expectNothingStarted(r);
            });
          });

          it('does not replay a deleted brand even if it carries a pending attempt', async () => {
            const client = idemClient({
              byId: { [derived()]: pendingRow({ status: 'deleted' }) },
            });
            const r = await replay(client);
            expect(r.response.status).to.equal(202);
            expect(r.response.headers.get('idempotent-replayed')).to.equal(null);
            expect((await r.response.json()).jobId).to.equal('job-1');
            expect(startEnqueueStub).to.have.been.calledOnce;
          });
          const minutesAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();

          it('answers 503 for a FRESH job-less attempt (inside the staleness window)', async () => {
            const client = idemClient({
              byId: {
                [derived()]: pendingRow({
                  semrush_provisioning_job_id: null,
                  semrush_provisioning_started_at: minutesAgo(1),
                }),
              },
            });
            const r = await replay(client);
            expect(r.response.status).to.equal(503);
            expectNothingStarted(r);
          });

          it('does not 503 a STALE job-less attempt: the create path runs and reclaims it', async () => {
            const stale = pendingRow({
              semrush_provisioning_job_id: null,
              semrush_provisioning_started_at: minutesAgo(11),
            });
            const client = idemClient({ byId: { [derived()]: stale }, byName: stale });
            const r = await replay(client);
            expect(r.response.status).to.equal(202);
            expect(r.response.headers.get('idempotent-replayed')).to.equal(null);
            expect((await r.response.json()).jobId).to.equal('job-1');
            expect(startEnqueueStub).to.have.been.calledOnce;
            expect(startEnqueueStub.firstCall.args[1].brandId).to.equal('persisted');
          });

          it('reclaims a STALE attempt that does have a job id instead of replaying it forever', async () => {
            const stale = pendingRow({ semrush_provisioning_started_at: minutesAgo(30) });
            const client = idemClient({ byId: { [derived()]: stale }, byName: stale });
            const r = await replay(client);
            expect(r.response.status).to.equal(202);
            expect(r.response.headers.get('idempotent-replayed')).to.equal(null);
            expect((await r.response.json()).jobId).to.equal('job-1');
            expect(startEnqueueStub).to.have.been.calledOnce;
          });
        });

        describe('a refused provisioning request writes nothing (F1/F2)', () => {
          const pendingBrand = (startedAt) => row({
            status: 'pending',
            semrush_sub_workspace_id: null,
            semrush_provisioning_status: 'pending',
            semrush_provisioning_attempt_id: 'attempt-1',
            semrush_provisioning_started_at: startedAt,
          });
          const minutesAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();
          const existingClient = (brand) => idemClient({
            byId: { [EXISTING_ID]: brand }, byName: brand,
          });

          it('400s a create without the semrush promise-pair header before any write', async () => {
            const client = idemClient();
            const r = await create({
              client, data: { name: 'Idem Brand' }, headers: { 'x-promise-audience': '' },
            });
            expect(r.response.status).to.equal(400);
            expect((await r.response.json()).message).to.equal(
              'Semrush provisioning requires the x-promise-audience: semrush header',
            );
            expect(r.upsert).to.not.have.been.called;
            expect(startEnqueueStub).to.not.have.been.called;
          });

          it('409s a live pending attempt before upsertBrand touches the row', async () => {
            const r = await create({
              client: existingClient(pendingBrand(minutesAgo(1))),
              data: { name: 'Idem Brand', competitors: [] },
            });
            expect(r.response.status).to.equal(409);
            expect((await r.response.json()).code).to.equal('semrushProvisioningInProgress');
            expect(r.upsert).to.not.have.been.called;
            expect(startEnqueueStub).to.not.have.been.called;
          });

          it('409s a live activate attempt on an active NULL-pointer brand before any write', async () => {
            const r = await create({
              client: existingClient({ ...pendingBrand(minutesAgo(1)), status: 'active' }),
              data: { name: 'Idem Brand' },
            });
            expect(r.response.status).to.equal(409);
            expect(r.upsert).to.not.have.been.called;
          });

          it('lets a STALE pending attempt through to the reclaiming start', async () => {
            const r = await create({
              client: existingClient(pendingBrand(minutesAgo(11))),
              data: { name: 'Idem Brand' },
            });
            expect(r.response.status).to.equal(202);
            expect(r.upsert).to.have.been.calledOnce;
            expect(startEnqueueStub).to.have.been.calledOnce;
          });
        });

        it('answers 409 when the key is reused with a different brand name', async () => {
          const derived = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
          const client = idemClient({ byId: { [derived]: row({ id: derived, name: 'First Brand' }) } });
          const r = await create({
            client, data: { name: 'Second Brand' }, headers: { 'Idempotency-Key': KEY },
          });
          expect(r.response.status).to.equal(409);
          expect(r.response.headers.get('idempotent-replayed')).to.equal(null);
          const body = await r.response.json();
          expect(body.error).to.equal('idempotencyKeyReused');
          expect(JSON.stringify(body)).to.not.include('First Brand');
          expect(r.bare).to.not.have.been.called;
          expect(r.upsert).to.not.have.been.called;
        });

        ['deleted', 'ignored'].forEach((status) => {
          it(`never replays or resurrects a ${status} brand: the key is dropped and a plain create runs`, async () => {
            const derived = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
            const client = idemClient({
              byId: { [derived]: row({ id: derived, status, name: 'Gone Brand' }) },
            });
            const r = await create({
              client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': KEY },
            });
            expect(r.response.status).to.equal(202);
            expect(r.response.headers.get('idempotent-replayed')).to.equal(null);
            expect((await r.response.json()).name).to.equal('Idem Brand');
            const { brandId } = r.bare.firstCall.args[1];
            expect(brandId).to.not.equal(derived);
            expect(r.upsert.firstCall.args[0].forceBrandId).to.equal(brandId);
          });
        });

        it('a deleted tombstone does not stop a same-name match from winning', async () => {
          const derived = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
          const client = idemClient({
            byId: { [derived]: row({ id: derived, status: 'deleted' }) },
            byName: {
              id: EXISTING_ID, site_id: null, status: 'pending', semrush_sub_workspace_id: null,
            },
          });
          const r = await create({
            client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': KEY },
          });
          expect(r.bare.firstCall.args[1].brandId).to.equal(EXISTING_ID);
        });

        it('isolates keys per organization', async () => {
          // The same key derives a different id per org, and the lookup is org-scoped, so
          // another org's brand cannot be addressed or replayed.
          const otherOrgId = deriveIdempotentBrandId(OTHER_ORG, KEY);
          const ownId = deriveIdempotentBrandId(ORGANIZATION_ID, KEY);
          expect(otherOrgId).to.not.equal(ownId);
          const client = idemClient({
            byId: {
              [otherOrgId]: row({ id: otherOrgId, organization_id: OTHER_ORG, name: 'Secret' }),
              // Even a row that sits exactly at this org's derived id but belongs to another
              // org is invisible to the org-scoped lookup.
              [ownId]: row({ id: ownId, organization_id: OTHER_ORG, name: 'Secret' }),
            },
          });
          const r = await create({
            client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': KEY },
          });
          expect(r.response.status).to.equal(202);
          expect(JSON.stringify(await r.response.json())).to.not.include('Secret');
          expect(client.lookups.id[0].organization_id).to.equal(ORGANIZATION_ID);
          expect(r.bare).to.have.been.calledOnce;
        });

        ['', '   '].forEach((blank) => {
          it(`treats a blank key (${JSON.stringify(blank)}) as no key`, async () => {
            const client = idemClient();
            const r = await create({
              client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': blank },
            });
            expect(r.response.status).to.equal(202);
            expect(client.lookups.id).to.have.length(0);
            const { brandId } = r.bare.firstCall.args[1];
            expect(brandId).to.not.equal(deriveIdempotentBrandId(ORGANIZATION_ID, blank));
          });
        });

        it('trims the key, so padded and bare keys address the same brand', async () => {
          const client = idemClient();
          const r = await create({
            client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': `  ${KEY}  ` },
          });
          expect(r.bare.firstCall.args[1].brandId)
            .to.equal(deriveIdempotentBrandId(ORGANIZATION_ID, KEY));
        });

        it('accepts a 256-character key and rejects a 257-character key before any work', async () => {
          const ok = await create({
            client: idemClient(), data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': 'k'.repeat(256) },
          });
          expect(ok.response.status).to.equal(202);

          const client = idemClient();
          const r = await create({
            client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': 'k'.repeat(257) },
          });
          expect(r.response.status).to.equal(400);
          expect((await r.response.json()).message).to.equal('Idempotency-Key must not exceed 256 characters');
          expect(client.lookups.id).to.have.length(0);
          expect(r.bare).to.not.have.been.called;
          expect(r.upsert).to.not.have.been.called;
        });

        it('fails closed when the replay lookup errors (no create is attempted)', async () => {
          const client = idemClient({ idError: { message: 'db down' } });
          const r = await create({
            client, data: { name: 'Idem Brand' }, headers: { 'Idempotency-Key': KEY },
          });
          expect(r.response.status).to.be.at.least(500);
          expect(r.bare).to.not.have.been.called;
          expect(r.upsert).to.not.have.been.called;
        });

        it('does not force the derived id onto a deferred (pending) create', async () => {
          const client = idemClient();
          const r = await create({
            client,
            data: { name: 'Idem Brand', status: 'pending' },
            headers: { 'Idempotency-Key': KEY },
          });
          expect(r.response.status).to.equal(201);
          expect(r.bare).to.not.have.been.called;
          expect(r.upsert.firstCall.args[0].forceBrandId).to.equal(null);
        });
      });

      it('provisions the sub-workspace then creates the brand bound to it (201)', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub.calledOnce).to.equal(true);
        const provisionArgs = provisionStub.firstCall.args[1];
        expect(provisionArgs.market).to.equal('us');
        expect(provisionArgs.languageCode).to.equal('en');
        expect(provisionArgs.brandDomain).to.equal('acme.com');
        expect(provisionArgs.brandName).to.equal('New Brand');
        expect(provisionArgs.modelIds).to.deep.equal(['model-a', 'model-b']);
        // provisioning happens before the row is written, and its outputs are
        // persisted onto the row.
        expect(upsertStub.calledOnce).to.equal(true);
        expect(upsertStub.calledAfter(provisionStub)).to.equal(true);
        const upsertArgs = upsertStub.firstCall.args[0];
        expect(upsertArgs.forceBrandId).to.equal(provisionArgs.brandId);
        expect(upsertArgs.semrushSubWorkspaceId).to.equal('ws-1');
      });

      it('returns publishPending when the initial market is not confirmed live', async () => {
        const provisionStub = sinon.stub().resolves({
          semrushSubWorkspaceId: 'ws-1', publishPending: true,
        });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(await response.json()).to.include({ publishPending: true });
      });

      it('surfaces a duplicate-active-brand rejection as a 409 with its code (LLMO-7284 AC13)', async () => {
        // End-to-end seam the missing IT would otherwise cover: a typed 409 thrown by
        // upsertBrand must reach the client as a 409 body carrying brand_duplicate_active_name.
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const dupErr = Object.assign(
          new Error('An active brand named "Acme Inc" already exists in this organization'),
          { status: 409, code: 'brand_duplicate_active_name' },
        );
        const upsertStub = sinon.stub().rejects(dupErr);
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(409);
        const body = await response.json();
        expect(body.code).to.equal('brand_duplicate_active_name');
      });

      it('writes the mapping row for the initial market after the brand row is persisted', async () => {
        const provisionStub = sinon.stub().resolves({
          semrushSubWorkspaceId: 'ws-1', projectId: 'proj-initial', geoTargetId: 2840, languageCode: 'en',
        });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const upsertMappingRowStub = sinon.stub().resolves();
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          upsertMappingRow: upsertMappingRowStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(upsertMappingRowStub).to.have.been.calledOnce;
        // Runs AFTER the brand row is persisted — provisionBrandSubworkspace runs
        // against a throwaway id before the row exists, so it cannot write this
        // itself (the FK requires a persisted brand).
        expect(upsertMappingRowStub.calledAfter(upsertStub)).to.equal(true);
        const [, slice] = upsertMappingRowStub.firstCall.args;
        expect(slice).to.deep.equal({
          brandId: provisionStub.firstCall.args[1].brandId,
          semrushProjectId: 'proj-initial',
          geoTargetId: 2840,
          languageCode: 'en',
          workspaceId: 'ws-1',
          siteId: '5175e000-0000-4000-8000-00000000000a',
          organizationId: ORGANIZATION_ID,
        });
        expect(upsertMappingRowStub.firstCall.args[3]).to.deep.equal({ requireComplete: true, caller: 'brands.create' });
      });

      it('does NOT write a mapping row when provisioning returns no initial project id', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const upsertMappingRowStub = sinon.stub().resolves();
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          upsertMappingRow: upsertMappingRowStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(upsertMappingRowStub).to.not.have.been.called;
      });

      describe('async prompt generation (flag-gated)', () => {
        async function buildAsyncController({
          provisionBrandSubworkspace, maybeEnqueueMarketGeneration,
        }) {
          const Mocked = await esmock('../../src/controllers/brands.js', {
            '../../src/support/serenity/brand-provisioning.js': {
              provisionBrandSubworkspace,
              provisionBrandSubworkspaceBare: sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-bare' }),
            },
            '../../src/support/serenity/site-linkage.js': {
              ensureMarketSite: sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a'),
            },
            '../../src/support/serenity/serenity-active.js': {
              isSerenityActiveForOrg: sinon.stub().resolves(true),
            },
            '../../src/support/brands-storage.js': {
              upsertBrand: sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' }),
            },
            '../../src/support/serenity/mapping-rows.js': {
              upsertMappingRow: sinon.stub().resolves(),
              linkSiteToLiveRows: sinon.stub().resolves(),
            },
            '../../src/support/serenity/async-prompt-gen.js': { maybeEnqueueMarketGeneration },
            '../../src/support/utils.js': { resolveSemrushImsToken: sinon.stub().resolves('semrush-tok') },
            '../../src/support/serenity/rest-transport.js': { createSerenityTransport: sinon.stub().returns({}) },
          });
          return Mocked.default(context, loggerStub, mockEnv);
        }

        const asyncReq = (env) => ({
          ...context,
          env,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData, generatePrompts: true },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        it('flag ON: skips synchronous generateTopics and annotates the 201 body with the handle', async () => {
          const provisionStub = sinon.stub().resolves({
            semrushSubWorkspaceId: 'ws-1', projectId: 'proj-1', geoTargetId: 2840, languageCode: 'en',
          });
          const enqueueStub = sinon.stub().resolves({ jobId: 'gen-b', status: 'provisioning', reused: false });
          const controller = await buildAsyncController({
            provisionBrandSubworkspace: provisionStub, maybeEnqueueMarketGeneration: enqueueStub,
          });

          const response = await controller.createBrandForOrg(asyncReq({ SERENITY_ASYNC_PROMPT_GEN: 'true' }));

          expect(response.status).to.equal(201);
          expect(provisionStub.firstCall.args[1].generateTopics).to.equal(false);
          expect(enqueueStub).to.have.been.calledOnce;
          const body = await response.json();
          expect(body.promptGeneration).to.deep.equal({ jobId: 'gen-b', status: 'provisioning', reused: false });
        });

        it('flag ON: an enqueue failure is non-fatal — the brand still returns 201 without a handle', async () => {
          const provisionStub = sinon.stub().resolves({
            semrushSubWorkspaceId: 'ws-1', projectId: 'proj-1', geoTargetId: 2840, languageCode: 'en',
          });
          const enqueueStub = sinon.stub().rejects(new Error('sqs down'));
          const controller = await buildAsyncController({
            provisionBrandSubworkspace: provisionStub, maybeEnqueueMarketGeneration: enqueueStub,
          });

          const response = await controller.createBrandForOrg(asyncReq({ SERENITY_ASYNC_PROMPT_GEN: 'true' }));

          expect(response.status).to.equal(201);
          const body = await response.json();
          expect(body.promptGeneration).to.equal(undefined);
        });

        it('flag OFF: preserves synchronous generateTopics and never enqueues', async () => {
          const provisionStub = sinon.stub().resolves({
            semrushSubWorkspaceId: 'ws-1', projectId: 'proj-1', geoTargetId: 2840, languageCode: 'en',
          });
          const enqueueStub = sinon.stub().resolves(null);
          const controller = await buildAsyncController({
            provisionBrandSubworkspace: provisionStub, maybeEnqueueMarketGeneration: enqueueStub,
          });

          const response = await controller.createBrandForOrg(asyncReq({}));

          expect(response.status).to.equal(201);
          expect(provisionStub.firstCall.args[1].generateTopics).to.equal(true);
          expect(enqueueStub).to.not.have.been.called;
        });
      });

      describe('first-market generation promise handoff (LLMO-8700)', () => {
        const PROMISE_HEADERS = { 'x-promise-token': 'incoming-promise' };
        let exchangeToken;
        let mintFromBearer;
        let createImsClient;
        let provision;
        let upsert;
        let enqueue;

        beforeEach(() => {
          exchangeToken = provisioningSandbox.stub().resolves({
            access_token: 'semrush-access-1',
            promise_token: 'rotated-promise-1',
            promise_token_expires_in: 3600,
            token_type: 'promise_token',
          });
          mintFromBearer = provisioningSandbox.stub().rejects(new Error('must not mint from the request bearer'));
          createImsClient = provisioningSandbox.stub(ImsPromiseClient, 'createFrom').returns({
            exchangeToken, getPromiseToken: mintFromBearer,
          });
          provision = provisioningSandbox.stub().resolves({
            semrushSubWorkspaceId: 'ws-1', projectId: 'proj-1', geoTargetId: 2840, languageCode: 'en',
          });
          upsert = provisioningSandbox.stub().resolves({ id: 'forced-id', name: 'New Brand' });
          enqueue = provisioningSandbox.stub().resolves({ jobId: 'gen-1', status: 'provisioning', reused: false });
        });

        // The default context authenticates with a SpaceCat session JWT, which IMS cannot exchange.
        const createRequest = ({ headers = {}, data = {}, ...overrides } = {}) => ({
          ...context,
          env: { SEMRUSH_PROJECTS_BASE_URL: 'https://gw.example' },
          pathInfo: { headers: { ...context.pathInfo.headers, ...headers } },
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData, generatePrompts: true, ...data },
          dataAccess: mockDataAccess,
          ...overrides,
        });

        it('refuses an unresolvable Site for a serenity_v2 org without consuming the promise token', async () => {
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertMappingRow: provisioningSandbox.stub().resolves(),
            upsertBrand: upsert,
            maybeEnqueueMarketGeneration: enqueue,
          });
          const findByBaseURL = sinon.stub().resolves({ getOrganizationId: () => 'another-org' });

          const response = await controller.createBrandForOrg(createRequest({
            headers: PROMISE_HEADERS,
            dataAccess: { ...mockDataAccess, Site: { ...mockDataAccess.Site, findByBaseURL } },
          }));

          expect(response.status).to.equal(400);
          expect(await response.json()).to.include({ error: 'siteUnresolved' });
          expect(exchangeToken).not.to.have.been.called;
          expect(provision).not.to.have.been.called;
        });

        [
          {
            label: 'with a token type',
            tokenType: 'promise_token',
            expected: { promise_token: 'rotated-promise-1', expires_in: 3600, token_type: 'promise_token' },
          },
          {
            label: 'without a token type',
            tokenType: undefined,
            expected: { promise_token: 'rotated-promise-1', expires_in: 3600 },
          },
        ].forEach(({ label, tokenType, expected }) => {
          it(`exchanges the session caller's promise once and hands the rotation to the worker (${label})`, async () => {
            exchangeToken.resolves({
              access_token: 'semrush-access-1',
              promise_token: 'rotated-promise-1',
              promise_token_expires_in: 3600,
              ...(tokenType ? { token_type: tokenType } : {}),
            });
            const controller = await buildController({
              provisionBrandSubworkspace: provision,
              upsertMappingRow: provisioningSandbox.stub().resolves(),
              upsertBrand: upsert,
              maybeEnqueueMarketGeneration: enqueue,
            });

            const response = await controller.createBrandForOrg(createRequest({
              headers: PROMISE_HEADERS,
            }));

            expect(response.status).to.equal(201);
            expect(createImsClient).to.have.been.calledOnce;
            expect(createImsClient.firstCall.args[1])
              .to.equal(ImsPromiseClient.CLIENT_TYPE.CONSUMER);
            expect(createImsClient.firstCall.args[2]).to.deep.equal({
              pair: ImsPromiseClient.PROMISE_PAIR.SEMRUSH,
            });
            expect(exchangeToken).to.have.been.calledOnce;
            expect(exchangeToken.firstCall.args[0]).to.equal('incoming-promise');
            expect(exchangeToken).to.have.been.calledBefore(provision);
            expect(provision.firstCall.args[1].imsToken).to.equal('semrush-access-1');
            expect(enqueue).to.have.been.calledOnce;
            expect(enqueue.firstCall.args[1].producerParams.promiseToken).to.deep.equal(expected);
            expect(mintFromBearer).to.not.have.been.called;
            expect((await response.json()).promptGeneration).to.deep.equal({
              jobId: 'gen-1', status: 'provisioning', reused: false,
            });
          });
        });

        it('passes the admitted base site to generation and enqueues only after the brand row is persisted', async () => {
          const baseSiteId = 'b2222222-2222-4222-b222-222222222222';
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertMappingRow: provisioningSandbox.stub().resolves(),
            upsertBrand: upsert,
            maybeEnqueueMarketGeneration: enqueue,
          });

          const response = await controller.createBrandForOrg(createRequest({
            headers: PROMISE_HEADERS,
            data: { baseSiteId },
          }));

          expect(response.status).to.equal(201);
          expect(enqueue).to.have.been.calledOnce;
          expect(enqueue.firstCall.args[1].producerParams.siteId).to.equal(baseSiteId);
          expect(enqueue).to.have.been.calledAfter(upsert);
        });

        it('enqueues no generation when the brand upsert fails after provisioning', async () => {
          upsert.rejects(new Error('brand write failed'));
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertMappingRow: provisioningSandbox.stub().resolves(),
            upsertBrand: upsert,
            maybeEnqueueMarketGeneration: enqueue,
          });

          const response = await controller.createBrandForOrg(createRequest({
            headers: PROMISE_HEADERS,
          }));

          expect(response.status).to.equal(500);
          expect(provision).to.have.been.calledOnce;
          expect(upsert).to.have.been.calledOnce;
          expect(enqueue).to.not.have.been.called;
        });

        it('rejects a default-audience promise with 400 before provisioning or persistence', async () => {
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertMappingRow: provisioningSandbox.stub().resolves(),
            upsertBrand: upsert,
            maybeEnqueueMarketGeneration: enqueue,
          });

          const response = await controller.createBrandForOrg(createRequest({
            headers: { ...PROMISE_HEADERS, 'x-promise-audience': undefined },
          }));

          expect(response.status).to.equal(400);
          expect((await response.json()).message).to.equal(
            'Async prompt generation requires the x-promise-audience: semrush header',
          );
          for (const effect of [createImsClient, provision, upsert, enqueue]) {
            expect(effect).to.not.have.been.called;
          }
        });

        it('returns 401 without provisioning when the promise exchange fails', async () => {
          exchangeToken.rejects(new Error('invalid_grant'));
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertMappingRow: provisioningSandbox.stub().resolves(),
            upsertBrand: upsert,
            maybeEnqueueMarketGeneration: enqueue,
          });

          const response = await controller.createBrandForOrg(createRequest({
            headers: PROMISE_HEADERS,
          }));

          expect(response.status).to.equal(401);
          expect((await response.json()).message).to.equal('Invalid or expired promise token');
          expect(exchangeToken).to.have.been.calledOnce;
          for (const effect of [provision, upsert, enqueue]) {
            expect(effect).to.not.have.been.called;
          }
          expect(loggerStub.error).to.have.been.calledWith(
            'brands: promise token exchange failed',
            { error: 'invalid_grant' },
          );
        });

        [
          { label: 'generatePrompts is false', asyncFlagOn: true, generatePrompts: false },
          { label: 'async generation is disabled', asyncFlagOn: false, generatePrompts: true },
        ].forEach(({ label, asyncFlagOn, generatePrompts }) => {
          it(`leaves the promise to provisioning when ${label}`, async () => {
            const controller = await buildController({
              provisionBrandSubworkspace: provision,
              upsertMappingRow: provisioningSandbox.stub().resolves(),
              upsertBrand: upsert,
              ...(asyncFlagOn ? { maybeEnqueueMarketGeneration: enqueue } : {}),
            });

            const response = await controller.createBrandForOrg(createRequest({
              headers: PROMISE_HEADERS,
              data: { generatePrompts },
            }));

            expect(response.status).to.equal(201);
            expect(createImsClient).to.not.have.been.called;
            expect(provision.firstCall.args[1].imsToken).to.not.be.a('string');
            expect(provision.firstCall.args[1].generateTopics).to.equal(generatePrompts);
            expect(enqueue).to.not.have.been.called;
          });
        });

        it('keeps the IMS-bearer path minting in the producer when no promise is sent', async () => {
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertMappingRow: provisioningSandbox.stub().resolves(),
            upsertBrand: upsert,
            maybeEnqueueMarketGeneration: enqueue,
          });

          const response = await controller.createBrandForOrg(createRequest({
            headers: { authorization: 'Bearer ims-user-token' },
            attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
          }));

          expect(response.status).to.equal(201);
          expect(createImsClient).to.not.have.been.called;
          expect(provision.firstCall.args[1].imsToken).to.not.be.a('string');
          expect(enqueue).to.have.been.calledOnce;
          expect(enqueue.firstCall.args[1].producerParams.promiseToken).to.equal(undefined);
        });
      });

      it('rejects a Semrush-mode create with 403 when serenity is inactive for the org (no provisioning, no row write)', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const serenityActiveStub = sinon.stub().resolves(false);
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          isSerenityActiveForOrg: serenityActiveStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(403);
        // The org is on the normal backend: no sub-workspace provisioned, no brand row.
        expect(provisionStub.called).to.equal(false);
        expect(upsertStub.called).to.equal(false);
        // The gate must be asked about THIS org (2nd positional arg = spaceCatId),
        // so a wiring slip (passing the wrong id) can't silently let a create through.
        expect(serenityActiveStub).to.have.been.calledWith(
          sinon.match.any,
          ORGANIZATION_ID,
          sinon.match.any,
        );
      });

      it('mirrors the url the market TRACKS as a Site (+ brand_sites link) after the row is written', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const ensureSiteStub = sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a');
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          ensureMarketSite: ensureSiteStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        // P1b: resolved (not linked) after provisioning and before the brand row, then
        // linked after the row.
        expect(ensureSiteStub).to.have.been.calledTwice;
        expect(ensureSiteStub.firstCall.args[1]).to.include({ resolveOnly: true, domain: 'acme.com/path' });
        expect(ensureSiteStub.firstCall.calledAfter(provisionStub.firstCall)).to.equal(true);
        expect(ensureSiteStub.firstCall.calledBefore(upsertStub.firstCall)).to.equal(true);
        // the link runs after the brand row is persisted (compensation safety)
        expect(ensureSiteStub.secondCall.calledAfter(upsertStub.firstCall)).to.equal(true);
        const opts = ensureSiteStub.secondCall.args[1];
        expect(opts).to.include({ siteId: '5175e000-0000-4000-8000-00000000000a' });
        expect(opts.organizationId).to.equal(ORGANIZATION_ID);
        // The tracked url, not the host the project is filed under: the resolved
        // Site becomes brands.site_id, so mirroring the host would record a brand
        // analysing acme.com/path against the root acme.com Site — and sibling
        // brands on one apex would then collide on brands_base_site_unique.
        expect(opts.domain).to.equal('acme.com/path');
        expect(opts.brandId).to.equal(provisionStub.firstCall.args[1].brandId);
      });

      it('forwards the payload URL\'s full identity as the project\'s tracked url', async () => {
        // `brandDomain` must be a bare FQDN (a path there is a hard 400 upstream,
        // and the upstream folds it to the registrable domain regardless), so
        // without a separate primaryUrl a brand created on acme.com/path analysed
        // acme.com until a data-service reconcile repaired it (serenity-docs#348).
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' }),
          ensureMarketSite: sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a'),
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        const params = provisionStub.firstCall.args[1];
        expect(params.brandDomain).to.equal('acme.com');
        expect(params.primaryUrl).to.equal('acme.com/path');
      });

      it('writes the mirrored site onto the mapping row after ensureMarketSite resolves (P1b)', async () => {
        const provisionStub = sinon.stub().resolves({
          semrushSubWorkspaceId: 'ws-1', projectId: 'proj-initial', geoTargetId: 2840, languageCode: 'en',
        });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const ensureSiteStub = sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a');
        const upsertMappingRowStub = sinon.stub().resolves();
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          ensureMarketSite: ensureSiteStub,
          upsertMappingRow: upsertMappingRowStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(ensureSiteStub.firstCall.args[1]).to.include({ resolveOnly: true });
        expect(upsertMappingRowStub.firstCall.args[1]).to.include({
          workspaceId: 'ws-1', siteId: '5175e000-0000-4000-8000-00000000000a',
        });
        expect(upsertMappingRowStub.calledAfter(ensureSiteStub)).to.equal(true);
      });

      it('answers 503 with recovery when the Site lookup still fails after provisioning', async () => {
        const provisionStub = sinon.stub().resolves({
          semrushSubWorkspaceId: 'ws-1', projectId: 'proj-initial', geoTargetId: 2840, languageCode: 'en',
        });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const ensureSiteStub = sinon.stub().resolves(null);
        const upsertMappingRowStub = sinon.stub().resolves();
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          ensureMarketSite: ensureSiteStub,
          upsertMappingRow: upsertMappingRowStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(503);
        const body = await response.json();
        expect(body).to.include({ provisioningPending: true });
        expect(body.recovery).to.include({ semrushSubWorkspaceId: 'ws-1' });
        expect(ensureSiteStub).to.have.been.calledOnce;
        expect(ensureSiteStub.calledAfter(provisionStub)).to.equal(true);
        expect(upsertStub).not.to.have.been.called;
        expect(upsertMappingRowStub).not.to.have.been.called;
      });

      it('refuses a tracked url whose Site belongs to another org before any Semrush write (O7)', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const ensureSiteStub = sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a');
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          ensureMarketSite: ensureSiteStub,
        });
        const findByBaseURL = sinon.stub().resolves({ getOrganizationId: () => 'another-org' });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: { ...mockDataAccess, Site: { ...mockDataAccess.Site, findByBaseURL } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(await response.json()).to.include({ error: 'siteUnresolved' });
        expect(findByBaseURL).to.have.been.calledWith('https://acme.com/path');
        expect(provisionStub).not.to.have.been.called;
        expect(ensureSiteStub).not.to.have.been.called;
        expect(upsertStub).not.to.have.been.called;
      });

      describe('orgs without serenity_v2 (WP 1 P1b gate)', () => {
        const provisioned = {
          semrushSubWorkspaceId: 'ws-1', projectId: 'proj-initial', geoTargetId: 2840, languageCode: 'en',
        };

        it('does not refuse a Site of another org and writes the row best-effort', async () => {
          const provisionStub = sinon.stub().resolves(provisioned);
          const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
          const ensureSiteStub = sinon.stub().resolves(null);
          const upsertMappingRowStub = sinon.stub().resolves();
          const controller = await buildController({
            provisionBrandSubworkspace: provisionStub,
            upsertBrand: upsertStub,
            ensureMarketSite: ensureSiteStub,
            upsertMappingRow: upsertMappingRowStub,
            requiresCompleteProjectRows: sinon.stub().resolves(false),
          });
          const findByBaseURL = sinon.stub().resolves({ getOrganizationId: () => 'another-org' });

          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { ...semrushData },
            dataAccess: { ...mockDataAccess, Site: { ...mockDataAccess.Site, findByBaseURL } },
            attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
          });

          expect(response.status).to.equal(201);
          expect(findByBaseURL).not.to.have.been.called;
          expect(provisionStub).to.have.been.calledOnce;
          // The Site is resolved after the brand row, as before P1b, and never fails the create.
          expect(ensureSiteStub.firstCall.args[1]).to.include({ resolveOnly: true });
          expect(ensureSiteStub.firstCall.calledAfter(upsertStub.firstCall)).to.equal(true);
          expect(upsertMappingRowStub.firstCall.args[1]).to.include({ workspaceId: 'ws-1', siteId: null });
          expect(upsertMappingRowStub.firstCall.args[3]).to.deep.equal({ requireComplete: false, caller: 'brands.create' });
        });

        it('writes the resolved Site on the row', async () => {
          const upsertMappingRowStub = sinon.stub().resolves();
          const controller = await buildController({
            provisionBrandSubworkspace: sinon.stub().resolves(provisioned),
            upsertBrand: sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' }),
            upsertMappingRow: upsertMappingRowStub,
            requiresCompleteProjectRows: sinon.stub().resolves(false),
          });

          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { ...semrushData },
            dataAccess: mockDataAccess,
            attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
          });

          expect(response.status).to.equal(201);
          expect(upsertMappingRowStub.firstCall.args[1]).to.include({
            siteId: '5175e000-0000-4000-8000-00000000000a',
          });
        });
      });

      it('refuses a tracked url that is public only before `www.` is stripped, before any Semrush write (LLMO-8164)', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const ensureSiteStub = sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a');
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          ensureMarketSite: ensureSiteStub,
        });
        const findByBaseURL = sinon.stub().resolves(null);

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          // Stored as `https://metadata`, a single-label internal host.
          data: { ...semrushData, urls: [{ value: 'https://www.metadata/path' }] },
          dataAccess: { ...mockDataAccess, Site: { ...mockDataAccess.Site, findByBaseURL } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(await response.json()).to.include({ error: 'siteUnresolved' });
        expect(findByBaseURL).not.to.have.been.called;
        expect(provisionStub).not.to.have.been.called;
        expect(ensureSiteStub).not.to.have.been.called;
        expect(upsertStub).not.to.have.been.called;
      });

      it('fails the create when the initial project row is refused (O7)', async () => {
        const provisionStub = sinon.stub().resolves({
          semrushSubWorkspaceId: 'ws-1', projectId: 'proj-initial', geoTargetId: 2840, languageCode: 'en',
        });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const upsertMappingRowStub = sinon.stub()
          .rejects(new ErrorWithStatusCode('Project workspace could not be resolved', 409));
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          upsertMappingRow: upsertMappingRowStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(409);
        expect(upsertMappingRowStub.firstCall.args[1]).to.include({ siteId: '5175e000-0000-4000-8000-00000000000a' });
      });

      it('does NOT mirror a Site for a pending (draft) brand — nothing is provisioned yet', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'draft-id', name: 'New Brand', status: 'pending' });
        const ensureSiteStub = sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a');
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: upsertStub,
          ensureMarketSite: ensureSiteStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData, status: 'pending' },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub).to.not.have.been.called;
        expect(ensureSiteStub).to.not.have.been.called;
      });

      it('forwards the brand URL sources (urls + social + earned) to provisioning', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const social = [{ url: 'https://x.com/acme', regions: ['us'] }];
        const earned = [{ name: 'News', url: 'https://news/acme', regions: [] }];
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData, socialAccounts: social, earnedContent: earned },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub.firstCall.args[1].brandUrlSources).to.deep.equal({
          urls: semrushData.urls,
          socialAccounts: social,
          earnedContent: earned,
        });
      });

      it('forwards the brand competitors to provisioning', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const competitors = [{ name: 'Rival', url: 'https://rival.com', regions: ['us'] }];
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData, competitors },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub.firstCall.args[1].competitors).to.deep.equal(competitors);
      });

      it('returns the provisioning error and does NOT create the brand on failure', async () => {
        const err = new Error('Organization has no Semrush workspace configured');
        err.status = 400;
        const provisionStub = sinon.stub().rejects(err);
        const upsertStub = sinon.stub().resolves({ id: 'x' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(upsertStub.called).to.equal(false);
      });

      it('redacts the gateway URL from a Semrush upstream error on provisioning', async () => {
        // A Semrush error's message embeds the internal gateway host plus workspace
        // and project UUIDs. Provisioning runs unguarded inside createBrandForOrg's
        // try, so the error reaches createErrorResponse — which must map it to a
        // generic message and keep the detail in the log, on both the body and the
        // x-error header.
        const leakUrl = 'https://gw.internal/enterprise/workspaces/ws-9/projects/proj-abc/aio';
        const provisionStub = sinon.stub().rejects(
          new SerenityTransportError(502, `Semrush POST ${leakUrl} failed: 502`, {}),
        );
        const upsertStub = sinon.stub().resolves({ id: 'x' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(502);
        const body = await response.json();
        expect(body.message).to.equal('Upstream request failed');
        expect(JSON.stringify(body)).to.not.contain('gw.internal');
        expect(response.headers.get('x-error') || '').to.not.contain('gw.internal');
        expect(upsertStub.called).to.equal(false);
      });

      // SITES-49993: while the client sees only the generic message,
      // createErrorResponse logs ONE structured line — JSON in the message —
      // with the upstream status/method/endpoint/body and the tenant ids, so
      // Logs Insights can group Semrush failures by tenant and upstream reason.
      it('logs one structured line with upstream status/body and tenant ids (SITES-49993)', async () => {
        loggerStub.error.resetHistory();
        const leakUrl = 'https://gw.internal/enterprise/workspaces/ws-9/projects/proj-abc/aio';
        const provisionStub = sinon.stub().rejects(
          new SerenityTransportError(502, `Semrush POST ${leakUrl} failed: 502`, { detail: 'pool exhausted' }, {
            method: 'POST', endpoint: '/enterprise/workspaces/ws-9/projects/proj-abc/aio',
          }),
        );
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: sinon.stub().resolves({ id: 'x' }),
        });

        await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        const call = loggerStub.error.getCalls().find(
          (c) => typeof c.args[0] === 'string' && c.args[0].startsWith('Brands upstream error {'),
        );
        expect(call).to.exist;
        const payload = JSON.parse(call.args[0].slice('Brands upstream error '.length));
        expect(payload.status).to.equal(502);
        expect(payload.method).to.equal('POST');
        expect(payload.endpoint).to.equal('/enterprise/workspaces/ws-9/projects/proj-abc/aio');
        expect(payload.spaceCatId).to.equal(ORGANIZATION_ID);
        expect(payload.body).to.include('pool exhausted');
      });

      it('maps a 401 Semrush upstream error on provisioning to HTTP 401 + generic auth message', async () => {
        // The 401/403 side of createErrorResponse's status ternary: the upstream
        // status is preserved rather than flattened to 502, and the message is the
        // generic auth one.
        const leakUrl = 'https://gw.internal/enterprise/workspaces/ws-9/projects';
        const provisionStub = sinon.stub().rejects(
          new SerenityTransportError(401, `Semrush GET ${leakUrl} failed: 401`, {}),
        );
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          upsertBrand: sinon.stub().resolves({ id: 'x' }),
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(401);
        const body = await response.json();
        expect(body.message).to.equal('Upstream authorization failed');
        expect(JSON.stringify(body)).to.not.contain('gw.internal');
        expect(response.headers.get('x-error') || '').to.not.contain('gw.internal');
      });

      it('preserves a freshly provisioned workspace after a rejected brand write', async () => {
        const provisionStub = sinon.stub().resolves({
          semrushSubWorkspaceId: 'ws-orphan',
          createdByThisRequest: true,
        });
        const releaseStub = sinon.stub().resolves();
        // A routine post-provision DB failure (e.g. unique-constraint 409).
        const upsertStub = sinon.stub().rejects(new Error('duplicate key value violates unique constraint'));
        const Mocked = await esmock('../../src/controllers/brands.js', {
          '../../src/support/serenity/brand-provisioning.js': {
            provisionBrandSubworkspace: provisionStub,
            emptyProvisionedWorkspace: releaseStub,
          },
          '../../src/support/serenity/serenity-active.js': { isSerenityActiveForOrg: sinon.stub().resolves(true) },
          '../../src/support/brands-storage.js': { upsertBrand: upsertStub },
          '../../src/support/serenity/site-linkage.js': { ensureMarketSite: sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a') },
        });
        const controller = Mocked.default(context, loggerStub, mockEnv);

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(500);
        expect(provisionStub.calledOnce).to.equal(true);
        // A concurrent request may already have claimed even a newly created workspace.
        expect(releaseStub).to.not.have.been.called;
        const body = await response.json();
        expect(body).to.have.property('provisioningPending', true);
        expect(body.recovery).to.include({
          brandId: BRAND_UUID,
          semrushSubWorkspaceId: 'ws-orphan',
          bindingState: 'unverified',
          workspaceDisposition: 'created_by_request',
        });
      });

      [true, false].forEach((createdByThisRequest) => {
        it(`reports a final binding denial without destructive cleanup (created=${createdByThisRequest})`, async () => {
          const provision = sandbox.stub().resolves({
            semrushSubWorkspaceId: 'prepared-workspace', createdByThisRequest,
          });
          const empty = sandbox.stub();
          const mapping = sandbox.stub();
          const link = sandbox.stub();
          const mirror = sandbox.stub().resolves('5175e000-0000-4000-8000-00000000000a');
          const upsert = sandbox.stub().rejects(Object.assign(
            new Error('The brand changed; reload before retrying.'),
            { status: 409, code: 'brand_stale_write' },
          ));
          const controller = await buildController({
            provisionBrandSubworkspace: provision,
            upsertBrand: upsert,
            emptyProvisionedWorkspace: empty,
            upsertMappingRow: mapping,
            linkSiteToLiveRows: link,
            ensureMarketSite: mirror,
          });
          const response = await controller.createBrandForOrg({
            ...context,
            params: { spaceCatId: ORGANIZATION_ID },
            data: { ...semrushData, baseSiteId: SITE_ID },
            dataAccess: mockDataAccess,
          });
          expect(response.status).to.equal(409);
          const body = await response.json();
          expect(body).to.include({ code: 'brand_stale_write', provisioningPending: true });
          expect(body.recovery).to.include({
            brandId: BRAND_UUID,
            siteId: SITE_ID,
            semrushSubWorkspaceId: 'prepared-workspace',
            workspaceDisposition: createdByThisRequest ? 'created_by_request' : 'adopted',
            bindingState: 'unverified',
          });
          expect(loggerStub.error).to.have.been.calledWith(
            '[llmo-8301] primary-site binding persistence unverified',
            sinon.match({
              operation: 'createBrand',
              organizationId: ORGANIZATION_ID,
              brandId: BRAND_UUID,
              siteId: SITE_ID,
              semrushSubWorkspaceId: 'prepared-workspace',
              workspaceDisposition: createdByThisRequest ? 'created_by_request' : 'adopted',
              code: 'brand_stale_write',
            }),
          );
          expect(provision).to.have.been.calledBefore(upsert);
          // Only the pre-provisioning Site resolution (P1b) ran; nothing was linked.
          expect(mirror).to.have.been.calledOnce;
          expect(mirror.firstCall.args[1]).to.include({ resolveOnly: true });
          for (const effect of [empty, mapping, link]) {
            expect(effect).to.not.have.been.called;
          }
        });
      });

      it('reports the saved anchor rather than the request site after first-workspace persistence fails', async () => {
        const existing = {
          id: BRAND_UUID,
          site_id: SITE_ID,
          status: 'active',
          semrush_sub_workspace_id: null,
          updated_at: '2026-01-01T00:00:00Z',
        };
        const client = anchoredCreateClient(existing, []);
        const provision = sandbox.stub().resolves({
          semrushSubWorkspaceId: 'prepared-workspace', createdByThisRequest: true,
        });
        const upsert = sandbox.stub().rejects(Object.assign(new Error('Binding changed'), {
          status: 409, code: 'brand_stale_write',
        }));
        const controller = await buildController({
          provisionBrandSubworkspace: provision, upsertBrand: upsert,
        });
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            ...semrushData, baseSiteId: 'f1111111-1111-4111-8111-111111111111',
          },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
        });
        expect(response.status).to.equal(409);
        const body = await response.json();
        expect(body).to.have.property('provisioningPending', true);
        expect(body.recovery).to.include({ brandId: BRAND_UUID, siteId: SITE_ID });
        expect(provision).to.have.been.calledBefore(upsert);
      });

      it('does NOT release a sub-workspace that provisioning only ADOPTED', async () => {
        // Sub-workspace titles are bare brand display names, which are not unique within
        // an org. Two same-named brands onboarding concurrently (observed in prod at 0.17s
        // apart) can both resolve the SAME workspace: the first persists its claim, the
        // second's brand-row write then fails on the UNIQUE constraint on
        // brands.semrush_sub_workspace_id. Releasing here would delete the winner's
        // projects and strip its allocation — on a live, correctly-owned workspace. The
        // unique-constraint failure is precisely the signal that someone else owns it.
        const provisionStub = sinon.stub().resolves({
          semrushSubWorkspaceId: 'ws-adopted',
          createdByThisRequest: false,
        });
        const releaseStub = sinon.stub().resolves();
        const upsertStub = sinon.stub().rejects(new Error('duplicate key value violates unique constraint'));
        const Mocked = await esmock('../../src/controllers/brands.js', {
          '../../src/support/serenity/brand-provisioning.js': {
            provisionBrandSubworkspace: provisionStub,
            emptyProvisionedWorkspace: releaseStub,
          },
          '../../src/support/serenity/serenity-active.js': { isSerenityActiveForOrg: sinon.stub().resolves(true) },
          '../../src/support/brands-storage.js': { upsertBrand: upsertStub },
          '../../src/support/serenity/site-linkage.js': { ensureMarketSite: sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a') },
        });
        const controller = Mocked.default(context, loggerStub, mockEnv);

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { ...semrushData },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        // The create still errors out for this brand...
        expect(response.status).to.not.equal(201);
        expect(provisionStub.calledOnce).to.equal(true);
        // ...but the adopted workspace — the other brand's — is left untouched.
        expect(releaseStub.called).to.equal(false);
      });

      it('returns 400 when semrushMarket lacks a languageCode', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const controller = await buildController({ provisionBrandSubworkspace: provisionStub });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', urls: [{ value: 'https://acme.com' }], semrushMarket: { market: 'us' } },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(provisionStub.called).to.equal(false);
      });

      it('returns 400 when semrushModelIds is missing or empty and generatePrompts is true', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const controller = await buildController({ provisionBrandSubworkspace: provisionStub });

        // generatePrompts:true → a prompt-generating project, which needs a model.
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'New Brand',
            urls: [{ value: 'https://acme.com' }],
            semrushMarket: { market: 'us', languageCode: 'en' },
            generatePrompts: true,
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(provisionStub.called).to.equal(false);
      });

      it('returns 400 when generatePrompts is true but no market/language was supplied', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const controller = await buildController({ provisionBrandSubworkspace: provisionStub });

        // generatePrompts true signals Semrush mode even with no semrushMarket, but
        // generating prompts needs a project → market+language are required.
        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'New Brand',
            urls: [{ value: 'https://acme.com' }],
            generatePrompts: true,
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(provisionStub.called).to.equal(false);
      });

      it('provisions WITHOUT models when generatePrompts is false (model-less project allowed)', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'New Brand',
            urls: [{ value: 'https://acme.com' }],
            semrushMarket: { market: 'us', languageCode: 'en' },
            generatePrompts: false,
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub.called).to.equal(true);
        // generateTopics is threaded through as false.
        expect(provisionStub.firstCall.args[1].generateTopics).to.equal(false);
        expect(provisionStub.firstCall.args[1].modelIds).to.deep.equal([]);
      });

      it('returns 400 when no primary URL is present to derive a domain', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const controller = await buildController({ provisionBrandSubworkspace: provisionStub });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', urls: [], semrushMarket: { market: 'us', languageCode: 'en' } },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(provisionStub.called).to.equal(false);
      });

      it('starts async provisioning (202, no project, no pointer) when no market is supplied (serenity-active)', async () => {
        // LLMO-6405: market-scoped inputs moved to market creation, so a serenity-active
        // create with no market provisions just the sub-workspace (no project) — the
        // market-based project provisioner is never called, and there is no market
        // domain to mirror, so ensureMarketSite is skipped. LLMO-8443: the worker creates and
        // settles the workspace; the request persists a pending row WITHOUT a pointer.
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const bareStub = sinon.stub().resolves(bareSentinel);
        const upsertStub = sinon.stub().resolves({ id: 'forced-id', name: 'New Brand' });
        const ensureMarketSiteStub = sinon.stub().resolves('5175e000-0000-4000-8000-00000000000a');
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          provisionBrandSubworkspaceBare: bareStub,
          upsertBrand: upsertStub,
          ensureMarketSite: ensureMarketSiteStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', baseSiteId: 'site-123' },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(202);
        const body = await response.json();
        expect(body).to.include({
          id: 'forced-id', jobId: 'job-1', jobType: 'serenity-provision-workspace', jobStatus: 'IN_PROGRESS',
        });
        expect(provisionStub.called).to.equal(false);
        expect(bareStub.called).to.equal(true);
        // No market domain on the bare path → the Site mirror is skipped.
        expect(ensureMarketSiteStub.called).to.equal(false);
        const upsertArgs = upsertStub.firstCall.args[0];
        // Anchored by the primary site only; the pointer is bound by the worker once `created`.
        expect(upsertArgs.semrushSubWorkspaceId).to.equal(null);
        expect(upsertArgs.brand.baseSiteId).to.equal('site-123');
        expect(startEnqueueStub).to.have.been.calledOnce;
      });

      it('surfaces a bare sub-workspace provisioning failure and does not write the brand', async () => {
        // The bare sub-workspace is provisioned BEFORE the brand row is written; if
        // that upstream call throws, the create surfaces the error and never persists
        // a brand row (provisionedWorkspaceId stays null, so no compensation fires).
        const bareStub = sinon.stub().rejects(new Error('Semrush provisioning failed'));
        const upsertStub = sinon.stub().resolves({ id: 'x', name: 'New Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' }),
          provisionBrandSubworkspaceBare: bareStub,
          upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', baseSiteId: 'site-123' },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(bareStub.called).to.equal(true);
        expect(response.status).to.equal(500);
        expect(upsertStub.called).to.equal(false);
      });

      it('does a flat create (no Semrush provisioning) when the org is not serenity-active', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const bareStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-bare' });
        const upsertStub = sinon.stub().resolves({ id: 'flat-id', name: 'Flat Brand' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub,
          provisionBrandSubworkspaceBare: bareStub,
          upsertBrand: upsertStub,
          isSerenityActiveForOrg: sinon.stub().resolves(false),
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'Flat Brand', baseSiteId: 'site-9' },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub.called).to.equal(false);
        expect(bareStub.called).to.equal(false);
        expect(upsertStub.firstCall.args[0].semrushSubWorkspaceId).to.equal(null);
      });

      it('saves a pending draft: defers provisioning, writes no stash, no anchor (201)', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const upsertStub = sinon.stub().resolves({ id: 'draft-id', name: 'New Brand', status: 'pending' });
        const controller = await buildController({
          provisionBrandSubworkspace: provisionStub, upsertBrand: upsertStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          // status pending, market chosen, but NO urls — the wizard's "Save as
          // pending" from the Primary URL step.
          data: {
            name: 'New Brand',
            status: 'pending',
            urls: [],
            semrushMarket: { market: 'us', languageCode: 'en' },
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        // Provisioning is deferred for a draft.
        expect(provisionStub.called).to.equal(false);
        // SITES-49448: a pending draft no longer stashes a deferred-provisioning blob.
        const upsertArgs = upsertStub.firstCall.args[0];
        expect(upsertArgs.brand.pendingSemrushProvisioning).to.equal(undefined);
        // A draft is never bound to a workspace at create time.
        expect(upsertArgs.semrushSubWorkspaceId).to.equal(null);
        expect(upsertArgs.forceBrandId).to.equal(BRAND_UUID);
      });

      it('still requires market and languageCode even for a pending draft', async () => {
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
        const controller = await buildController({ provisionBrandSubworkspace: provisionStub });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'New Brand', status: 'pending', semrushMarket: { market: 'us' } },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(provisionStub.called).to.equal(false);
      });
    });

    it('returns 400 when brand name is missing', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { description: 'No name' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brand guidance fields have the wrong type', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', brandContext: { text: 'wrong' } },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brand guidance fields are longer than 4000 characters', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', mentionSentimentGuidance: 'x'.repeat(4001) },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when businessGoals has the wrong type', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', businessGoals: { text: 'wrong' } },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when businessGoals is longer than 4000 characters', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', businessGoals: 'x'.repeat(4001) },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('rejects an unknown brandContextStatus', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', brandContextStatus: 'draft' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal("brandContextStatus must be 'pending' or 'active'");
    });

    it('accepts brand guidance that trims to within the limit despite surrounding whitespace', async () => {
      // 4004 raw characters, but 4000 after trim — storage trims before persisting,
      // so the controller validates the trimmed length and must not reject this.
      const padded = `  ${'x'.repeat(4000)}  `;
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', brandContext: padded },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(201);
    });

    it('counts guidance length in code points, so 4000 emoji (8000 UTF-16 units) is accepted', async () => {
      // Code-point counting matches the storage backstop; UTF-16 length would wrongly reject.
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', brandContext: '🚀'.repeat(4000) },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(201);
    });

    it('rejects brand guidance longer than 4000 code points (4001 emoji)', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand', brandContext: '🚀'.repeat(4001) },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: undefined,
        data: { name: 'New Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid' },
        data: { name: 'New Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.createBrandForOrg({
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 503 when postgrestClient is not available', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB error')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.createBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'New Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });

    describe('competitor self-reference guard + Semrush-mode gating (create)', () => {
      const bareSentinel = {
        needsProvisioning: true,
        title: 'New Brand',
        chainedJobType: null,
        chainedPayload: null,
        parentWorkspaceId: 'parent-ws',
      };
      let startEnqueueStub;

      beforeEach(() => {
        context.pathInfo = { headers: { ...context.pathInfo.headers, ...SEMRUSH_PAIR_HEADER } };
        startEnqueueStub = sinon.stub().resolves({
          jobId: 'job-1', jobType: 'serenity-provision-workspace', status: 'IN_PROGRESS',
        });
      });

      async function buildCreateController({
        upsertBrand, provisionBrandSubworkspace, provisionBrandSubworkspaceBare,
        isSerenityActiveForOrg = sinon.stub().resolves(true),
      }) {
        const mocks = {
          '../../src/support/brands-storage.js': { upsertBrand },
          '../../src/support/serenity/serenity-active.js': { isSerenityActiveForOrg },
          '../../src/support/serenity/start-provisioning.js': {
            startAndEnqueueProvisioning: startEnqueueStub,
          },
          // Bare (no-market) provisioner default-stubbed (LLMO-6405) so a market-less serenity
          // create does not reach the real upstream helper; it returns the sentinel (LLMO-8443).
          '../../src/support/serenity/brand-provisioning.js': {
            provisionBrandSubworkspaceBare:
              provisionBrandSubworkspaceBare || sinon.stub().resolves(bareSentinel),
            ...(provisionBrandSubworkspace ? { provisionBrandSubworkspace } : {}),
          },
        };
        const Mocked = await esmock('../../src/controllers/brands.js', mocks);
        return Mocked.default(context, loggerStub, mockEnv);
      }

      it('strips a self-referential competitor on create (its own primary URL)', async () => {
        const upsertStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
        const controller = await buildCreateController({ upsertBrand: upsertStub });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'New Brand',
            urls: [{ value: 'https://acme.com' }],
            competitors: [
              { name: 'Self', url: 'https://acme.com' },
              { name: 'Real Rival', url: 'https://rival.com' },
            ],
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(202);
        const { brand } = upsertStub.firstCall.firstArg;
        expect(brand.competitors.map((c) => c.url)).to.deep.equal(['https://rival.com']);
        expect(loggerStub.info).to.have.been.calledWithMatch(
          'brands: dropped self-referential competitor(s) on create',
        );
      });

      it('keeps competitors when the brand payload carries no resolvable own domain', async () => {
        // brandDomainFromPayload returns null (urls is empty), so the reserved
        // list starts EMPTY (primaryDomain falsy → []). No competitor matches a
        // reserved own-property domain, so nothing is dropped.
        const upsertStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'No Domain Brand' });
        const controller = await buildCreateController({ upsertBrand: upsertStub });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'No Domain Brand',
            // No urls → brandDomainFromPayload() === null → reserved = [].
            competitors: [
              { name: 'Rival A', url: 'https://rival-a.com' },
              { name: 'Rival B', url: 'https://rival-b.com' },
            ],
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(202);
        const { brand } = upsertStub.firstCall.firstArg;
        // Nothing dropped: both competitors survive.
        expect(brand.competitors.map((c) => c.url)).to.deep.equal([
          'https://rival-a.com',
          'https://rival-b.com',
        ]);
      });

      it('enters bare Semrush mode for a serenity-active create with generatePrompts:false and no market', async () => {
        // LLMO-6405: generatePrompts:false no longer means "flat" in a serenity-active
        // org — the org flag decides the mode, so a market-less create provisions a bare
        // sub-workspace (no project), never the market-based project provisioner.
        const upsertStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Bare Brand' });
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-x' });
        const bareStub = sinon.stub().resolves(bareSentinel);
        const controller = await buildCreateController({
          upsertBrand: upsertStub,
          provisionBrandSubworkspace: provisionStub,
          provisionBrandSubworkspaceBare: bareStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'Bare Brand',
            urls: [{ value: 'https://bare.com' }],
            baseSiteId: 'site-b',
            generatePrompts: false,
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(202);
        expect(provisionStub.called).to.equal(false);
        expect(bareStub.called).to.equal(true);
        expect(upsertStub.firstCall.firstArg.semrushSubWorkspaceId).to.equal(null);
        expect(upsertStub.firstCall.firstArg.brand.pendingSemrushProvisioning).to.equal(undefined);
        expect(startEnqueueStub).to.have.been.calledOnce;
      });

      it('flat-creates (no 403) a non-serenity org sending a bare generatePrompts:false', async () => {
        // A bare generatePrompts:false from a flat caller is harmless and must NOT be
        // pulled into provisioning (or rejected) — it stays a plain brand.
        const upsertStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Flat Brand' });
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-x' });
        const bareStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-bare' });
        const controller = await buildCreateController({
          upsertBrand: upsertStub,
          provisionBrandSubworkspace: provisionStub,
          provisionBrandSubworkspaceBare: bareStub,
          isSerenityActiveForOrg: sinon.stub().resolves(false),
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'Flat Brand',
            urls: [{ value: 'https://flat.com' }],
            generatePrompts: false,
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub.called).to.equal(false);
        expect(bareStub.called).to.equal(false);
        expect(upsertStub.firstCall.firstArg.semrushSubWorkspaceId).to.equal(null);
        expect(upsertStub.firstCall.firstArg.brand.pendingSemrushProvisioning).to.equal(undefined);
      });

      it('403s a non-serenity org that supplies a semrushMarket', async () => {
        const upsertStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'X' });
        const controller = await buildCreateController({
          upsertBrand: upsertStub,
          isSerenityActiveForOrg: sinon.stub().resolves(false),
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'X', semrushMarket: { market: 'us', languageCode: 'en' } },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(403);
        expect(upsertStub.called).to.equal(false);
      });

      it('403s a non-serenity org that requests generatePrompts:true (no market)', async () => {
        // The guard rejects an ACTUAL provisioning request from a non-serenity org —
        // a supplied market OR generatePrompts:true, not just a market.
        const upsertStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'X' });
        const controller = await buildCreateController({
          upsertBrand: upsertStub,
          isSerenityActiveForOrg: sinon.stub().resolves(false),
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: { name: 'X', generatePrompts: true },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(403);
        expect(upsertStub.called).to.equal(false);
      });

      it('does not stash for a PENDING serenity-active create (generatePrompts:false, no market)', async () => {
        // In a serenity-active org a pending create is a Semrush create (the org flag
        // decides mode, not the generatePrompts flag): it provisions nothing yet.
        // SITES-49448: it no longer stashes a deferred-provisioning blob either.
        const upsertStub = sinon.stub().resolves({ id: 'draft-id', name: 'Draft', status: 'pending' });
        const provisionStub = sinon.stub().resolves({ semrushSubWorkspaceId: 'ws-x' });
        const controller = await buildCreateController({
          upsertBrand: upsertStub,
          provisionBrandSubworkspace: provisionStub,
        });

        const response = await controller.createBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID },
          data: {
            name: 'Draft',
            status: 'pending',
            generatePrompts: false,
          },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(201);
        expect(provisionStub.called).to.equal(false);
        // Treated as Semrush mode, but SITES-49448: no deferred-provisioning stash.
        expect(upsertStub.firstCall.firstArg.brand.pendingSemrushProvisioning).to.equal(undefined);
      });
    });
  });

  describe('updateBrandForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          not: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          in: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          delete: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              name: 'Updated Brand',
              status: 'active',
              origin: 'human',
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'user@test.com',
              brand_aliases: [],
              brand_social_accounts: [],
              brand_earned_sources: [],
              competitors: [],
              brand_sites: [],
            },
            error: null,
          }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    describe('brandContextStatus', () => {
      const captureBrandUpdates = () => {
        const updates = [];
        const baseFrom = mockDataAccess.services.postgrestClient.from;
        mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake((table) => {
          const query = baseFrom(table);
          query.update = sandbox.stub().callsFake((row) => {
            if (table === 'brands') {
              updates.push(row);
            }
            return query;
          });
          return query;
        });
        brandsController = BrandsController(context, loggerStub, mockEnv);
        return updates;
      };
      const update = (data) => brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data,
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      it('ignores brand-profile fields in the body (read-only until the profile PATCH ships)', async () => {
        const updates = captureBrandUpdates();
        const response = await update({
          name: 'Updated Brand',
          keyProducts: { value: ['Sofa'], source: 'customer' },
          brandTagline: 'Hi',
        });
        expect(response.status).to.equal(200);
        expect(updates).to.have.length.greaterThan(0);
        expect(updates[0].name).to.equal('Updated Brand');
        expect(JSON.stringify(updates)).to.not.match(/key_?products|brand_?tagline/i);
        // A write response never carries the profile (it needs view access, see GET brand).
        const body = await response.json();
        expect(body).to.not.have.property('keyProducts');
        expect(body).to.not.have.property('brandTagline');
      });

      it('accepts an echoed pending alongside an unrelated edit and leaves the status untouched', async () => {
        const updates = captureBrandUpdates();
        const response = await update({
          name: 'Updated Brand', brandContextStatus: 'pending',
        });
        expect(response.status).to.equal(200);
        expect(updates[0]).to.not.have.property('brand_context_status');
      });

      it('writes active when the customer edited the text', async () => {
        const updates = captureBrandUpdates();
        const response = await update({ brandContext: 'Edited', brandContextStatus: 'active' });
        expect(response.status).to.equal(200);
        expect(updates[0].brand_context_status).to.equal('active');
      });

      it('rejects an unknown value and null with 400', async () => {
        for (const brandContextStatus of ['draft', null]) {
          // eslint-disable-next-line no-await-in-loop
          const response = await update({ brandContextStatus });
          expect(response.status).to.equal(400);
        }
      });
    });

    it('returns 200 when brand is updated', async () => {
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(200);
    });

    async function buildUpdateController({
      updateBrand,
      syncBrandUrlsAcrossMarkets = sinon.stub().resolves({}),
      createSerenityTransport,
      syncCompetitorBenchmarksAcrossMarkets = sinon.stub().resolves({ rejected: [] }),
      syncBrandAliasesAcrossMarkets = sinon.stub().resolves({ rejected: [] }),
      getBrandCompetitors = sinon.stub().resolves([]),
      getIgnoredBrandCompetitors = sinon.stub().resolves([]),
      getBrandById,
      getBrandAliases,
      getBrandCompetitorRecoveryState,
      readSerenityFlagScopes,
      createWriterPostgrestClient = (ctx) => ctx.dataAccess.services.postgrestClient,
      createWriterDataAccess = () => mockDataAccess,
      // Serenity active for the brand by default so a sync-field edit reaches the
      // re-sync block. The inactive case overrides this to assert the gate rejects.
      // The edit path resolves PER BRAND, so one org can hold a released brand and
      // an unreleased one at the same time.
      isSerenityActiveForBrand = sinon.stub().resolves(true),
      // Serenity-UI OFF by default: the org is mid-migration, so Semrush failures
      // are absorbed. Tests that assert failures propagate override this to true.
      isSerenityUiActiveForOrg = sinon.stub().resolves(false),
      // serenity_v2 OFF by default: the sub-workspace is the brand's own and the
      // fan-out lists it unscoped. The shared-workspace cases turn it on.
      isSerenityV2ActiveForOrg = sinon.stub().resolves(false),
      scopeBrandProjectTransport,
      // Only override when a test supplies one; otherwise the real
      // support/utils.js#resolveSemrushImsToken runs (its own decode/exchange
      // logic is covered directly in test/support/utils.test.js).
      resolveSemrushImsToken,
      enqueueAliasReconciliationPlan,
    }) {
      // Only override getBrandById when a test supplies one; otherwise leave the
      // real export in place (partial esmock keeps the rest of the module real).
      const brandsStorageMock = { updateBrand, getBrandCompetitors, getIgnoredBrandCompetitors };
      if (getBrandById) {
        brandsStorageMock.getBrandById = getBrandById;
      }
      if (getBrandAliases) {
        brandsStorageMock.getBrandAliases = getBrandAliases;
      }
      if (getBrandCompetitorRecoveryState) {
        brandsStorageMock.getBrandCompetitorRecoveryState = getBrandCompetitorRecoveryState;
      }
      if (readSerenityFlagScopes) {
        brandsStorageMock.readSerenityFlagScopes = readSerenityFlagScopes;
      }
      const overrides = {
        '../../src/support/brands-storage.js': brandsStorageMock,
        '../../src/support/data-access.js': { createWriterPostgrestClient, createWriterDataAccess },
        '../../src/support/prompts-storage.js': { resolveBrandUuid: sinon.stub().resolves(BRAND_UUID) },
        '../../src/support/serenity/rest-transport.js': { createSerenityTransport },
        '../../src/support/serenity/brand-urls.js': { syncBrandUrlsAcrossMarkets },
        // removedCompetitors is left REAL so the diff logic is exercised.
        '../../src/support/serenity/competitor-benchmarks.js': { syncCompetitorBenchmarksAcrossMarkets },
        '../../src/support/serenity/brand-aliases.js': { syncBrandAliasesAcrossMarkets },
        '../../src/support/serenity/serenity-active.js': {
          isSerenityActiveForBrand,
          isSerenityUiActiveForOrg,
          isSerenityV2ActiveForOrg,
        },
      };
      if (scopeBrandProjectTransport) {
        overrides['../../src/support/serenity/project-workspace.js'] = { scopeBrandProjectTransport };
      }
      if (resolveSemrushImsToken) {
        overrides['../../src/support/utils.js'] = { resolveSemrushImsToken };
      }
      if (enqueueAliasReconciliationPlan) {
        overrides['../../src/support/serenity/handlers/alias-reconciliation-plan-job.js'] = {
          enqueueAliasReconciliationPlan,
        };
      }
      const Mocked = await esmock('../../src/controllers/brands.js', overrides);
      return Mocked.default(context, loggerStub, mockEnv);
    }

    describe('writer-consistent binding snapshots', () => {
      const currentVersion = '2026-10-27T12:00:00.000Z';

      async function invoke({
        replicaMissing = false, explicitVersion, concurrentChange = false,
      } = {}) {
        const row = {
          id: BRAND_UUID,
          organization_id: ORGANIZATION_ID,
          name: 'Current brand',
          status: 'pending',
          site_id: SITE_ID,
          updated_at: currentVersion,
          semrush_sub_workspace_id: null,
        };
        const reader = {
          from: sinon.stub().returns({
            select: sinon.stub().returnsThis(),
            eq: sinon.stub().returnsThis(),
            maybeSingle: sinon.stub().resolves({
              data: replicaMissing ? null : { ...row, updated_at: '2026-10-26T12:00:00.000Z' },
              error: null,
            }),
          }),
        };
        const query = {
          select: sinon.stub().returnsThis(),
          eq: sinon.stub().returnsThis(),
          neq: sinon.stub().returnsThis(),
          maybeSingle: sinon.stub().resolves({ data: row, error: null }),
        };
        const writer = {
          from: sinon.stub().returns(query),
          rpc: sinon.stub().callsFake((name, params) => {
            expect(name).to.equal('wrpc_write_brand_primary_binding');
            const stale = concurrentChange || params.p_expected_updated_at !== currentVersion;
            return {
              select: sinon.stub().returnsThis(),
              maybeSingle: sinon.stub().resolves({
                data: stale ? null : row,
                error: stale ? { code: 'PT409', message: 'brand_stale_write' } : null,
              }),
            };
          }),
        };
        const factory = sinon.stub().returns(writer);
        const controller = await buildUpdateController({
          updateBrand: persistBrand,
          createWriterPostgrestClient: factory,
          getBrandById: sinon.stub().resolves({
            id: BRAND_UUID, status: 'pending', name: row.name, baseSiteId: SITE_ID,
          }),
          readSerenityFlagScopes: sinon.stub().resolves({ orgRow: null, brandRows: new Map() }),
          isSerenityActiveForBrand: sinon.stub().resolves(false),
        });
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { status: 'pending', ...(explicitVersion ? { expectedUpdatedAt: explicitVersion } : {}) },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: reader } },
        });
        return {
          response, reader, writer, factory,
        };
      }

      [false, true].forEach((replicaMissing) => {
        it(`uses the current writer snapshot when the replica is ${replicaMissing ? 'missing' : 'stale'}`, async () => {
          const {
            response, reader, writer, factory,
          } = await invoke({ replicaMissing });
          expect(response.status).to.equal(200);
          expect(reader.from).not.to.have.been.called;
          expect(factory).to.have.been.calledOnce;
          expect(writer.rpc.firstCall.args[1].p_expected_updated_at).to.equal(currentVersion);
        });
      });

      it('does not erase an explicit stale version with the fresh writer version', async () => {
        const { response, writer } = await invoke({ explicitVersion: '2026-10-26T12:00:00.000Z' });
        expect(response.status).to.equal(409);
        expect((await response.json()).code).to.equal('brand_stale_write');
        expect(writer.rpc).not.to.have.been.called;
      });

      it('retains the real stale-write rejection when another writer wins after the snapshot', async () => {
        const { response, writer } = await invoke({ concurrentChange: true });
        expect(response.status).to.equal(409);
        expect((await response.json()).code).to.equal('brand_stale_write');
        expect(writer.rpc.firstCall.args[1].p_expected_updated_at).to.equal(currentVersion);
      });
    });

    it('drops echoed review candidates before saving (LLMO-7617)', async () => {
      const updateBrand = sinon.stub().resolves({ id: BRAND_UUID, name: 'Updated Brand' });
      const controller = await buildUpdateController({ updateBrand });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          relatedBrands: [
            { name: 'Mine', url: 'https://mine.example.com' },
            { name: 'Found', source: 'ai_generated', status: 'pending' },
          ],
        },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(updateBrand.firstCall.args[0].updates.relatedBrands)
        .to.deep.equal([{ name: 'Mine', url: 'https://mine.example.com' }]);
    });

    it('returns 400 when an updated relatedBrands entry has no http(s) url (LLMO-7617)', async () => {
      const updateBrand = sinon.stub().resolves({ id: BRAND_UUID, name: 'Updated Brand' });
      const controller = await buildUpdateController({ updateBrand });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { relatedBrands: [{ name: 'Mine', url: 'mine.example.com' }] },
        dataAccess: mockDataAccess,
      });

      expect(response.status).to.equal(400);
      expect((await response.json()).message)
        .to.equal('relatedBrands[0] requires a name and an absolute http(s) url');
      expect(updateBrand).to.not.have.been.called;
    });

    describe('section edit stamps', () => {
      const person = { authInfo: imsPersonAuthInfo() };
      let written;
      let sectionUpsert;
      let client;

      const brandRow = (overrides = {}) => ({
        id: BRAND_UUID,
        organization_id: ORGANIZATION_ID,
        name: 'Old Name',
        status: 'active',
        description: 'Same',
        updated_at: '2026-01-02T00:00:00Z',
        ...overrides,
      });

      beforeEach(() => {
        written = false;
        sectionUpsert = sandbox.stub().resolves({ error: null });
        const baseFrom = mockDataAccess.services.postgrestClient.from;
        client = {
          from: sandbox.stub().callsFake((table) => {
            if (table === 'brand_section_edits') {
              return { upsert: sectionUpsert };
            }
            const query = baseFrom(table);
            if (table === 'brands') {
              query.maybeSingle = sandbox.stub().callsFake(async () => ({
                data: brandRow(written ? { name: 'New Name' } : {}), error: null,
              }));
            }
            return query;
          }),
        };
      });

      const patch = async (attributes, { failAfterWrite, rejectBeforeWrite } = {}) => {
        const updateBrand = sandbox.stub().callsFake(async ({ onParentWritten }) => {
          // `written` flips the after-read; a rejection leaves another writer's change there.
          written = true;
          if (rejectBeforeWrite) {
            throw rejectBeforeWrite;
          }
          onParentWritten();
          if (failAfterWrite) {
            throw failAfterWrite;
          }
          return { id: BRAND_UUID, name: 'New Name', status: 'active' };
        });
        const controller = await buildUpdateController({
          updateBrand,
          readSerenityFlagScopes: sandbox.stub().resolves({ orgRow: null, brandRows: new Map() }),
        });
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { name: 'New Name', description: 'Same' },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
          attributes,
          log: loggerStub,
        });
        return { response, updateBrand };
      };

      it('stamps exactly the changed section for a person', async () => {
        const { response, updateBrand } = await patch(person);

        expect(response.status).to.equal(200);
        expect(updateBrand).to.have.been.calledOnce;
        expect(client.from).to.have.been.calledWith('brand_section_edits');
        expect(sectionUpsert).to.have.been.calledOnceWith([{
          organization_id: ORGANIZATION_ID,
          brand_id: BRAND_UUID,
          section: 'name',
          updated_by: 'user@test.com',
        }], { onConflict: 'brand_id,section' });
      });

      it('returns the unchanged 200 response when the stamp fails', async () => {
        const { response: baseline } = await patch(context.attributes);
        expect(client.from).not.to.have.been.calledWith('brand_section_edits');
        written = false;
        sectionUpsert.resolves({ error: { message: 'permission denied' } });

        const { response } = await patch(person);

        expect(response.status).to.equal(200);
        expect(sectionUpsert).to.have.been.calledOnce;
        expect(await response.json()).to.deep.equal(await baseline.json());
        expect(loggerStub.warn).to.have.been.calledWithMatch('brand-section-edits: section edits not stamped', {
          phase: 'commit',
          organizationId: ORGANIZATION_ID,
          brandId: BRAND_UUID,
          keys: ['name', 'description', 'brandAliases'],
          error: 'Failed to stamp section edits: permission denied',
        });
      });

      it('stamps what a partial save committed before its competitor conflict', async () => {
        const conflict = Object.assign(new Error('Competitors changed since they were loaded'), {
          status: 409,
          code: 'brand_stale_write',
          competitorRecovery: { brandId: BRAND_UUID, previousCompetitors: [] },
        });

        const { response } = await patch(person, { failAfterWrite: conflict });

        expect(response.status).to.equal(409);
        expect(await response.json()).to.include({ partialSave: true, code: 'brand_stale_write' });
        expect(sectionUpsert).to.have.been.calledOnceWith([{
          organization_id: ORGANIZATION_ID,
          brand_id: BRAND_UUID,
          section: 'name',
          updated_by: 'user@test.com',
        }], { onConflict: 'brand_id,section' });
      });

      it('keeps a concurrent stamp when the save is rejected before writing', async () => {
        const stale = Object.assign(new Error('This brand was changed since it was loaded'), {
          status: 409,
          code: 'brand_stale_write',
        });

        const { response } = await patch(person, { rejectBeforeWrite: stale });

        expect(response.status).to.equal(409);
        expect(client.from).not.to.have.been.calledWith('brand_section_edits');
      });

      it('does not stamp when the write finds no brand', async () => {
        const updateBrand = sandbox.stub().resolves(null);
        const controller = await buildUpdateController({
          updateBrand,
          readSerenityFlagScopes: sandbox.stub().resolves({ orgRow: null, brandRows: new Map() }),
        });
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { name: 'New Name' },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
          attributes: person,
        });

        expect(response.status).to.equal(404);
        expect(updateBrand).to.have.been.calledOnce;
        expect(client.from.withArgs('brands')).to.have.been.calledTwice;
        expect(client.from).not.to.have.been.calledWith('brand_section_edits');
      });
    });

    describe('promptPreferences (job-owned field)', () => {
      // AccessControlUtil is fully overridden so hasAdminAccess is deterministic (the
      // shared top-level context is an admin). Storage is stubbed so each test asserts
      // exactly what was — or was not — written.
      async function buildPrefsController({
        hasAdminAccess = () => true,
        hasAccess = async () => true,
        hasS2SCapability = sinon.stub().resolves({ allowed: false, reason: 'no-capability' }),
        setBrandPromptPreferences = sinon.stub().resolves({ matched: true, changed: true }),
        resolveBrandUuid = sinon.stub().resolves(BRAND_UUID),
      } = {}) {
        const updateBrand = sinon.stub().resolves({ id: BRAND_UUID });
        const Mocked = await esmock('../../src/controllers/brands.js', {
          '../../src/support/access-control-util.js': {
            default: {
              fromContext: () => ({
                hasAccess,
                hasAdminAccess,
                hasS2SCapability,
                hasOrgCapability: async () => ({ allowed: true, reason: 'admin', capability: '' }),
              }),
            },
          },
          '../../src/support/brands-storage.js': {
            updateBrand,
            setBrandPromptPreferences,
            getBrandCompetitors: sinon.stub().resolves([]),
          },
          '../../src/support/prompts-storage.js': { resolveBrandUuid },
        });
        return {
          controller: Mocked.default(context, loggerStub, mockEnv),
          updateBrand,
          setBrandPromptPreferences,
        };
      }

      const customerAuth = { getType: () => 'ims', profile: { email: 'user@test.com' } };
      const s2sAuth = {
        getType: () => 'jwt',
        isS2SConsumer: () => true,
        isS2SAdmin: () => false,
        profile: { email: 'drs@service' },
      };

      function prefsRequest(authInfo, data, params = {}) {
        return {
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, ...params },
          data,
          dataAccess: mockDataAccess,
          attributes: { authInfo },
          invocation: { id: 'req-1' },
        };
      }

      describe('PATCH ignores it', () => {
        it('strips promptPreferences from an admin PATCH but persists other fields', async () => {
          const { controller, updateBrand } = await buildPrefsController();
          const response = await controller.updateBrandForOrg(
            prefsRequest(customerAuth, { name: 'Updated Brand', promptPreferences: { topic: {} } }),
          );
          expect(response.status).to.equal(200);
          const { updates } = updateBrand.firstCall.args[0];
          expect(updates).to.not.have.property('promptPreferences');
          expect(updates).to.have.property('name', 'Updated Brand');
        });

        it('strips an invalid promptPreferences instead of rejecting the PATCH', async () => {
          const { controller, updateBrand } = await buildPrefsController({
            hasAdminAccess: () => false,
          });
          const response = await controller.updateBrandForOrg(
            prefsRequest(customerAuth, { name: 'Updated Brand', promptPreferences: 'nope' }),
          );
          expect(response.status).to.equal(200);
          expect(updateBrand.firstCall.args[0].updates).to.not.have.property('promptPreferences');
        });
      });

      describe('PUT .../prompt-preferences', () => {
        const PREFS = { avoid_themes: [{ name: 'Resale', description: 'd', examples: [] }] };

        it('lets an admin set it through the RPC-backed storage call', async () => {
          const {
            controller, setBrandPromptPreferences, updateBrand,
          } = await buildPrefsController();
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: PREFS }),
          );
          expect(response.status).to.equal(200);
          expect(await response.json()).to.deep.equal({ promptPreferences: PREFS });
          expect(setBrandPromptPreferences).to.have.been.calledOnce;
          const args = setBrandPromptPreferences.firstCall.args[0];
          expect(args).to.include({ organizationId: ORGANIZATION_ID, brandId: BRAND_UUID });
          expect(args.promptPreferences).to.deep.equal(PREFS);
          expect(updateBrand).to.not.have.been.called;
        });

        it('lets an S2S consumer with brand:write set it', async () => {
          const hasS2SCapability = sinon.stub().resolves({ allowed: true, clientId: 'drs', consumerId: 'c1' });
          const { controller, setBrandPromptPreferences } = await buildPrefsController(
            { hasAdminAccess: () => false, hasS2SCapability },
          );
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(s2sAuth, { promptPreferences: {} }),
          );
          expect(response.status).to.equal(200);
          expect(hasS2SCapability).to.have.been.calledWith('brand:write');
          expect(setBrandPromptPreferences).to.have.been.calledOnce;
        });

        it('returns 403 for a customer or an S2S consumer without brand:write', async () => {
          const { controller, setBrandPromptPreferences } = await buildPrefsController(
            { hasAdminAccess: () => false },
          );
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(s2sAuth, { promptPreferences: PREFS }),
          );
          expect(response.status).to.equal(403);
          expect(setBrandPromptPreferences).to.not.have.been.called;
          expect(loggerStub.info).to.have.been.calledWithMatch(/\[acl\] Denied .*reason=no-capability/);
        });

        it('returns 403 when the caller has no access to the organization', async () => {
          const { controller, setBrandPromptPreferences } = await buildPrefsController(
            { hasAccess: async () => false },
          );
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: PREFS }),
          );
          expect(response.status).to.equal(403);
          expect(setBrandPromptPreferences).to.not.have.been.called;
        });

        [
          ['a string', 'not an object', 'promptPreferences must be an object (send {} to clear)'],
          ['an array', ['nope'], 'promptPreferences must be an object (send {} to clear)'],
          ['null', null, 'promptPreferences must be an object (send {} to clear)'],
          ['missing', undefined, 'promptPreferences must be an object (send {} to clear)'],
          ['oversize', { blob: 'x'.repeat(100001) }, 'promptPreferences must be at most 100000 characters'],
        ].forEach(([label, value, message]) => {
          it(`returns 400 for ${label}`, async () => {
            const { controller, setBrandPromptPreferences } = await buildPrefsController();
            const response = await controller.setBrandPromptPreferencesForOrg(
              prefsRequest(customerAuth, { promptPreferences: value }),
            );
            expect(response.status).to.equal(400);
            expect((await response.json()).message).to.equal(message);
            expect(setBrandPromptPreferences).to.not.have.been.called;
          });
        });

        it('returns 400 for an unserializable value', async () => {
          const circular = {};
          circular.self = circular;
          const { controller } = await buildPrefsController();
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: circular }),
          );
          expect(response.status).to.equal(400);
          expect((await response.json()).message).to.equal('promptPreferences is not serializable');
        });

        it('returns 400 for a bad organization id or missing brand id', async () => {
          const { controller } = await buildPrefsController();
          const badOrg = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: {} }, { spaceCatId: 'nope' }),
          );
          expect(badOrg.status).to.equal(400);
          const noBrand = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: {} }, { brandId: '' }),
          );
          expect(noBrand.status).to.equal(400);
        });

        it('returns 404 when the organization does not exist', async () => {
          mockDataAccess.Organization.findById.resolves(null);
          const { controller, setBrandPromptPreferences } = await buildPrefsController();
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: {} }),
          );
          expect(response.status).to.equal(404);
          expect(setBrandPromptPreferences).to.not.have.been.called;
        });

        it('returns 503 when PostgREST is not available', async () => {
          const { controller } = await buildPrefsController();
          const response = await controller.setBrandPromptPreferencesForOrg({
            ...prefsRequest(customerAuth, { promptPreferences: {} }),
            dataAccess: { ...mockDataAccess, services: {} },
          });
          expect(response.status).to.equal(503);
        });

        it('returns 404 when the brand does not resolve', async () => {
          const { controller, setBrandPromptPreferences } = await buildPrefsController(
            { resolveBrandUuid: sinon.stub().resolves(null) },
          );
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: {} }),
          );
          expect(response.status).to.equal(404);
          expect(setBrandPromptPreferences).to.not.have.been.called;
        });

        it('returns 404 when the RPC matches no brand in the organization', async () => {
          const { controller } = await buildPrefsController({
            setBrandPromptPreferences: sinon.stub().resolves({ matched: false, changed: false }),
          });
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: {} }),
          );
          expect(response.status).to.equal(404);
        });

        it('returns 500 when storage throws', async () => {
          const { controller } = await buildPrefsController({
            setBrandPromptPreferences: sinon.stub().rejects(new Error('boom')),
          });
          const response = await controller.setBrandPromptPreferencesForOrg(
            prefsRequest(customerAuth, { promptPreferences: {} }),
          );
          expect(response.status).to.equal(500);
        });
      });
    });

    describe('POST .../brand-context-prefill (LLMO-8282)', () => {
      const DRAFT = 'Who we are\n- Brand: Acme [To confirm]';

      async function buildPrefillController({
        hasAdminAccess = () => true,
        hasAccess = async () => true,
        hasS2SCapability = sinon.stub().resolves({ allowed: false, reason: 'no-capability' }),
        prefillBrandContext = sinon.stub().resolves({ prefilled: true, found: true, reason: 'first_draft' }),
        resolveBrandUuid = sinon.stub().resolves(BRAND_UUID),
      } = {}) {
        const updateBrand = sinon.stub().resolves({ id: BRAND_UUID });
        const Mocked = await esmock('../../src/controllers/brands.js', {
          '../../src/support/access-control-util.js': {
            default: {
              fromContext: () => ({ hasAccess, hasAdminAccess, hasS2SCapability }),
            },
          },
          '../../src/support/brands-storage.js': { updateBrand, prefillBrandContext },
          '../../src/support/prompts-storage.js': { resolveBrandUuid },
        });
        return {
          controller: Mocked.default(context, loggerStub, mockEnv),
          prefillBrandContext,
          updateBrand,
        };
      }

      const customerAuth = { getType: () => 'ims', profile: { email: 'user@test.com' } };
      const s2sAuth = {
        getType: () => 'jwt',
        isS2SConsumer: () => true,
        isS2SAdmin: () => false,
        profile: { email: 'mystique@service' },
      };

      function prefillRequest(authInfo, data, params = {}) {
        return {
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID, ...params },
          data,
          dataAccess: mockDataAccess,
          attributes: { authInfo },
          invocation: { id: 'req-1' },
        };
      }

      it('lets an S2S consumer with brand:write prefill a blank brandContext', async () => {
        const hasS2SCapability = sinon.stub().resolves({ allowed: true, clientId: 'mystique', consumerId: 'c1' });
        const { controller, prefillBrandContext, updateBrand } = await buildPrefillController(
          { hasAdminAccess: () => false, hasS2SCapability },
        );
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(s2sAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({ prefilled: true, reason: 'first_draft' });
        expect(hasS2SCapability).to.have.been.calledWith('brand:write');
        expect(prefillBrandContext).to.have.been.calledOnceWith(sinon.match({
          organizationId: ORGANIZATION_ID,
          brandId: BRAND_UUID,
          brandContext: DRAFT,
        }));
        expect(updateBrand).to.not.have.been.called;
        expect(loggerStub.info).to.have.been.calledWithMatch(/\[s2s\] POST .*brand-context-prefill granted clientId=mystique/);
        expect(loggerStub.info).to.have.been.calledWithMatch(
          `[brand-context-prefill] brand=${BRAND_UUID} org=${ORGANIZATION_ID} prefilled=true reason=first_draft actor=mystique requestId=req-1`,
        );
      });

      it('lets an admin prefill without an S2S capability check', async () => {
        const hasS2SCapability = sinon.stub().resolves({ allowed: false });
        const { controller, prefillBrandContext } = await buildPrefillController(
          { hasS2SCapability },
        );
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(200);
        expect(hasS2SCapability).to.not.have.been.called;
        expect(prefillBrandContext).to.have.been.calledOnce;
        expect(loggerStub.info).to.have.been.calledWithMatch(/\[brand-context-prefill\] .*prefilled=true reason=first_draft actor=admin /);
      });

      it('logs placeholders when the S2S grant carries no ids and there is no invocation id', async () => {
        const hasS2SCapability = sinon.stub().resolves({ allowed: true });
        const { controller } = await buildPrefillController(
          { hasAdminAccess: () => false, hasS2SCapability },
        );
        const response = await controller.prefillBrandContextForOrg({
          ...prefillRequest(s2sAuth, { brandContext: DRAFT }),
          invocation: undefined,
        });
        expect(response.status).to.equal(200);
        expect(loggerStub.info).to.have.been.calledWithMatch(/granted clientId=n\/a consumerId=n\/a capability=brand:write requestId=unknown/);
      });

      it('returns prefilled false when the brand has a brandContext or was prefilled before', async () => {
        const { controller } = await buildPrefillController({
          prefillBrandContext: sinon.stub().resolves({ prefilled: false, found: true, reason: 'customer_text' }),
        });
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(200);
        expect(await response.json()).to.deep.equal({ prefilled: false, reason: 'customer_text' });
      });

      it('returns 403 for a customer', async () => {
        const hasS2SCapability = sinon.stub().resolves({ allowed: false, reason: 'not-s2s' });
        const { controller, prefillBrandContext } = await buildPrefillController(
          { hasAdminAccess: () => false, hasS2SCapability },
        );
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(403);
        expect((await response.json()).message).to.equal('Only admins or S2S consumers with brand:write can prefill brandContext');
        expect(prefillBrandContext).to.not.have.been.called;
        expect(loggerStub.info).to.have.been.calledWithMatch(/\[acl\] Denied POST .*brand-context-prefill - reason=not-s2s clientId=n\/a consumerId=n\/a requestId=req-1/);
      });

      it('returns 403 for an S2S consumer without brand:write and logs its ids', async () => {
        const hasS2SCapability = sinon.stub().resolves({
          allowed: false, reason: 'missing-capability', clientId: 'other-job', consumerId: 'c9',
        });
        const { controller, prefillBrandContext } = await buildPrefillController(
          { hasAdminAccess: () => false, hasS2SCapability },
        );
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(s2sAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(403);
        expect(prefillBrandContext).to.not.have.been.called;
        expect(loggerStub.info).to.have.been.calledWithMatch(/\[acl\] Denied POST .*brand-context-prefill - reason=missing-capability clientId=other-job consumerId=c9 requestId=req-1/);
      });

      it('returns 403 when the caller has no access to the organization', async () => {
        const { controller, prefillBrandContext } = await buildPrefillController(
          { hasAccess: async () => false },
        );
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(403);
        expect(prefillBrandContext).to.not.have.been.called;
      });

      [
        ['missing', undefined, 'brandContext must be a non-empty string'],
        ['null', null, 'brandContext must be a non-empty string'],
        ['a number', 42, 'brandContext must be a non-empty string'],
        ['whitespace only', '  \n\t ', 'brandContext must be a non-empty string'],
        ['only unsafe characters', '\u200B\u202E', 'brandContext must be a non-empty string'],
        ['oversize', 'x'.repeat(4001), 'brandContext must be at most 4000 characters'],
      ].forEach(([label, value, message]) => {
        it(`returns 400 for ${label}`, async () => {
          const { controller, prefillBrandContext } = await buildPrefillController();
          const response = await controller.prefillBrandContextForOrg(
            prefillRequest(customerAuth, { brandContext: value }),
          );
          expect(response.status).to.equal(400);
          expect((await response.json()).message).to.equal(message);
          expect(prefillBrandContext).to.not.have.been.called;
        });
      });

      it('returns 400 when no body is sent', async () => {
        const { controller } = await buildPrefillController();
        const response = await controller.prefillBrandContextForOrg({
          ...prefillRequest(customerAuth),
          data: undefined,
        });
        expect(response.status).to.equal(400);
      });

      it('accepts exactly 4000 characters after trimming', async () => {
        const { controller, prefillBrandContext } = await buildPrefillController();
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: `  ${'x'.repeat(4000)}  ` }),
        );
        expect(response.status).to.equal(200);
        expect(prefillBrandContext).to.have.been.calledOnceWith(sinon.match({ brandContext: 'x'.repeat(4000) }));
      });

      it('passes the sanitized, trimmed value to storage', async () => {
        const { controller, prefillBrandContext } = await buildPrefillController();
        await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: '  Who we are\u200B  ' }),
        );
        expect(prefillBrandContext).to.have.been.calledOnceWith(sinon.match({ brandContext: 'Who we are' }));
      });

      it('returns 400 for a bad organization id or missing brand id', async () => {
        const { controller } = await buildPrefillController();
        const badOrg = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }, { spaceCatId: 'nope' }),
        );
        expect(badOrg.status).to.equal(400);
        const noBrand = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }, { brandId: '' }),
        );
        expect(noBrand.status).to.equal(400);
        const noParams = await controller.prefillBrandContextForOrg({
          ...prefillRequest(customerAuth, { brandContext: DRAFT }),
          params: undefined,
        });
        expect(noParams.status).to.equal(400);
      });

      it('returns 404 when the organization does not exist', async () => {
        mockDataAccess.Organization.findById.resolves(null);
        const { controller, prefillBrandContext } = await buildPrefillController();
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(404);
        expect(prefillBrandContext).to.not.have.been.called;
      });

      it('returns 503 when PostgREST is not available', async () => {
        const { controller } = await buildPrefillController();
        const response = await controller.prefillBrandContextForOrg({
          ...prefillRequest(customerAuth, { brandContext: DRAFT }),
          dataAccess: { ...mockDataAccess, services: {} },
        });
        expect(response.status).to.equal(503);
      });

      it('returns 404 without echoing the brand id when the brand does not resolve', async () => {
        const { controller, prefillBrandContext } = await buildPrefillController(
          { resolveBrandUuid: sinon.stub().resolves(null) },
        );
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }, { brandId: 'Acme Brand' }),
        );
        expect(response.status).to.equal(404);
        expect((await response.json()).message).to.equal('Brand not found');
        expect(prefillBrandContext).to.not.have.been.called;
      });

      it('returns 404 when the brand is soft-deleted', async () => {
        const { controller, prefillBrandContext } = await buildPrefillController({
          prefillBrandContext: sinon.stub().resolves({ prefilled: false, found: false }),
        });
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(404);
        expect((await response.json()).message).to.equal('Brand not found');
        expect(prefillBrandContext).to.have.been.calledOnce;
      });

      it('returns a fixed 500 body and header and logs storage detail with the brand UUID', async () => {
        const { controller } = await buildPrefillController({
          prefillBrandContext: sinon.stub().rejects(
            new Error('Failed to prefill brand context', { cause: { message: 'pg detail' } }),
          ),
        });
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }),
        );
        expect(response.status).to.equal(500);
        expect((await response.json()).message).to.equal('Internal server error');
        expect(response.headers.get('x-error')).to.equal('Internal server error');
        expect(loggerStub.error).to.have.been.calledWithMatch(
          `Error prefilling brand context for brand ${BRAND_UUID} in organization ${ORGANIZATION_ID} (pg detail):`,
        );
      });

      it('logs the quoted brand reference when it fails before the brand resolves', async () => {
        const { controller } = await buildPrefillController({
          resolveBrandUuid: sinon.stub().rejects(new Error('boom')),
        });
        const response = await controller.prefillBrandContextForOrg(
          prefillRequest(customerAuth, { brandContext: DRAFT }, { brandId: 'Acme Brand' }),
        );
        expect(response.status).to.equal(500);
        expect((await response.json()).message).to.equal('Internal server error');
        expect(response.headers.get('x-error')).to.equal('Internal server error');
        expect(loggerStub.error).to.have.been.calledWithMatch(
          `Error prefilling brand context for brand "Acme Brand" in organization ${ORGANIZATION_ID}:`,
        );
      });
    });

    describe('primary-site re-point (serenity-docs#349)', () => {
      const OLD_SITE = '0b4dcf79-fe5f-410b-b11f-641f0bf56da3';
      const NEW_SITE = 'b2222222-2222-4222-b222-222222222222';
      const NEW_BASE_URL = 'https://new-site.com';

      // Real preflight reads; vendor calls and brand writes are separately observable.
      function sitesPostgrest({
        targetSite = { id: NEW_SITE, base_url: NEW_BASE_URL, organization_id: ORGANIZATION_ID },
        primaryOwners = [],
        sharingEnabled = true,
        ownersError = null,
        targetError = null,
      } = {}) {
        return {
          rpc: sandbox.stub().callsFake((name, params) => {
            expect(name).to.equal('wrpc_admit_brand_primary_binding');
            return Promise.resolve({
              data: ownersError || primaryOwners.length ? null : {
                admitted: true,
                expected_updated_at: params.p_expected_updated_at,
                qualification_revision: 'qualification-v1',
              },
              error: ownersError || (primaryOwners.length
                ? { message: sharingEnabled ? 'shared_site_not_eligible' : 'shared_sites_not_enabled' }
                : null),
            });
          }),
          from: sinon.stub().callsFake((table) => ({
            then: (resolve) => resolve({
              data: table === 'brands' ? primaryOwners : [{ flag_value: sharingEnabled }],
              count: primaryOwners.length,
              error: table === 'brands' ? ownersError : null,
            }),
            select: sinon.stub().returnsThis(),
            eq: sinon.stub().returnsThis(),
            neq: sinon.stub().returnsThis(),
            maybeSingle: sinon.stub().resolves({
              data: table === 'organizations' ? { semrush_workspace_id: 'org-ws' } : targetSite,
              error: targetError,
            }),
          })),
        };
      }

      async function buildRepointController({
        current,
        updateBrand = sinon.stub().resolves({
          ...current, baseSiteId: NEW_SITE, baseUrl: NEW_BASE_URL,
        }),
        assertPrimarySiteAvailable = sinon.stub().resolves({
          existing: null,
          candidateId: BRAND_UUID,
          admission: {
            admitted: true,
            expected_updated_at: '2026-01-01T00:00:00Z',
            qualification_revision: null,
          },
        }),
        propagateSiteUrlToSemrush = sinon.stub().resolves({ projectsUpdated: 1 }),
        projectsForSite = sinon.stub().resolves([{ getSemrushProjectId: () => 'proj-1' }]),
        relinkSiteForRows = sinon.stub().resolves(),
      } = {}) {
        const Mocked = await esmock('../../src/controllers/brands.js', {
          '../../src/support/brands-storage.js': {
            updateBrand,
            getBrandById: sinon.stub().resolves(current),
            assertPrimarySiteAvailable,
            readSerenityFlagScopes: sinon.stub().resolves({ orgRow: null, brandRows: new Map() }),
            getBrandCompetitors: sinon.stub().resolves([]),
          },
          '../../src/support/prompts-storage.js': { resolveBrandUuid: sinon.stub().resolves(BRAND_UUID) },
          '../../src/support/serenity/site-url-propagation.js': { propagateSiteUrlToSemrush },
          '../../src/support/serenity/mapping-rows.js': { projectsForSite, relinkSiteForRows },
          '../../src/support/serenity/rest-transport.js': {
            createSerenityTransport: sinon.stub().returns({ name: 't' }),
          },
          '../../src/support/utils.js': { resolveSemrushImsToken: sinon.stub().resolves('ims-tok') },
        });
        const stubs = {
          updateBrand,
          assertPrimarySiteAvailable,
          propagateSiteUrlToSemrush,
          projectsForSite,
          relinkSiteForRows,
        };
        return { controller: Mocked.default(context, loggerStub, mockEnv), stubs };
      }

      function repointRequest(dataAccessOverride) {
        return {
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { baseSiteId: NEW_SITE },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: dataAccessOverride } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        };
      }

      [true, false].forEach((sharingEnabled) => {
        it(`rejects an occupied eligible target before vendor mutation with sharing ${sharingEnabled}`, async () => {
          const current = {
            id: BRAND_UUID,
            name: 'Acme',
            status: 'active',
            baseSiteId: OLD_SITE,
            semrushSubWorkspaceId: 'ws-9',
          };
          const postgrestClient = sitesPostgrest({
            sharingEnabled,
            primaryOwners: [{ id: 'other-brand', semrush_sub_workspace_id: 'sibling-ws' }],
          });
          const storage = await import('../../src/support/brands-storage.js');
          if (sharingEnabled) {
            await expect(storage.assertSharedPrimarySiteEligible({
              organizationId: ORGANIZATION_ID,
              siteId: NEW_SITE,
              brandId: BRAND_UUID,
              semrushSubWorkspaceId: 'ws-9',
              postgrestClient,
              log: loggerStub,
            })).to.be.fulfilled;
          }
          const { controller, stubs } = await buildRepointController({
            current, assertPrimarySiteAvailable: storage.assertPrimarySiteAvailable,
          });
          const response = await controller.updateBrandForOrg(repointRequest(postgrestClient));
          expect(response.status).to.equal(409);
          expect(await response.json()).to.have.property(
            'code',
            sharingEnabled ? 'shared_site_not_eligible' : 'shared_sites_not_enabled',
          );
          expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
          expect(stubs.relinkSiteForRows).to.not.have.been.called;
          expect(stubs.updateBrand).to.not.have.been.called;
        });
      });

      [
        [undefined, true],
        ['PGRST202', false],
        ['42883', false],
      ].forEach(([code, retryable]) => {
        it(`returns sanitized admission retryability ${retryable} for ${code ?? 'transient failure'}`, async () => {
          const storage = await import('../../src/support/brands-storage.js');
          const { controller, stubs } = await buildRepointController({
            current: {
              id: BRAND_UUID,
              name: 'Acme',
              status: 'active',
              baseSiteId: OLD_SITE,
              semrushSubWorkspaceId: 'ws-9',
            },
            assertPrimarySiteAvailable: storage.assertPrimarySiteAvailable,
          });
          const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest({
            ownersError: { code, message: 'private-db-detail' },
          })));
          expect(response.status).to.equal(503);
          const body = await response.json();
          expect(body).to.include({ code: 'shared_site_admission_unavailable', retryable });
          expect(JSON.stringify(body)).to.not.include('private-db-detail');
          expect(loggerStub.error).to.have.been.calledWith(
            '[llmo-8301] primary-site admission unavailable',
            sinon.match({
              organizationId: ORGANIZATION_ID,
              siteId: NEW_SITE,
              code: 'shared_site_admission_unavailable',
              causeCode: code ?? '',
            }),
          );
          expect(JSON.stringify(loggerStub.error.args)).not.to.include('private-db-detail');
          expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
          expect(stubs.relinkSiteForRows).to.not.have.been.called;
          expect(stubs.updateBrand).to.not.have.been.called;
        });
      });

      it('sanitizes the target-site lookup failure before any repoint mutation', async () => {
        const { controller, stubs } = await buildRepointController({
          current: {
            id: BRAND_UUID,
            name: 'Acme',
            status: 'active',
            baseSiteId: OLD_SITE,
            semrushSubWorkspaceId: 'ws-9',
          },
        });
        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest({
          targetError: { message: 'private-target-detail' },
        })));
        expect(response.status).to.equal(500);
        expect(await response.json()).to.deep.equal({ message: 'Internal server error' });
        expect(response.headers.get('x-error')).to.equal('Internal server error');
        expect(loggerStub.error).to.have.been.calledWith(
          '[llmo-8295] target-site lookup failed',
          sinon.match({ organizationId: ORGANIZATION_ID, error: 'private-target-detail' }),
        );
        expect(stubs.updateBrand).to.not.have.been.called;
        expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
        expect(stubs.relinkSiteForRows).to.not.have.been.called;
      });

      ['23505', '23514'].forEach((code) => {
        it(`keeps untyped ${code} diagnostics out of the public response`, async () => {
          const { controller, stubs } = await buildRepointController({
            current: {
              id: BRAND_UUID,
              name: 'Acme',
              status: 'active',
              baseSiteId: OLD_SITE,
              semrushSubWorkspaceId: 'ws-9',
            },
          });
          stubs.updateBrand.rejects(Object.assign(new Error('private constraint detail'), { code }));
          const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));
          expect(response.status).to.equal(500);
          const body = await response.json();
          expect(body.message).to.equal('Internal server error');
          expect(body).not.to.have.property('code');
          expect(JSON.stringify(body)).not.to.include('private constraint detail');
          expect(response.headers.get('x-error')).to.equal(null);
        });
      });

      it('re-points an active Semrush brand: propagates new URL, re-links rows, returns 200', async () => {
        const current = {
          id: BRAND_UUID,
          name: 'Acme',
          status: 'active',
          baseSiteId: OLD_SITE,
          semrushSubWorkspaceId: 'ws-9',
          brandAliases: [{ name: 'Acme Inc', regions: [] }],
        };
        const { controller, stubs } = await buildRepointController({ current });

        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));

        expect(response.status).to.equal(200);
        expect(stubs.propagateSiteUrlToSemrush).to.have.been.calledOnce;
        expect(stubs.assertPrimarySiteAvailable).to.have.been.calledBefore(
          stubs.propagateSiteUrlToSemrush,
        );
        expect(stubs.assertPrimarySiteAvailable.firstCall.args[0]).to.include({
          organizationId: ORGANIZATION_ID,
          siteId: NEW_SITE,
          brandId: BRAND_UUID,
        });
        const propArgs = stubs.propagateSiteUrlToSemrush.firstCall.args[0];
        expect(propArgs.newBaseURL).to.equal(NEW_BASE_URL);
        expect(propArgs.workspaceId).to.equal('ws-9');
        expect(propArgs.siteId).to.equal(OLD_SITE);
        expect(propArgs.rows).to.have.length(1);
        // Re-link runs only AFTER a successful Semrush propagation.
        expect(stubs.relinkSiteForRows).to.have.been.calledOnceWith(
          sinon.match.any,
          sinon.match.array,
          NEW_SITE,
        );
        expect(stubs.propagateSiteUrlToSemrush).to.have.been.calledBefore(stubs.relinkSiteForRows);
        expect(stubs.updateBrand).to.have.been.calledBefore(stubs.relinkSiteForRows);
      });

      it('re-links and saves the new primary site despite pending publication', async () => {
        const current = {
          id: BRAND_UUID,
          name: 'Acme',
          status: 'active',
          baseSiteId: OLD_SITE,
          semrushSubWorkspaceId: 'ws-9',
          brandAliases: [],
        };
        const { controller, stubs } = await buildRepointController({
          current,
          propagateSiteUrlToSemrush: sinon.stub().resolves({
            projectsUpdated: 1, publishPending: true,
          }),
        });
        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));
        expect(response.status).to.equal(200);
        expect(stubs.relinkSiteForRows).to.have.been.calledOnce;
        expect(stubs.updateBrand).to.have.been.calledOnce;
        expect(await response.json()).to.include({ baseSiteId: NEW_SITE, publishPending: true });
      });

      it('preserves the final binding denial after vendor preparation without re-linking rows', async () => {
        const current = {
          id: BRAND_UUID,
          name: 'Acme',
          status: 'active',
          baseSiteId: OLD_SITE,
          semrushSubWorkspaceId: 'ws-9',
        };
        const { controller, stubs } = await buildRepointController({
          current,
          updateBrand: sandbox.stub().rejects(Object.assign(
            new Error('The brand changed; reload before retrying.'),
            { status: 409, code: 'brand_stale_write' },
          )),
        });
        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));
        expect(response.status).to.equal(409);
        const body = await response.json();
        expect(body).to.include({
          code: 'brand_stale_write',
          primarySiteUpdateIncomplete: true,
          semrushSyncPending: true,
        });
        expect(body.recovery).to.include({
          brandId: BRAND_UUID,
          previousSiteId: OLD_SITE,
          siteId: NEW_SITE,
          semrushSubWorkspaceId: 'ws-9',
          bindingState: 'unverified',
        });
        expect(stubs.propagateSiteUrlToSemrush).to.have.been.calledBefore(stubs.updateBrand);
        expect(stubs.updateBrand.firstCall.args[0].admission).to.include({
          expected_updated_at: '2026-01-01T00:00:00Z',
        });
        expect(stubs.relinkSiteForRows).to.not.have.been.called;
        expect(loggerStub.error).to.have.been.calledWith(
          '[llmo-8301] primary-site binding persistence unverified',
          sinon.match({
            operation: 'updateBrand',
            organizationId: ORGANIZATION_ID,
            brandId: BRAND_UUID,
            siteId: NEW_SITE,
            code: 'brand_stale_write',
          }),
        );
      });

      it('retains scoped recovery when persistence returns null after URL propagation', async () => {
        const { controller, stubs } = await buildRepointController({
          current: {
            id: BRAND_UUID,
            name: 'Acme',
            status: 'active',
            baseSiteId: OLD_SITE,
            semrushSubWorkspaceId: 'ws-9',
          },
          updateBrand: sandbox.stub().resolves(null),
        });
        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));
        expect(response.status).to.equal(503);
        const body = await response.json();
        expect(body).to.include({
          code: 'shared_site_admission_unavailable',
          retryable: true,
          primarySiteUpdateIncomplete: true,
          semrushSyncPending: true,
        });
        expect(body.recovery).to.include({
          brandId: BRAND_UUID,
          previousSiteId: OLD_SITE,
          siteId: NEW_SITE,
          semrushSubWorkspaceId: 'ws-9',
          bindingState: 'unverified',
        });
        expect(stubs.propagateSiteUrlToSemrush).to.have.been.calledBefore(stubs.updateBrand);
        expect(stubs.relinkSiteForRows).not.to.have.been.called;
      });

      it('passes through an occupied-target conflict before Semrush propagation or persistence', async () => {
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: OLD_SITE, semrushSubWorkspaceId: 'ws-9',
        };
        const { controller, stubs } = await buildRepointController({
          current,
          assertPrimarySiteAvailable: sinon.stub().rejects(Object.assign(
            new Error('Site is already in use'),
            { status: 409, code: 'siteUrlTaken' },
          )),
        });

        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));

        expect(response.status).to.equal(409);
        const body = await response.json();
        expect(body.code).to.equal('siteUrlTaken');
        expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
        expect(stubs.updateBrand).to.not.have.been.called;
      });

      it('rejects multiple target owners before vendor propagation or brand writes', async () => {
        const storage = await import('../../src/support/brands-storage.js');
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: OLD_SITE, semrushSubWorkspaceId: 'ws-9',
        };
        const { controller, stubs } = await buildRepointController({
          current,
          assertPrimarySiteAvailable: storage.assertPrimarySiteAvailable,
        });
        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest({
          primaryOwners: [
            { id: 'first-owner', semrush_sub_workspace_id: 'first-ws' },
            { id: 'second-owner', semrush_sub_workspace_id: 'second-ws' },
          ],
        })));
        expect(response.status).to.equal(409);
        expect((await response.json()).code).to.equal('shared_site_not_eligible');
        expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
        expect(stubs.relinkSiteForRows).to.not.have.been.called;
        expect(stubs.updateBrand).to.not.have.been.called;
      });

      it('makes no Semrush calls when re-pointing a non-Semrush (flat-mode) brand', async () => {
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: OLD_SITE, semrushSubWorkspaceId: null,
        };
        const { controller, stubs } = await buildRepointController({ current });

        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));

        expect(response.status).to.equal(200);
        expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
        expect(stubs.relinkSiteForRows).to.not.have.been.called;
        expect(stubs.updateBrand).to.have.been.calledOnce;
      });

      it('passes a quota 409 (code quotaExceeded) through and does not persist', async () => {
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: OLD_SITE, semrushSubWorkspaceId: 'ws-9',
        };
        const quotaErr = Object.assign(new Error('quota'), { status: 409, code: 'quotaExceeded' });
        const { controller, stubs } = await buildRepointController({
          current,
          propagateSiteUrlToSemrush: sinon.stub().rejects(quotaErr),
        });

        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));

        expect(response.status).to.equal(409);
        const body = await response.json();
        expect(body.code).to.equal('quotaExceeded');
        expect(stubs.relinkSiteForRows).to.not.have.been.called;
        expect(stubs.updateBrand).to.not.have.been.called;
      });

      it('maps a Semrush transport error to 502 without leaking upstream detail', async () => {
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: OLD_SITE, semrushSubWorkspaceId: 'ws-9',
        };
        const transportErr = new SerenityTransportError(503, 'Semrush POST https://gw/internal failed: 503', {});
        const { controller, stubs } = await buildRepointController({
          current,
          propagateSiteUrlToSemrush: sinon.stub().rejects(transportErr),
        });

        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));

        expect(response.status).to.equal(502);
        const body = await response.json();
        expect(body.message).to.equal('Failed to update the tracked URL in Semrush');
        expect(body.message).to.not.contain('gw/internal');
        expect(stubs.updateBrand).to.not.have.been.called;
      });

      it('does not intercept a cross-org / missing target: skips Semrush and defers to updateBrand (org-anchor guard owns brand_site_org_mismatch)', async () => {
        // A target that is missing (null) or belongs to another org must NOT be handled by
        // the re-point block — it falls through to updateBrand, whose anchor guard raises the
        // pre-existing `brand_site_org_mismatch` 409 (brands-storage.js / serenity-docs#346).
        // The controller must not short-circuit that with a bespoke 404, nor touch Semrush.
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: OLD_SITE, semrushSubWorkspaceId: 'ws-9',
        };
        const { controller, stubs } = await buildRepointController({ current });

        const response = await controller.updateBrandForOrg(
          // Target exists but in a DIFFERENT org — the cross-org case the IT test pins to 409.
          repointRequest(sitesPostgrest({
            targetSite: { id: NEW_SITE, base_url: NEW_BASE_URL, organization_id: 'some-other-org' },
          })),
        );

        // No Semrush side effects; the re-point block yielded to updateBrand.
        expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
        expect(stubs.relinkSiteForRows).to.not.have.been.called;
        expect(stubs.updateBrand).to.have.been.calledOnce;
        // updateBrand is stubbed to resolve here; the real 409 mapping is covered by the IT test.
        expect(response.status).to.equal(200);
      });

      it('treats re-submitting the same baseSiteId as a no-op (no Semrush, still 200)', async () => {
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: NEW_SITE, semrushSubWorkspaceId: 'ws-9',
        };
        const { controller, stubs } = await buildRepointController({ current });

        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));

        expect(response.status).to.equal(200);
        expect(stubs.propagateSiteUrlToSemrush).to.not.have.been.called;
        expect(stubs.updateBrand).to.have.been.calledOnce;
      });

      it('does not disguise a stale post-write read as success: a re-point whose '
        + 'updateBrand result still carries the OLD baseSiteId is surfaced as a hard '
        + 'error, never a lying 200 (live e2e regression)', async () => {
        // Live e2e testing on a real org found that a re-point onto a site already
        // listed among the brand's own secondary siteIds came back 200 with the
        // brand COMPLETELY unchanged (same baseSiteId, same updatedAt as the request's
        // expectedUpdatedAt) — no error, no side effect. This reproduces that exact
        // response shape by having updateBrand resolve a row that still carries the
        // OLD baseSiteId (as it would if updateBrand's own post-write re-read served
        // a stale snapshot) and asserts the controller now refuses to pass it through
        // as a successful re-point.
        const current = {
          id: BRAND_UUID, name: 'Acme', status: 'active', baseSiteId: OLD_SITE, semrushSubWorkspaceId: null,
        };
        const staleUnchangedRow = {
          ...current, baseSiteId: OLD_SITE, baseUrl: 'https://haha.com',
        };
        const { controller, stubs } = await buildRepointController({
          current,
          updateBrand: sinon.stub().resolves(staleUnchangedRow),
        });

        const response = await controller.updateBrandForOrg(repointRequest(sitesPostgrest()));

        expect(response.status).to.equal(500);
        const body = await response.json();
        expect(body.code).to.equal('brand_repoint_not_persisted');
        expect(stubs.updateBrand).to.have.been.calledOnce;
      });
    });

    it('re-syncs brand URLs across markets when a URL field changes on a sub-workspace brand', async () => {
      const updated = {
        id: BRAND_UUID,
        name: 'Updated Brand',
        semrushSubWorkspaceId: 'ws-9',
        urls: [{ value: 'https://acme.com' }],
        socialAccounts: [],
        earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const syncStub = sinon.stub().resolves({ markets: 1, created: 1, deleted: 0 });
      const transport = { name: 't', listProjects: sinon.stub().resolves({ items: [] }) };
      const createTransportStub = sinon.stub().returns(transport);
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: createTransportStub,
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { socialAccounts: [{ url: 'https://x.com/acme', regions: ['us'] }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(createTransportStub).to.have.been.calledOnce;
      expect(syncStub).to.have.been.calledOnceWith(
        transport,
        { urls: [{ value: 'https://acme.com' }], socialAccounts: [], earnedContent: [] },
        'ws-9',
      );
      const body = await response.json();
      expect(body.urls).to.deep.equal(updated.urls);
      expect(body.socialAccounts).to.deep.equal(updated.socialAccounts);
      expect(body.earnedContent).to.deep.equal(updated.earnedContent);
    });

    it('resolves the IMS token via resolveSemrushImsToken and forwards it to createSerenityTransport (promise-token path)', async () => {
      const updated = {
        id: BRAND_UUID,
        name: 'Updated Brand',
        semrushSubWorkspaceId: 'ws-9',
        urls: [{ value: 'https://acme.com' }],
        socialAccounts: [],
        earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const syncStub = sinon.stub().resolves({ markets: 1, created: 1, deleted: 0 });
      const transport = { name: 't', listProjects: sinon.stub().resolves({ items: [] }) };
      const createTransportStub = sinon.stub().returns(transport);
      const resolveSemrushImsTokenStub = sinon.stub().resolves('exchanged-ims-token');
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: createTransportStub,
        resolveSemrushImsToken: resolveSemrushImsTokenStub,
      });
      const requestContext = {
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { socialAccounts: [{ url: 'https://x.com/acme', regions: ['us'] }] },
        dataAccess: mockDataAccess,
        // Non-IMS bearer: only resolveSemrushImsToken's x-promise-token path can
        // produce an upstream token for this caller.
        pathInfo: { headers: { 'x-promise-token': 'raw-promise-token' } },
        attributes: { authInfo: { getType: () => 'jwt' } },
      };

      const response = await controller.updateBrandForOrg(requestContext);

      expect(response.status).to.equal(200);
      expect(resolveSemrushImsTokenStub).to.have.been.calledWith(
        requestContext,
        sinon.match.any,
        'brands',
      );
      expect(createTransportStub).to.have.been.calledWithMatch({ imsToken: 'exchanged-ims-token' });
    });

    it('rejects a sync-field edit with 403 when serenity is inactive and the brand has a sub-workspace (no row write, no re-sync)', async () => {
      const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9' });
      const syncStub = sinon.stub().resolves({});
      const createTransportStub = sinon.stub().returns({ name: 't' });
      const serenityActiveStub = sinon.stub().resolves(false);
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: createTransportStub,
        // Inactive brand, but it still carries a backfilled workspace pointer —
        // provisioned by an earlier wave, not yet released.
        getBrandById: sinon.stub().resolves({ id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9' }),
        isSerenityActiveForBrand: serenityActiveStub,
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(403);
      // Rejected before the row write, so neither the DB nor Semrush is touched.
      expect(updateBrandStub.called).to.equal(false);
      expect(syncStub.called).to.equal(false);
      expect(createTransportStub.called).to.equal(false);
      // The gate must be asked about THIS org AND THIS brand (2nd and 3rd
      // positional args) — asking about the org alone would give every brand it
      // owns the same answer, which is what this change exists to end.
      expect(serenityActiveStub).to.have.been.calledWith(
        sinon.match.any,
        ORGANIZATION_ID,
        BRAND_UUID,
        sinon.match.any,
      );
    });

    it('allows a sync-field edit when serenity is inactive but the brand is flat (no workspace) — plain backend update, no re-sync', async () => {
      const updated = { id: BRAND_UUID, name: 'Updated Brand', urls: [{ value: 'https://acme.com' }] };
      const updateBrandStub = sinon.stub().resolves(updated);
      const syncStub = sinon.stub().resolves({});
      const createTransportStub = sinon.stub().returns({ name: 't' });
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: createTransportStub,
        getBrandById: sinon.stub().resolves({ id: BRAND_UUID }), // no semrushSubWorkspaceId → flat
        isSerenityActiveForBrand: sinon.stub().resolves(false),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(updateBrandStub.calledOnce).to.equal(true);
      // No workspace → the re-sync block never runs even though URLs changed.
      expect(syncStub.called).to.equal(false);
      expect(createTransportStub.called).to.equal(false);
    });

    describe('status: active on a serenity brand', () => {
      const patchStatus = (controller, data = { status: 'active' }) => controller
        .updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data,
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

      it('returns 409 serenityActivationRequired for a pending brand and writes nothing', async () => {
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, status: 'active' });
        const serenityActiveStub = sinon.stub().resolves(true);
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: sinon.stub().resolves({ id: BRAND_UUID, status: 'pending' }),
          isSerenityActiveForBrand: serenityActiveStub,
        });

        const response = await patchStatus(controller);

        expect(response.status).to.equal(409);
        expect(response.headers.get('x-error')).to.equal(
          `Pending Serenity brands must be activated via POST /v2/orgs/${ORGANIZATION_ID}/brands/${BRAND_UUID}/serenity/activate`,
        );
        const body = await response.json();
        expect(body).to.deep.equal({
          brandId: BRAND_UUID,
          status: 'pending',
          error: 'serenityActivationRequired',
          message: `Pending Serenity brands must be activated via POST /v2/orgs/${ORGANIZATION_ID}/brands/${BRAND_UUID}/serenity/activate`,
        });
        expect(updateBrandStub.called).to.equal(false);
        expect(serenityActiveStub).to.have.been.calledWith(
          sinon.match.any,
          ORGANIZATION_ID,
          BRAND_UUID,
          sinon.match.any,
        );
      });

      it('lets an already-active brand keep status: active', async () => {
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, status: 'active' });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: sinon.stub().resolves({ id: BRAND_UUID, status: 'active' }),
        });

        const response = await patchStatus(controller);

        expect(response.status).to.equal(200);
        expect(updateBrandStub).to.have.been.calledOnce;
      });

      it('lets a pending brand activate when serenity is off for it', async () => {
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, status: 'active' });
        const getBrandByIdStub = sinon.stub().resolves({ id: BRAND_UUID, status: 'pending' });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: getBrandByIdStub,
          isSerenityActiveForBrand: sinon.stub().resolves(false),
        });

        const response = await patchStatus(controller);

        expect(response.status).to.equal(200);
        expect(updateBrandStub).to.have.been.calledOnce;
        expect(getBrandByIdStub).to.not.have.been.called;
      });

      it('does not read the flag for an edit that does not set status: active', async () => {
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, description: 'Updated' });
        const serenityActiveStub = sinon.stub().resolves(true);
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          isSerenityActiveForBrand: serenityActiveStub,
        });

        const response = await patchStatus(controller, { description: 'Updated' });

        expect(response.status).to.equal(200);
        expect(serenityActiveStub).to.not.have.been.called;
      });
    });

    it('forwards baseSiteId: null to storage so a pending brand can unset its primary URL (LLMO-5870)', async () => {
      const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Updated Brand' });
      const controller = await buildUpdateController({ updateBrand: updateBrandStub });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { baseSiteId: null },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      // The controller must not strip an explicit null — it is the unset signal the
      // storage layer gates on `existing.status === 'pending'`.
      expect(updateBrandStub.firstCall.args[0].updates).to.have.property('baseSiteId', null);
    });

    it('re-syncs brand aliases across markets when brandAliases changes on a sub-workspace brand', async () => {
      const updated = {
        id: BRAND_UUID,
        name: 'Updated Brand',
        semrushSubWorkspaceId: 'ws-9',
        brandAliases: [{ name: 'Acme', regions: [] }, { name: 'Acme DE', regions: ['de'] }],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const aliasSyncStub = sinon.stub().resolves({ rejected: [] });
      const transport = { name: 't', listProjects: sinon.stub().resolves({ items: [] }) };
      const createTransportStub = sinon.stub().returns(transport);
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandAliasesAcrossMarkets: aliasSyncStub,
        createSerenityTransport: createTransportStub,
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandAliases: [{ name: 'Acme', regions: [] }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(aliasSyncStub).to.have.been.calledOnceWith(
        transport,
        updated.brandAliases,
        'Updated Brand',
        'ws-9',
      );
      expect(aliasSyncStub.firstCall.args[5].renameBenchmark).to.equal(false);
      expect(aliasSyncStub.firstCall.args[5].previousName).to.equal(undefined);
      const body = await response.json();
      expect(body.brandAliases).to.deep.equal(updated.brandAliases);
    });

    it('re-syncs the display name across markets when a sub-workspace brand is renamed', async () => {
      const updated = {
        id: BRAND_UUID,
        name: 'Foxchase',
        semrushSubWorkspaceId: 'ws-9',
        brandAliases: [{ name: 'Foxchase of Alexandria', regions: [] }],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const aliasSyncStub = sinon.stub().resolves({ rejected: [] });
      const transport = { name: 't', listProjects: sinon.stub().resolves({ items: [] }) };
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        getBrandById: sinon.stub().resolves({ id: BRAND_UUID, name: 'AIR' }),
        getBrandAliases: sinon.stub().resolves([{ name: 'Foxchase of Alexandria', regions: [] }]),
        syncBrandAliasesAcrossMarkets: aliasSyncStub,
        createSerenityTransport: sinon.stub().returns(transport),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Foxchase' },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(aliasSyncStub).to.have.been.calledOnceWith(
        transport,
        updated.brandAliases,
        'Foxchase',
        'ws-9',
      );
      expect(aliasSyncStub.firstCall.args[5].previousAliases).to.deep.equal(updated.brandAliases);
      expect(aliasSyncStub.firstCall.args[5].renameBenchmark).to.equal(true);
      expect(aliasSyncStub.firstCall.args[5].keepPreviousNames).to.equal(true);
      expect(aliasSyncStub.firstCall.args[5].previousName).to.equal('AIR');
      expect(updateBrandStub.firstCall.args[0].updates).to.not.have.property('brandAliases');
      expect(updateBrandStub.firstCall.args[0].updates).to.not.have.property('keepPreviousNameAsAlias');
      expect(updateBrandStub.firstCall.args[0].appendBrandAlias).to.deep.equal({ name: 'AIR', regions: [] });
    });

    describe('rename while serenity is inactive for a sub-workspace brand', () => {
      async function renameInactive(name) {
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'AIR', semrushSubWorkspaceId: 'ws-9' });
        const aliasSyncStub = sinon.stub().resolves({ rejected: [] });
        const createTransportStub = sinon.stub().returns({ name: 't' });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: sinon.stub().resolves({ id: BRAND_UUID, name: 'AIR', semrushSubWorkspaceId: 'ws-9' }),
          getBrandAliases: sinon.stub().resolves([]),
          isSerenityActiveForBrand: sinon.stub().resolves(false),
          syncBrandAliasesAcrossMarkets: aliasSyncStub,
          createSerenityTransport: createTransportStub,
        });
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { name },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: '******' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });
        return {
          response, updateBrandStub, aliasSyncStub, createTransportStub,
        };
      }

      it('returns 403 and saves nothing when the name changes', async () => {
        const {
          response, updateBrandStub, aliasSyncStub, createTransportStub,
        } = await renameInactive('Foxchase');

        expect(response.status).to.equal(403);
        expect((await response.json()).message).to.equal('Serenity is not active for this brand');
        expect(updateBrandStub.called).to.equal(false);
        expect(createTransportStub.called).to.equal(false);
        expect(aliasSyncStub.called).to.equal(false);
      });

      it('saves normally when the same name is re-sent with extra spaces', async () => {
        const {
          response, updateBrandStub, aliasSyncStub, createTransportStub,
        } = await renameInactive(' AIR ');

        expect(response.status).to.equal(200);
        expect(updateBrandStub.calledOnce).to.equal(true);
        expect(createTransportStub.called).to.equal(false);
        expect(aliasSyncStub.called).to.equal(false);
      });
    });

    it('renames without keeping the previous name when keepPreviousNameAsAlias is false', async () => {
      const updateBrandStub = sinon.stub().resolves({
        id: BRAND_UUID, name: 'Foxchase', semrushSubWorkspaceId: 'ws-9', brandAliases: [],
      });
      const aliasSyncStub = sinon.stub().resolves({ rejected: [] });
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        getBrandById: sinon.stub().resolves({ id: BRAND_UUID, name: 'AIR' }),
        getBrandAliases: sinon.stub().resolves([]),
        syncBrandAliasesAcrossMarkets: aliasSyncStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Foxchase', keepPreviousNameAsAlias: false },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      const [{ updates, appendBrandAlias }] = updateBrandStub.firstCall.args;
      expect(updates).to.not.have.property('brandAliases');
      expect(updates).to.not.have.property('keepPreviousNameAsAlias');
      expect(appendBrandAlias).to.equal(undefined);
      expect(aliasSyncStub.firstCall.args[5]).to.include({
        renameBenchmark: true, keepPreviousNames: false, previousName: 'AIR',
      });
    });

    it('returns 400 when keepPreviousNameAsAlias is not a boolean, and saves nothing', async () => {
      const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Foxchase' });
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        getBrandById: sinon.stub().resolves({ id: BRAND_UUID, name: 'AIR' }),
      });

      for (const keepPreviousNameAsAlias of ['false', 0, null]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { name: 'Foxchase', keepPreviousNameAsAlias },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });
        expect(response.status).to.equal(400);
        // eslint-disable-next-line no-await-in-loop
        expect((await response.json()).message).to.equal('keepPreviousNameAsAlias must be true or false');
      }
      expect(updateBrandStub.called).to.equal(false);
    });

    describe('previous name kept as a brand alias on rename', () => {
      async function rename(data, { storedAliases = [] } = {}) {
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, name: data.name });
        const getBrandAliasesStub = sinon.stub().resolves(storedAliases);
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: sinon.stub().resolves({ id: BRAND_UUID, name: 'AIR' }),
          getBrandAliases: getBrandAliasesStub,
        });
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data,
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });
        expect(response.status).to.equal(200);
        const [{ updates, appendBrandAlias }] = updateBrandStub.firstCall.args;
        return { updates, appendBrandAlias, getBrandAliasesStub };
      }

      it('adds it to the aliases sent with the rename', async () => {
        const { updates } = await rename({ name: 'Foxchase', brandAliases: [{ name: 'Fox', regions: ['us'] }] });
        expect(updates.brandAliases).to.deep.equal([
          { name: 'Fox', regions: ['us'] },
          { name: 'AIR', regions: [] },
        ]);
      });

      it('does not re-add it when the same edit removes it as an alias', async () => {
        const { updates } = await rename(
          { name: 'Foxchase', brandAliases: [] },
          { storedAliases: [{ name: 'air', regions: [] }] },
        );
        expect(updates.brandAliases).to.deep.equal([]);
      });

      it('leaves the stored aliases untouched when it is already one of them', async () => {
        const { updates, appendBrandAlias } = await rename({ name: 'Foxchase' }, { storedAliases: [{ name: 'Air', regions: [] }] });
        expect(updates).to.not.have.property('brandAliases');
        expect(appendBrandAlias).to.equal(undefined);
      });

      it('does not add it when the request sends keepPreviousNameAsAlias false', async () => {
        const { updates } = await rename({
          name: 'Foxchase', brandAliases: [{ name: 'Fox', regions: [] }], keepPreviousNameAsAlias: false,
        });
        expect(updates.brandAliases).to.deep.equal([{ name: 'Fox', regions: [] }]);
      });

      it('appends it to the stored aliases when the request sends null aliases', async () => {
        const { updates, appendBrandAlias } = await rename(
          { name: 'Foxchase', brandAliases: null },
          { storedAliases: [{ name: 'Fox', regions: [] }] },
        );
        expect(updates.brandAliases).to.equal(null);
        expect(appendBrandAlias).to.deep.equal({ name: 'AIR', regions: [] });
      });
    });

    it('does not re-sync Semrush when the name is re-sent unchanged', async () => {
      const aliasSyncStub = sinon.stub().resolves({ rejected: [] });
      const createTransportStub = sinon.stub();
      const controller = await buildUpdateController({
        updateBrand: sinon.stub().resolves({ id: BRAND_UUID, name: 'Foxchase', semrushSubWorkspaceId: 'ws-9' }),
        getBrandById: sinon.stub().resolves({ id: BRAND_UUID, name: 'Foxchase' }),
        syncBrandAliasesAcrossMarkets: aliasSyncStub,
        createSerenityTransport: createTransportStub,
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: ' Foxchase ' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(aliasSyncStub).to.not.have.been.called;
      expect(createTransportStub).to.not.have.been.called;
    });

    describe('guarded alias reconciliation planning (LLMO-8228)', () => {
      let updateBrandStub;
      let enqueue;
      let createTransport;
      let aliasesSync;
      let urlsSync;
      let competitorsSync;
      let updated;
      let controller;
      let createAsyncJob;
      let sendMessage;
      let PlanningBrandsController;
      let oldAliases;

      before(async () => {
        ({ default: PlanningBrandsController } = await esmock('../../src/controllers/brands.js', {
          '../../src/support/brands-storage.js': {
            updateBrand: (...args) => updateBrandStub(...args),
            getBrandCompetitors: async () => [],
            getBrandAliases: async () => oldAliases,
            getBrandById: async () => ({ ...updated, status: 'active', baseSiteId: SITE_ID }),
          },
          '../../src/support/data-access.js': {
            createWriterPostgrestClient: (ctx) => ctx.dataAccess.services.postgrestClient,
          },
          '../../src/support/prompts-storage.js': { resolveBrandUuid: async () => BRAND_UUID },
          '../../src/support/serenity/rest-transport.js': {
            createSerenityTransport: (...args) => createTransport(...args),
          },
          '../../src/support/serenity/brand-urls.js': {
            syncBrandUrlsAcrossMarkets: (...args) => urlsSync(...args),
          },
          '../../src/support/serenity/competitor-benchmarks.js': {
            syncCompetitorBenchmarksAcrossMarkets: (...args) => competitorsSync(...args),
          },
          '../../src/support/serenity/brand-aliases.js': {
            syncBrandAliasesAcrossMarkets: (...args) => aliasesSync(...args),
          },
          '../../src/support/serenity/serenity-active.js': {
            isSerenityActiveForBrand: async () => true,
            isSerenityUiActiveForOrg: async () => false,
          },
          '../../src/support/utils.js': { resolveSemrushImsToken: async () => 'ims' },
          '../../src/support/serenity/handlers/alias-reconciliation-plan-job.js': {
            enqueueAliasReconciliationPlan: (...args) => enqueue(...args),
          },
        }));
      });

      beforeEach(() => {
        oldAliases = [];
        updated = {
          id: BRAND_UUID,
          name: 'Acme',
          semrushSubWorkspaceId: SITE_ID,
          brandAliases: [{ name: 'Acme Finance', regions: [] }],
        };
        updateBrandStub = sandbox.stub().resolves(updated);
        enqueue = sandbox.stub().resolves({ getId: () => SITE_ID });
        createTransport = sandbox.stub().returns({
          listProjects: sandbox.stub().resolves({ items: [] }),
        });
        aliasesSync = sandbox.stub().resolves({});
        urlsSync = sandbox.stub().resolves({});
        competitorsSync = sandbox.stub().resolves({});
        createAsyncJob = sandbox.stub().resolves({
          getId: () => SITE_ID, remove: sandbox.stub().resolves(),
        });
        sendMessage = sandbox.stub().resolves();
        controller = PlanningBrandsController(context, loggerStub, mockEnv);
      });

      function planningContext(data = { brandAliases: updated.brandAliases }, enabled = 'true') {
        return {
          ...context,
          env: {
            SERENITY_ALIAS_RECONCILIATION_PLAN_ENABLED: enabled,
            SERENITY_JOB_RUNNER_QUEUE_URL: 'queue',
            SERENITY_MARKET_JOBS_QUEUE_URL: 'market-queue',
          },
          pathInfo: {
            headers: { 'x-promise-token': 'dedicated-token', 'x-promise-audience': 'semrush' },
          },
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data,
          dataAccess: mockDataAccess,
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        };
      }

      it('accepts a durable plan after saving, without inline inventory or upstream writes', async () => {
        const response = await controller.updateBrandForOrg(planningContext());
        expect(response.status).to.equal(200);
        expect(await response.json()).to.include({
          semrushSyncPending: true,
          semrushReconciliationJobId: SITE_ID,
          semrushReconciliationMode: 'plan-only',
        });
        expect(enqueue.firstCall.args[1]).to.include({
          orgId: ORGANIZATION_ID, brandId: BRAND_UUID,
        });
        expect(enqueue.firstCall.args[1].brand).to.include(updated);
        sinon.assert.callOrder(updateBrandStub, enqueue);
        sinon.assert.notCalled(createTransport);
        sinon.assert.notCalled(aliasesSync);
      });

      ['urls', 'socialAccounts', 'earnedContent', 'competitors'].forEach((field) => {
        it(`rejects changed aliases combined with ${field} before any write or upstream call`, async () => {
          const response = await controller.updateBrandForOrg(planningContext({
            brandAliases: updated.brandAliases, [field]: [],
          }));
          expect(response.status).to.equal(400);
          sinon.assert.notCalled(updateBrandStub);
          sinon.assert.notCalled(enqueue);
          sinon.assert.notCalled(createTransport);
          sinon.assert.notCalled(aliasesSync);
          sinon.assert.notCalled(urlsSync);
          sinon.assert.notCalled(competitorsSync);
        });
      });

      it('rejects changed aliases combined with a rename before any write or upstream call', async () => {
        const response = await controller.updateBrandForOrg(planningContext({
          brandAliases: updated.brandAliases, name: 'Acme Corp',
        }));
        expect(response.status).to.equal(400);
        expect(await response.json()).to.deep.include({
          message: 'Save a brand rename separately from alias reconciliation planning',
        });
        sinon.assert.notCalled(updateBrandStub);
        sinon.assert.notCalled(enqueue);
        sinon.assert.notCalled(aliasesSync);
      });

      [
        [{ name: 'Acme Finance', regions: [] }],
        ['Acme Finance'],
        ['Acme Finance', 'Acme Finance'],
        null,
      ].forEach((brandAliases) => {
        it(`does not enqueue unchanged effective aliases (${JSON.stringify(brandAliases)})`, async () => {
          oldAliases = updated.brandAliases;
          const response = await controller.updateBrandForOrg(planningContext({ brandAliases }));
          expect(response.status).to.equal(200);
          sinon.assert.calledOnce(updateBrandStub);
          sinon.assert.notCalled(enqueue);
        });
      });

      it('preserves URL synchronization when a full-object round-trip includes unchanged aliases', async () => {
        oldAliases = updated.brandAliases;
        const response = await controller.updateBrandForOrg(planningContext({
          brandAliases: updated.brandAliases, urls: [],
        }));
        expect(response.status).to.equal(200);
        sinon.assert.notCalled(enqueue);
        sinon.assert.calledOnce(urlsSync);
      });

      it('compares normalized alias and region ordering without requesting another plan', async () => {
        oldAliases = [
          { name: 'Acme Finance', regions: ['us', 'de'] },
          { name: 'Acme Loans', regions: [] },
        ];
        const response = await controller.updateBrandForOrg(planningContext({
          brandAliases: [
            { name: 'Acme Loans' },
            { name: 'Acme Finance', regions: ['de', 'us', 'us'] },
          ],
        }));
        expect(response.status).to.equal(200);
        sinon.assert.notCalled(enqueue);
      });

      it('reports enqueue failure truthfully after the brand was saved', async () => {
        enqueue.rejects(new Error('Queue unavailable'));
        const response = await controller.updateBrandForOrg(planningContext());
        expect(response.status).to.equal(503);
        expect(await response.json()).to.deep.equal({
          error: 'reconciliationNotAccepted',
          message: 'Brand saved, but reconciliation planning was not accepted',
          brandSaved: true,
          brandId: BRAND_UUID,
          semrushSyncPending: true,
        });
        sinon.assert.calledOnce(updateBrandStub);
        sinon.assert.notCalled(aliasesSync);
        sinon.assert.notCalled(createTransport);
      });

      it('rejects an untyped promise token before saving the brand', async () => {
        const ctx = planningContext();
        delete ctx.pathInfo.headers['x-promise-audience'];
        const response = await controller.updateBrandForOrg(ctx);
        expect(response.status).to.equal(400);
        sinon.assert.notCalled(updateBrandStub);
        sinon.assert.notCalled(enqueue);
      });

      it('identifies the saved brand with the same resolved UUID used by the job', async () => {
        enqueue.rejects(new Error('Queue unavailable'));
        const ctx = planningContext();
        ctx.params.brandId = BRAND_UUID.toUpperCase();
        const response = await controller.updateBrandForOrg(ctx);
        expect(response.status).to.equal(503);
        expect((await response.json()).brandId).to.equal(BRAND_UUID);
        expect(enqueue.firstCall.args[1].brandId).to.equal(BRAND_UUID);
      });

      it('rejects missing queue configuration before saving the brand', async () => {
        const ctx = planningContext();
        delete ctx.env.SERENITY_MARKET_JOBS_QUEUE_URL;
        const response = await controller.updateBrandForOrg(ctx);
        expect(response.status).to.equal(503);
        expect(await response.json()).not.to.have.property('brandSaved');
        sinon.assert.notCalled(updateBrandStub);
      });

      it('rejects missing emitter configuration before saving or enqueueing', async () => {
        const ctx = planningContext();
        ctx.pathInfo.headers = { authorization: 'Bearer test-ims' };
        ctx.env.IMS_HOST = 'ims.test';
        ctx.env.IMS_PROMISE_SEMRUSH_EMITTER_CLIENT_ID = 'emitter';
        ctx.env.IMS_PROMISE_SEMRUSH_EMITTER_DEFINITION_ID = 'definition';
        const response = await controller.updateBrandForOrg(ctx);
        expect(response.status).to.equal(503);
        expect(await response.json()).not.to.have.property('brandSaved');
        sinon.assert.notCalled(updateBrandStub);
        sinon.assert.notCalled(enqueue);
        sinon.assert.notCalled(createAsyncJob);
        sinon.assert.notCalled(sendMessage);
      });

      it('rejects inactive provisioned alias edits before missing-queue preflight', async () => {
        const read = sandbox.stub().resolves(updated);
        const scopedController = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: read,
          isSerenityActiveForBrand: sandbox.stub().resolves(false),
          enqueueAliasReconciliationPlan: enqueue,
          createSerenityTransport: createTransport,
        });
        const ctx = planningContext();
        delete ctx.env.SERENITY_MARKET_JOBS_QUEUE_URL;
        const response = await scopedController.updateBrandForOrg(ctx);
        expect(response.status).to.equal(403);
        sinon.assert.calledOnce(read);
        sinon.assert.notCalled(updateBrandStub);
        sinon.assert.notCalled(enqueue);
        sinon.assert.notCalled(createTransport);
      });

      it('reads an inactive flat brand only once across rollout and planning preflight', async () => {
        const flat = { ...updated, semrushSubWorkspaceId: null };
        const read = sandbox.stub().resolves(flat);
        updateBrandStub.resolves(flat);
        const scopedController = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: read,
          isSerenityActiveForBrand: sandbox.stub().resolves(false),
          enqueueAliasReconciliationPlan: enqueue,
          createSerenityTransport: createTransport,
        });
        const response = await scopedController.updateBrandForOrg(planningContext());
        expect(response.status).to.equal(200);
        sinon.assert.calledOnce(read);
        sinon.assert.notCalled(enqueue);
        sinon.assert.notCalled(createTransport);
      });

      [undefined, 'false', 'TRUE'].forEach((enabled) => {
        it(`preserves synchronous alias behavior when the gate is ${String(enabled)}`, async () => {
          const ctx = planningContext();
          ctx.env.SERENITY_ALIAS_RECONCILIATION_PLAN_ENABLED = enabled;
          const response = await controller.updateBrandForOrg(ctx);
          expect(response.status).to.equal(200);
          sinon.assert.notCalled(enqueue);
          sinon.assert.calledOnce(aliasesSync);
        });
      });

      it('does not enqueue flat-mode brands', async () => {
        updateBrandStub.resolves({ ...updated, semrushSubWorkspaceId: null });
        const response = await controller.updateBrandForOrg(planningContext());
        expect(response.status).to.equal(200);
        sinon.assert.notCalled(enqueue);
      });

      it('rejects a combined primary-site switch before saving or upstream mutation', async () => {
        const response = await controller.updateBrandForOrg(planningContext({
          brandAliases: updated.brandAliases, baseSiteId: BRAND_UUID,
        }));
        expect(response.status).to.equal(400);
        sinon.assert.notCalled(updateBrandStub);
        sinon.assert.notCalled(enqueue);
        sinon.assert.notCalled(createTransport);
      });

      it('wires saved-brand acceptance to the real durable runner and a secret-free SQS message', async () => {
        const { enqueueAliasReconciliationPlan } = await import(
          '../../src/support/serenity/handlers/alias-reconciliation-plan-job.js'
        );
        const wiredController = await buildUpdateController({
          updateBrand: updateBrandStub,
          enqueueAliasReconciliationPlan,
          createSerenityTransport: createTransport,
        });
        const ctx = planningContext();
        ctx.env.SERENITY_JOB_RUNNER_QUEUE_URL = 'queue';
        ctx.pathInfo = {
          headers: { 'x-promise-token': 'dedicated-token', 'x-promise-audience': 'semrush' },
        };
        ctx.dataAccess = { ...mockDataAccess, AsyncJob: { create: createAsyncJob } };
        ctx.sqs = { sendMessage };
        const response = await wiredController.updateBrandForOrg(ctx);
        expect(response.status).to.equal(200);
        expect(await response.json()).to.include({ semrushReconciliationJobId: SITE_ID });
        expect(createAsyncJob.firstCall.args[0].metadata).to.include({
          orgId: ORGANIZATION_ID,
          brandId: BRAND_UUID,
          mode: 'plan-only',
          workspaceId: SITE_ID,
          jobType: 'serenity-alias-reconciliation-plan',
          promisePair: 'SEMRUSH',
        });
        expect(sendMessage.firstCall.args).to.deep.equal([
          'market-queue', { jobId: SITE_ID, type: 'serenity-alias-reconciliation-plan' },
        ]);
        sinon.assert.callOrder(updateBrandStub, createAsyncJob, sendMessage);
        sinon.assert.notCalled(createTransport);
      });
    });

    it('surfaces semrushRejectedAliases on the response when Semrush refuses some aliases', async () => {
      const updated = {
        id: BRAND_UUID,
        name: 'Updated Brand',
        semrushSubWorkspaceId: 'ws-9',
        brandAliases: [{ name: 'bogus', regions: [] }],
      };
      const rejected = [{
        projectId: 'p-us', market: 'us', domain: 'brand.com', aliases: ['bogus'],
      }];
      const controller = await buildUpdateController({
        updateBrand: sinon.stub().resolves(updated),
        syncBrandAliasesAcrossMarkets: sinon.stub().resolves({ rejected }),
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandAliases: [{ name: 'bogus', regions: [] }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.semrushRejectedAliases).to.deep.equal(rejected);
    });

    it('does NOT re-sync when the edit touches no URL field', async () => {
      const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9' });
      const syncStub = sinon.stub().resolves({});
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub(),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { description: 'just a description change' },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(syncStub).to.not.have.been.called;
    });

    it('strips pendingSemrushProvisioning from a PATCH when the brand is NOT pending (no runtime injection)', async () => {
      // SITES-49448: the field is retired and never accepted from a client, so a
      // stash an attacker tried to inject is stripped regardless of brand status.
      const updateBrandStub = sinon.stub()
        .resolves({ id: BRAND_UUID, semrushSubWorkspaceId: null });
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: sinon.stub().resolves({}),
        createSerenityTransport: sinon.stub(),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          description: 'legit edit',
          // An attacker-supplied stash that activation would otherwise trust.
          pendingSemrushProvisioning: {
            primaryUrl: 'https://evil.example',
            markets: [{ market: 'us', languageCode: 'en' }],
          },
        },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(updateBrandStub).to.have.been.calledOnce;
      const { updates } = updateBrandStub.firstCall.args[0];
      expect(updates).to.not.have.property('pendingSemrushProvisioning');
    });

    it('strips pendingSemrushProvisioning on a PATCH even when the brand IS pending (SITES-49448: field retired)', async () => {
      // The draft Markets-tab edit flow that mutated the stash is gone (elmo) and
      // the blob is being retired, so a client-supplied value is stripped for a
      // pending brand too — no PATCH can (re)populate the column on any brand.
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake(() => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({ data: { status: 'pending' }, error: null }),
      }));
      const updateBrandStub = sinon.stub()
        .resolves({ id: BRAND_UUID, semrushSubWorkspaceId: null });
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: sinon.stub().resolves({}),
        createSerenityTransport: sinon.stub(),
      });

      const stash = {
        primaryUrl: 'https://acme.com',
        markets: [{ market: 'us', languageCode: 'en', modelIds: ['chatgpt'] }],
      };
      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { pendingSemrushProvisioning: stash },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(updateBrandStub).to.have.been.calledOnce;
      const { updates } = updateBrandStub.firstCall.args[0];
      expect(updates).to.not.have.property('pendingSemrushProvisioning');
    });

    it('strips pendingSemrushProvisioning when a PATCH would flip a pending brand to active', async () => {
      // Going active is the serenity activate endpoint's job, not PATCH's: a
      // PATCH that sets status:'active' must not also carry a staging stash.
      // Serenity is off here: for a serenity brand the PATCH is refused with 409.
      mockDataAccess.services.postgrestClient.from = sandbox.stub().callsFake(() => ({
        select: sandbox.stub().returnsThis(),
        eq: sandbox.stub().returnsThis(),
        maybeSingle: sandbox.stub().resolves({ data: { status: 'pending' }, error: null }),
      }));
      const updateBrandStub = sinon.stub()
        .resolves({ id: BRAND_UUID, semrushSubWorkspaceId: null });
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: sinon.stub().resolves({}),
        createSerenityTransport: sinon.stub(),
        isSerenityActiveForBrand: sinon.stub().resolves(false),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          status: 'active',
          pendingSemrushProvisioning: {
            primaryUrl: 'https://acme.com',
            markets: [{ market: 'us', languageCode: 'en' }],
          },
        },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      const { updates } = updateBrandStub.firstCall.args[0];
      expect(updates).to.not.have.property('pendingSemrushProvisioning');
    });

    it('does NOT re-sync a flat-mode brand (no sub-workspace) even when URLs change', async () => {
      const updateBrandStub = sinon.stub().resolves({
        id: BRAND_UUID,
        semrushSubWorkspaceId: null,
        urls: [],
        socialAccounts: [],
        earnedContent: [],
      });
      const syncStub = sinon.stub().resolves({});
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub(),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(syncStub).to.not.have.been.called;
    });

    it('LLMO-6545: soft-fails (200 + semrushSyncPending) when the brand-URL re-sync fails', async () => {
      // DB row is already committed when the sync throws; returning a 5xx would
      // mislead the customer into thinking their edit failed. Accept the drift and
      // let ops recover via --reconcile migration (Phase 3).
      const updated = {
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', urls: [], socialAccounts: [], earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const err = new Error('upstream boom');
      err.status = 502;
      const syncStub = sinon.stub().rejects(err);
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(await response.json()).to.include({ semrushSyncPending: true });
      expect(syncStub).to.have.been.calledOnce;
    });

    it('never forwards a non-IMS bearer upstream, and soft-fails the re-sync rather than reporting 401 for a committed edit', async () => {
      const updateBrandStub = sinon.stub().resolves({
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', urls: [], socialAccounts: [], earnedContent: [],
      });
      const syncStub = sinon.stub().resolves({});
      const createTransportStub = sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) });
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: createTransportStub,
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer s2s-tok' } },
        attributes: { authInfo: { getType: () => 'jwt', profile: { email: 'svc@test.com' } } },
      });

      // Security invariant: a non-IMS bearer is never built into a transport nor
      // forwarded to Semrush — token resolution refuses it before either happens.
      expect(createTransportStub).to.not.have.been.called;
      expect(syncStub).to.not.have.been.called;
      // The brand row was committed before the re-sync block, so the refusal is a
      // re-sync failure like any other: report the persisted edit, flag the drift.
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(response.status).to.equal(200);
      expect(await response.json()).to.include({ semrushSyncPending: true });
      // 401 is the permanent class — it needs a human, not a retry.
      expect(loggerStub.warn).to.have.been.calledWithMatch(
        'serenity: brand-edit Semrush re-sync failed after row commit',
        sinon.match({ status: 401, permanent: true }),
      );
    });

    it('LLMO-6545: soft-fails and does not leak the internal gateway URL on a SerenityTransportError re-sync failure', async () => {
      // Soft-fail means the sync error is swallowed before createErrorResponse,
      // so the internal gateway URL never reaches the client via body or headers.
      const updated = {
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', urls: [], socialAccounts: [], earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const leakUrl = 'https://gw.internal/enterprise/workspaces/ws-9/projects/proj-abc/aio';
      const syncStub = sinon.stub().rejects(
        new SerenityTransportError(502, `Semrush POST ${leakUrl} failed: 502`, {}),
      );
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.include({ semrushSyncPending: true });
      expect(JSON.stringify(body)).to.not.contain('gw.internal');
      expect(response.headers.get('x-error') || '').to.not.contain('gw.internal');
    });

    // createErrorResponse lines 196-197: a SerenityTransportError whose status IS
    // 401/403 is passed through as that status with the 'Upstream authorization
    // failed' message (the true side of the status ternary and the false side of
    // the message ternary; the 502 sides are covered by the redaction test above).
    it('LLMO-6545: soft-fails (200 + semrushSyncPending) even on a 401 SerenityTransportError re-sync failure', async () => {
      // DB row is committed; even a Semrush auth failure should not surface as 4xx
      // to the customer whose edit succeeded. Soft-fail and log for ops investigation.
      // The internal gateway URL must not leak in the 200 response either.
      const updated = {
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', urls: [], socialAccounts: [], earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const leakUrl = 'https://gw.internal/enterprise/workspaces/ws-9/projects/proj-abc/aio';
      const syncStub = sinon.stub().rejects(
        new SerenityTransportError(401, `Semrush POST ${leakUrl} failed: 401`, {}),
      );
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.include({ semrushSyncPending: true });
      expect(JSON.stringify(body)).to.not.contain('gw.internal');
      expect(response.headers.get('x-error') || '').to.not.contain('gw.internal');
    });

    // LLMO-6386 + LLMO-6545: ProjectEngineApiError on re-sync is soft-failed (DB committed).
    // The raw "Project Engine ..." message and secret body must never reach the client in the 200;
    // ok({ ...updated }) contains only the brand row, not the error internals.
    it('LLMO-6545: soft-fails and does not leak ProjectEngineApiError internals on brand-edit re-sync', async () => {
      const updated = {
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', urls: [], socialAccounts: [], earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const syncStub = sinon.stub().rejects(
        new ProjectEngineApiError(502, 'POST', { secret: 'leak' }),
      );
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.include({ semrushSyncPending: true });
      expect(JSON.stringify(body)).to.not.match(/leak/);
      expect(JSON.stringify(body)).to.not.match(/Project Engine/);
    });

    // LLMO-6545: a status-undefined ProjectEngineApiError (missing IMS token) carrying a 401 cause
    // is also soft-failed — DB already committed, so auth failures in the sync path don't block
    // the customer. The auth issue is logged (status field in the log includes syncError?.status
    // which is undefined here) and ops can investigate via Splunk.
    it('LLMO-6545: soft-fails a status-undefined ProjectEngineApiError with 401 cause on brand-edit re-sync', async () => {
      const updated = {
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', urls: [], socialAccounts: [], earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const authCause = new SerenityTransportError(401, 'Missing IMS bearer token');
      const syncStub = sinon.stub().rejects(
        new ProjectEngineApiError(undefined, 'POST', null, { cause: authCause }),
      );
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(await response.json()).to.include({ semrushSyncPending: true });
    });

    it('re-syncs CI competitors (with removed domains) when competitors change on a sub-workspace brand', async () => {
      const updated = {
        id: BRAND_UUID,
        name: 'Updated Brand',
        semrushSubWorkspaceId: 'ws-9',
        competitors: [{
          name: 'Rival',
          url: 'https://rival.com',
          aliases: ['Canonical Rival'],
          regions: ['us'],
        }],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const ciSyncStub = sinon.stub().resolves({ markets: 1, changed: 1 });
      const transport = { name: 't', listProjects: sinon.stub().resolves({ items: [] }) };
      const createTransportStub = sinon.stub().returns(transport);
      // Old list had an extra competitor that is now gone → it must be reported removed.
      const getBrandCompetitorsStub = sinon.stub().resolves([
        { url: 'https://rival.com', regions: ['us'] },
        { url: 'https://gone.com', regions: ['us'] },
      ]);
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        createSerenityTransport: createTransportStub,
        syncCompetitorBenchmarksAcrossMarkets: ciSyncStub,
        getBrandCompetitors: getBrandCompetitorsStub,
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { competitors: [{ name: 'Rival', url: 'https://rival.com', regions: ['us'] }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      // old competitors read BEFORE the update to compute removals.
      expect(getBrandCompetitorsStub).to.have.been.calledOnceWith(BRAND_UUID);
      expect(getBrandCompetitorsStub).to.have.been.calledBefore(updateBrandStub);
      // sync gets the NEW competitor list, the removed competitor, and the workspace.
      // rival.com is NOT reported removed: the stored entry carried no name, so it
      // keys on its domain, but its site is still tracked — that is a rename.
      expect(ciSyncStub).to.have.been.calledOnceWith(
        transport,
        updated.competitors,
        [{ name: 'gone.com', key: 'gone.com', domain: 'gone.com' }],
        'ws-9',
      );
      const body = await response.json();
      expect(body.competitors).to.deep.equal([{
        name: 'Rival',
        url: 'https://rival.com',
        aliases: ['Canonical Rival'],
        regions: ['us'],
      }]);
    });

    it('passes alias-only competitor edits and stored provenance to benchmark sync', async () => {
      const old = [{
        name: 'Rival',
        url: 'https://rival.com',
        regions: ['US'],
        aliases: ['Old'],
        source: 'ai_generated',
        status: 'active',
      }];
      const competitors = [{ ...old[0], aliases: ['New'] }];
      const updated = {
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', competitors,
      };
      const updateBrand = sinon.stub().resolves(updated);
      const sync = sinon.stub().resolves({ rejected: [] });
      const transport = { listProjects: sinon.stub().resolves({ items: [] }) };
      const controller = await buildUpdateController({
        updateBrand,
        getBrandCompetitors: sinon.stub().resolves(old),
        createSerenityTransport: sinon.stub().returns(transport),
        syncCompetitorBenchmarksAcrossMarkets: sync,
        resolveSemrushImsToken: sinon.stub().resolves('ims-test'),
      });
      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { competitors },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: '******' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(200);
      expect(updateBrand.firstCall.args[0].updates.competitors).to.deep.equal(competitors);
      expect(sync.firstCall.args[1]).to.deep.equal(competitors);
      expect(sync.firstCall.args[2]).to.deep.equal([]);
      expect(sync.firstCall.args[5].previousCompetitors).to.deep.equal(old);
      expect((await response.json()).competitors).to.deep.equal(competitors);
    });

    describe('brand-edit fan-out scope in a shared workspace (LLMO-9107 U10)', () => {
      const ownProjects = [{ id: 'p-own', domain: 'acme.com' }];
      const rival = { name: 'Rival', url: 'https://rival.com' };
      // Loaded once; each case swaps the fakes the forwarders delegate to.
      const fakes = {};
      const forward = (name) => (...args) => fakes[name](...args);
      let FanOutController;

      before(async () => {
        ({ default: FanOutController } = await esmock('../../src/controllers/brands.js', {
          '../../src/support/brands-storage.js': {
            updateBrand: forward('updateBrand'),
            getBrandById: forward('getBrandById'),
            getBrandCompetitors: sinon.stub().resolves([]),
            getIgnoredBrandCompetitors: sinon.stub().resolves([]),
          },
          '../../src/support/data-access.js': {
            createWriterPostgrestClient: (ctx) => ctx.dataAccess.services.postgrestClient,
          },
          '../../src/support/prompts-storage.js': { resolveBrandUuid: sinon.stub().resolves(BRAND_UUID) },
          '../../src/support/serenity/rest-transport.js': { createSerenityTransport: forward('createSerenityTransport') },
          '../../src/support/serenity/brand-urls.js': { syncBrandUrlsAcrossMarkets: forward('syncBrandUrlsAcrossMarkets') },
          '../../src/support/serenity/competitor-benchmarks.js': {
            syncCompetitorBenchmarksAcrossMarkets: forward('syncCompetitorBenchmarksAcrossMarkets'),
          },
          '../../src/support/serenity/brand-aliases.js': {
            syncBrandAliasesAcrossMarkets: sinon.stub().resolves({ rejected: [] }),
          },
          '../../src/support/serenity/serenity-active.js': {
            isSerenityActiveForBrand: sinon.stub().resolves(true),
            isSerenityUiActiveForOrg: sinon.stub().resolves(false),
            isSerenityV2ActiveForOrg: forward('isSerenityV2ActiveForOrg'),
          },
          '../../src/support/serenity/project-workspace.js': {
            scopeBrandProjectTransport: forward('scopeBrandProjectTransport'),
          },
          '../../src/support/utils.js': { resolveSemrushImsToken: sinon.stub().resolves('ims-test') },
        }));
      });

      async function patchCompetitors({ v2, scope, guardBrand }) {
        const updated = {
          id: BRAND_UUID, name: 'Acme', semrushSubWorkspaceId: 'ws-shared', competitors: [rival], urls: [],
        };
        const raw = {
          name: 'raw',
          listProjects: sinon.stub().resolves({
            items: [...ownProjects, { id: 'p-other-brand', domain: 'other.com' }],
          }),
        };
        const scoped = { name: 'scoped', listProjects: sinon.stub().resolves({ items: ownProjects }) };
        const scopeStub = scope ?? sinon.stub().resolves(scoped);
        const sync = sinon.stub().resolves({ rejected: [] });
        const syncUrls = sinon.stub().resolves({});
        Object.assign(fakes, {
          updateBrand: sinon.stub().resolves(updated),
          getBrandById: sinon.stub().resolves(guardBrand ?? { id: BRAND_UUID, urls: [] }),
          createSerenityTransport: sinon.stub().returns(raw),
          syncCompetitorBenchmarksAcrossMarkets: sync,
          syncBrandUrlsAcrossMarkets: syncUrls,
          isSerenityV2ActiveForOrg: v2,
          scopeBrandProjectTransport: scopeStub,
        });
        const controller = FanOutController(context, loggerStub, mockEnv);
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { competitors: [rival], urls: [{ value: 'https://acme.com' }] },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });
        return {
          response, raw, scoped, scopeStub, sync, syncUrls,
        };
      }

      it('re-syncs only the brand\'s own projects on serenity_v2', async () => {
        const v2 = sinon.stub().resolves(true);
        const {
          response, raw, scoped, scopeStub, sync, syncUrls,
        } = await patchCompetitors({ v2 });
        expect(response.status).to.equal(200);
        expect(v2).to.have.been.calledWith(sinon.match.any, ORGANIZATION_ID);
        expect(scopeStub).to.have.been.calledWith(sinon.match.any, BRAND_UUID, 'ws-shared', raw);
        expect(raw.listProjects).to.not.have.been.called;
        expect(sync.firstCall.args[0]).to.equal(scoped);
        expect(sync.firstCall.args[5].prefetchedProjects).to.deep.equal(ownProjects);
        expect(sync.firstCall.args[5].editDelta).to.equal(true);
        expect(syncUrls.firstCall.args[0]).to.equal(scoped);
        expect(syncUrls.firstCall.args[4].prefetchedProjects).to.deep.equal(ownProjects);
      });

      it('scopes the pre-write competitor-guard listing too', async () => {
        const { scopeStub, sync, raw } = await patchCompetitors({
          v2: sinon.stub().resolves(true),
          guardBrand: {
            id: BRAND_UUID, baseUrl: 'https://acme.com', urls: [], semrushSubWorkspaceId: 'ws-shared',
          },
        });
        expect(scopeStub).to.have.been.calledTwice;
        expect(raw.listProjects).to.not.have.been.called;
        expect(sync.firstCall.args[5].prefetchedProjects).to.deep.equal(ownProjects);
      });

      it('keeps the unscoped sub-workspace listing for an org without serenity_v2', async () => {
        const {
          response, raw, scopeStub, sync,
        } = await patchCompetitors({ v2: sinon.stub().resolves(false) });
        expect(response.status).to.equal(200);
        expect(scopeStub).to.not.have.been.called;
        expect(sync.firstCall.args[0]).to.equal(raw);
        expect(sync.firstCall.args[5].editDelta).to.equal(false);
        expect(raw.listProjects).to.have.been.calledOnce;
      });

      it('fans out to no project when the brand\'s projects cannot be scoped', async () => {
        const {
          response, raw, sync, syncUrls,
        } = await patchCompetitors({
          v2: sinon.stub().resolves(true),
          scope: sinon.stub().rejects(Object.assign(new Error('Brand project identity is unavailable'), { status: 409 })),
        });
        expect(response.status).to.equal(200);
        expect(await response.json()).to.include({ semrushSyncPending: true });
        expect(raw.listProjects).to.not.have.been.called;
        expect(sync).to.not.have.been.called;
        expect(syncUrls).to.not.have.been.called;
      });
    });

    describe('ignored competitor removals (LLMO-8842)', () => {
      const ignoredRow = (name, url) => ({
        name, url, aliases: [], regions: [],
      });
      const rival = { name: 'Rival', url: 'https://rival.com', regions: ['us'] };

      async function patchCompetitors({
        active = [], ignored = [], brandName = 'Updated Brand', competitors = [rival],
      }) {
        const updated = {
          id: BRAND_UUID, name: brandName, semrushSubWorkspaceId: 'ws-9', competitors,
        };
        const sync = sinon.stub().resolves({ rejected: [] });
        const getIgnored = sinon.stub().resolves(ignored);
        const updateBrand = sinon.stub().resolves(updated);
        const controller = await buildUpdateController({
          updateBrand,
          getBrandCompetitors: sinon.stub().resolves(active),
          getIgnoredBrandCompetitors: getIgnored,
          createSerenityTransport: sinon.stub().returns({
            listProjects: sinon.stub().resolves({ items: [] }),
          }),
          syncCompetitorBenchmarksAcrossMarkets: sync,
          resolveSemrushImsToken: sinon.stub().resolves('ims-test'),
        });
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { competitors },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: '******' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });
        expect(response.status).to.equal(200);
        return { sync, getIgnored, updateBrand };
      }

      it('removes an already-ignored competitor by exact name only', async () => {
        const { sync, getIgnored, updateBrand } = await patchCompetitors({
          ignored: [ignoredRow('Gone Inc', 'https://gone.com')],
        });
        expect(getIgnored).to.have.been.calledOnceWith(BRAND_UUID);
        expect(getIgnored).to.have.been.calledBefore(updateBrand);
        expect(sync.firstCall.args[2]).to.deep.equal([
          {
            name: 'Gone Inc', key: 'gone inc', domain: null, ignored: true,
          },
        ]);
      });

      it('does not remove an ignored entry that is the brand itself', async () => {
        const { sync } = await patchCompetitors({
          ignored: [ignoredRow('UPDATED brand', 'https://own.com')],
        });
        expect(sync.firstCall.args[2]).to.deep.equal([]);
      });

      it('treats an ignored rename on the same site as in-place, not a removal', async () => {
        const { sync } = await patchCompetitors({
          ignored: [ignoredRow('Acme', 'https://acme.com')],
          competitors: [{ name: 'Acme Co', url: 'https://acme.com', regions: ['us'] }],
        });
        expect(sync.firstCall.args[2]).to.deep.equal([]);
      });

      it('does not duplicate a removal already derived from the active baseline', async () => {
        const { sync } = await patchCompetitors({
          active: [ignoredRow('Gone', 'https://gone.com')],
          ignored: [ignoredRow('gone', 'https://other.com')],
        });
        expect(sync.firstCall.args[2]).to.deep.equal([
          { name: 'Gone', key: 'gone', domain: 'gone.com' },
        ]);
      });
    });

    it('preserves the original benchmark removal baseline after a committed deletion conflicts', async () => {
      const original = [{
        id: 'owned-rival',
        name: 'Rival',
        url: 'https://rival.example',
        aliases: ['Stored Alias'],
        regions: [],
        source: 'customer',
        status: 'active',
      }];
      const row = {
        id: BRAND_UUID,
        name: 'Owned Brand',
        status: 'active',
        origin: 'human',
        updated_at: '2026-01-02T00:00:00Z',
        semrush_sub_workspace_id: 'owned-workspace',
        competitors: original,
        brand_aliases: [],
        brand_sites: [],
        brand_urls: [],
        brand_social_accounts: [],
        brand_earned_sources: [],
        brand_associated_brands: [],
      };
      row.recoveryOrganization = {
        feature_flags: [{ brand_id: null, flag_value: true, updated_at: '2026-01-01T00:00:00Z' }],
      };
      const latest = { ...row, competitors: [], updated_at: '2026-01-03T00:00:00Z' };
      // One extra latest: the failed save's section-edit stamp reads the brand again.
      const snapshots = [row, row, row, null, ...Array(7).fill(latest)];
      let deletionCommitted = false;
      const originalFrom = mockDataAccess.services.postgrestClient.from;
      const client = {
        from: (table) => {
          const query = originalFrom(table);
          if (table !== 'brands' && table !== 'competitors') {
            return query;
          }
          if (table === 'competitors') {
            query.select = sinon.stub().callsFake(async () => {
              deletionCommitted = true;
              return { data: [{ id: 'owned-rival' }], error: null };
            });
            return query;
          }
          query.maybeSingle = sinon.stub().callsFake(async () => ({
            data: snapshots.shift(), error: null,
          }));
          return query;
        },
      };
      const sync = sinon.stub().resolves({ rejected: [] });
      const controller = await buildUpdateController({
        updateBrand: persistBrand,
        getBrandById: sinon.stub().resolves({
          id: BRAND_UUID,
          name: 'Owned Brand',
          status: 'active',
          semrushSubWorkspaceId: 'owned-workspace',
          competitors: original,
        }),
        getBrandCompetitors: sinon.stub().callsFake(async () => (
          deletionCommitted ? [] : original
        )),
        createSerenityTransport: sinon.stub().returns({
          listProjects: sinon.stub().resolves({ items: [] }),
        }),
        syncCompetitorBenchmarksAcrossMarkets: sync,
        resolveSemrushImsToken: sinon.stub().resolves('ims-test'),
        readSerenityFlagScopes: sinon.stub().resolves({
          orgRow: { flag_value: true, updated_at: '2026-01-01T00:00:00Z' },
          brandRows: new Map(),
        }),
      });
      const request = {
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { competitors: [] },
        dataAccess: {
          ...mockDataAccess,
          services: { ...mockDataAccess.services, postgrestClient: client },
        },
        attributes: { authInfo: imsPersonAuthInfo() },
      };
      const conflicted = await controller.updateBrandForOrg(request);
      expect(conflicted.status).to.equal(409);
      expect(deletionCommitted).to.equal(true);
      expect(sync).to.have.been.calledOnce;
      expect(await conflicted.json()).to.include({
        code: 'brand_stale_write', partialSave: true, semrushSyncPending: false,
      });
      expect(sync.firstCall.args[1]).to.deep.equal([]);
      expect(sync.firstCall.args[2]).to.deep.equal([{
        name: 'Rival', key: 'rival', domain: 'rival.example',
      }]);
      expect(sync.firstCall.args[5].previousCompetitors)
        .to.deep.equal(original.map(({ id: _, ...entry }) => entry));
      const retried = await controller.updateBrandForOrg({ ...request, data: { competitors: [] } });
      expect(retried.status).to.equal(200);
      expect(sync).to.have.been.calledTwice;
      expect(sync.secondCall.args[5].previousCompetitors).to.deep.equal([]);
    });

    describe('bounded committed competitor conflict synchronization', () => {
      const previousCompetitors = [{
        name: 'Removed',
        url: 'https://removed.example',
        aliases: ['Old'],
        regions: [],
        source: 'customer',
        status: 'active',
      }];
      const current = {
        id: BRAND_UUID,
        status: 'active',
        updatedAt: 'current-token',
        serenityActive: true,
        semrushSubWorkspaceId: 'owned-workspace',
        urls: [{ url: 'https://later-own.example', type: 'website', regions: [] }],
        competitors: [{
          name: 'Later',
          url: 'https://later.example',
          aliases: ['Later Alias'],
          regions: [],
          source: 'discovered',
          status: 'active',
        }],
      };
      const activeScopes = {
        orgRow: { flag_value: true, updated_at: '2026-01-01T00:00:00Z' },
        brandRows: new Map(),
      };

      async function invoke({
        state, scopes, sync, conflict = true, workspace = 'owned-workspace',
        createWriterPostgrestClient, getIgnoredBrandCompetitors, expectedStatus = 409,
        v2 = false, projectTransport, createWriterDataAccess,
        mode = sinon.stub().resolves(v2),
      }) {
        const error = Object.assign(new Error('Competitor configuration changed; retry'), {
          code: 'brand_stale_write',
          status: 409,
          ...(conflict ? {
            competitorRecovery: {
              brandId: BRAND_UUID,
              semrushSubWorkspaceId: workspace,
              previousCompetitors,
            },
          } : {}),
        });
        const projects = [{ id: 'fresh-project', country: 'us' }];
        const transport = projectTransport
          ?? { listProjects: sinon.stub().resolves({ items: projects }) };
        const update = sinon.stub().rejects(error);
        const controller = await buildUpdateController({
          updateBrand: update,
          getBrandById: sinon.stub().resolves(current),
          getBrandCompetitorRecoveryState: state,
          readSerenityFlagScopes: scopes,
          createSerenityTransport: sinon.stub().returns(transport),
          resolveSemrushImsToken: sinon.stub().resolves('ims-test'),
          syncCompetitorBenchmarksAcrossMarkets: sync,
          isSerenityV2ActiveForOrg: mode,
          ...(createWriterPostgrestClient ? { createWriterPostgrestClient } : {}),
          ...(createWriterDataAccess ? { createWriterDataAccess } : {}),
          ...(getIgnoredBrandCompetitors ? { getIgnoredBrandCompetitors } : {}),
        });
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { competitors: [] },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });
        expect(response.status).to.equal(expectedStatus);
        return {
          body: await response.json(), transport, projects, update,
        };
      }

      it('uses current active competitors and own URLs, fresh projects and the original baseline', async () => {
        const state = sinon.stub().resolves(current);
        const scopes = sinon.stub().resolves(activeScopes);
        const sync = sinon.stub().resolves({ rejected: [] });
        const { body, projects, transport } = await invoke({ state, scopes, sync });
        expect(body).to.include({ partialSave: true, semrushSyncPending: false });
        expect(state).to.have.been.calledTwice;
        expect(state.secondCall.args[0]).to.include({
          semrushSubWorkspaceId: 'owned-workspace', expectedUpdatedAt: 'current-token',
        });
        expect(scopes).to.have.been.calledOnce;
        expect(transport.listProjects).to.have.been.calledOnceWith('owned-workspace');
        expect(sync.firstCall.args[1]).to.deep.equal(current.competitors);
        expect(sync.firstCall.args[5]).to.include({
          previousCompetitors, brandOwnUrls: current.urls,
        });
        expect(sync.firstCall.args[5].prefetchedProjects).to.deep.equal(projects);
        expect(body).not.to.have.property('competitorRecovery');
        expect(body).not.to.have.property('competitors');
      });

      describe('v2 multi-workspace recovery', () => {
        const root = '11111111-1111-4111-8111-111111111111';
        const firstWorkspace = '22222222-2222-4222-8222-222222222222';
        const secondWorkspace = '33333333-3333-4333-8333-333333333333';
        const firstProject = '44444444-4444-4444-8444-444444444444';
        const secondProject = '55555555-5555-4555-8555-555555555555';
        let snapshot;
        let projectTransport;

        beforeEach(() => {
          snapshot = {
            ...current,
            semrushSubWorkspaceId: null,
            projectGroups: new Map([
              [firstWorkspace, [{ semrush_project_id: firstProject }]],
              [secondWorkspace, [{ semrush_project_id: secondProject }]],
            ]),
          };
          const organization = organizations[0];
          mockDataAccess.Organization.findById.resolves(new Proxy(organization, {
            get: (target, key) => (key === 'getSemrushWorkspaceId' ? () => root : target[key]),
          }));
          projectTransport = {
            listWorkspaceFamily: sinon.stub().resolves([
              { id: root, parent_id: null },
              { id: firstWorkspace, parent_id: root, title: 'First' },
              { id: secondWorkspace, parent_id: root, title: 'Second' },
            ]),
            getWorkspaceRole: sinon.stub().resolves({ role: 'editor' }),
            listProjects: sinon.stub().callsFake(async (workspaceId) => ({
              items: [
                { id: workspaceId === firstWorkspace ? firstProject : secondProject },
                { id: 'sibling-project' },
              ],
              total: 2,
            })),
          };
        });

        ['empty inventory', 'pending', 'ignored', 'deleted'].forEach((scenario) => {
          it(`reports no pending v2 synchronization for ${scenario}`, async () => {
            const state = sinon.stub().resolves({
              ...snapshot,
              ...(scenario === 'empty inventory'
                ? { projectGroups: new Map() } : { status: scenario, serenityActive: false }),
            });
            const sync = sinon.stub();
            const { body } = await invoke({
              state,
              sync,
              v2: true,
              workspace: null,
              projectTransport,
              scopes: sinon.stub().resolves(activeScopes),
            });
            expect(body).to.include({ partialSave: true, semrushSyncPending: false });
            expect(state).to.have.been.calledOnce;
            expect(projectTransport.listWorkspaceFamily).not.to.have.been.called;
            expect(projectTransport.listProjects).not.to.have.been.called;
            expect(sync).not.to.have.been.called;
            expect(loggerStub.error).not.to.have.been.called;
          });
        });

        ['missing', 'unreadable', 'missing token'].forEach((scenario) => {
          it(`keeps v2 recovery pending for a ${scenario} first snapshot`, async () => {
            const state = sinon.stub().resolves({
              ...snapshot, updatedAt: undefined, projectGroups: new Map(),
            });
            if (scenario === 'missing') {
              state.resolves(null);
            }
            if (scenario === 'unreadable') {
              state.rejects(new Error('writer unavailable'));
            }
            const sync = sinon.stub();
            const { body } = await invoke({
              state,
              sync,
              v2: true,
              workspace: null,
              projectTransport,
              scopes: sinon.stub().resolves(activeScopes),
            });
            expect(body).to.include({ partialSave: true, semrushSyncPending: true });
            expect(projectTransport.listWorkspaceFamily).not.to.have.been.called;
            expect(projectTransport.listProjects).not.to.have.been.called;
            expect(sync).not.to.have.been.called;
          });
        });

        it('defers v2 recovery with live projects when the release is disabled', async () => {
          const sync = sinon.stub();
          const { body } = await invoke({
            state: sinon.stub().resolves({ ...snapshot, serenityActive: false }),
            sync,
            v2: true,
            workspace: null,
            projectTransport,
            scopes: sinon.stub().resolves(activeScopes),
          });
          expect(body).to.include({ partialSave: true, semrushSyncPending: true });
          expect(projectTransport.listWorkspaceFamily).not.to.have.been.called;
          expect(projectTransport.listProjects).not.to.have.been.called;
          expect(sync).not.to.have.been.called;
        });

        it('reads recovery workspace ancestry through the writer-bound accessor', async () => {
          const writerFind = sinon.stub().resolves({
            getSemrushWorkspaceId: () => root,
          });
          const createWriterDataAccess = sinon.stub().returns({
            Organization: { findById: writerFind },
          });
          const sync = sinon.stub().resolves({ rejected: [] });
          const { body } = await invoke({
            state: sinon.stub().resolves(snapshot),
            scopes: sinon.stub().resolves(activeScopes),
            sync,
            v2: true,
            workspace: null,
            projectTransport,
            createWriterDataAccess,
          });
          expect(body.semrushSyncPending).to.equal(false);
          expect(createWriterDataAccess).to.have.been.calledOnce;
          expect(writerFind).to.have.been.calledThrice;
          expect(writerFind.alwaysCalledWithExactly(ORGANIZATION_ID)).to.equal(true);
        });

        it('synchronizes only the brand\'s own projects on serenity_v2 (LLMO-9107 U10)', async () => {
          snapshot.semrushSubWorkspaceId = firstWorkspace;
          snapshot.projectGroups = new Map([
            [firstWorkspace, [{ semrush_project_id: firstProject }]],
          ]);
          const ownProjects = [{ id: firstProject, country: 'us' }];
          projectTransport.listProjects.resolves({
            items: [...ownProjects, { id: 'sibling-project' }], total: 2,
          });
          const sync = sinon.stub().resolves({ rejected: [] });
          const { body } = await invoke({
            state: sinon.stub().resolves(snapshot),
            scopes: sinon.stub().resolves(activeScopes),
            sync,
            v2: true,
            workspace: firstWorkspace,
            projectTransport,
          });
          expect(body).to.include({ partialSave: true, semrushSyncPending: false });
          expect(projectTransport.listProjects).to.have.been.calledOnceWith(firstWorkspace);
          expect(sync).to.have.been.calledOnce;
          expect(sync.firstCall.args[0]).to.equal(projectTransport);
          expect(sync.firstCall.args[5].prefetchedProjects).to.deep.equal(ownProjects);
          expect(sync.firstCall.args[5].editDelta).to.equal(true);
        });

        it('repairs both pointerless workspaces using only owned prefetched project IDs', async () => {
          const state = sinon.stub().resolves(snapshot);
          const sync = sinon.stub().resolves({ rejected: [] });
          const { body } = await invoke({
            state,
            sync,
            v2: true,
            workspace: null,
            projectTransport,
            scopes: sinon.stub().resolves(activeScopes),
          });
          expect(body).to.include({ partialSave: true, semrushSyncPending: false });
          expect(sync.getCalls().map((call) => [
            call.args[3], call.args[5].prefetchedProjects.map((project) => project.id),
          ])).to.deep.equal([
            [firstWorkspace, [firstProject]], [secondWorkspace, [secondProject]],
          ]);
          expect(state).to.have.callCount(4);
          expect(state.lastCall.args[0]).to.include({
            serenityV2: true, expectedUpdatedAt: current.updatedAt,
          });
          expect(sync.getCalls().every((call) => call.args[5].editDelta === true)).to.equal(true);
        });

        it('reserves project domains across workspaces without expanding synchronization targets', async () => {
          snapshot.competitors = [{
            ...current.competitors[0], url: 'https://second-owned.example',
          }];
          projectTransport.listProjects.callsFake(async (workspaceId) => ({
            items: [
              workspaceId === firstWorkspace
                ? { id: firstProject, domain: 'first-owned.example' }
                : { id: secondProject, domain: 'second-owned.example' },
              { id: 'sibling-project', domain: 'sibling.example' },
            ],
            total: 2,
          }));
          projectTransport.listBenchmarks = sinon.stub().resolves({ aio_benchmarks: [] });
          projectTransport.createBenchmarks = sinon.stub().resolves({});
          const sync = sinon.spy(realSyncCompetitorBenchmarksAcrossMarkets);
          const { body } = await invoke({
            state: sinon.stub().resolves(snapshot),
            sync,
            v2: true,
            workspace: null,
            projectTransport,
            scopes: sinon.stub().resolves(activeScopes),
          });
          expect(projectTransport.createBenchmarks).not.to.have.been.called;
          expect(body).to.include({ partialSave: true, semrushSyncPending: false });
          expect(projectTransport.listBenchmarks.getCalls().map((call) => call.args.slice(0, 2)))
            .to.deep.equal([[firstWorkspace, firstProject], [secondWorkspace, secondProject]]);
          for (const call of sync.getCalls()) {
            expect(call.args[5].brandOwnUrls).to.include.members([
              'first-owned.example',
              'second-owned.example',
            ]);
            expect(call.args[5].brandOwnUrls).not.to.include('sibling.example');
          }
        });

        it('does not publish when bindings change during preparation or immediately before writes', async () => {
          for (const changedRead of [1, 2]) {
            const state = sinon.stub().resolves(snapshot);
            state.onCall(changedRead).resolves({
              ...snapshot,
              projectGroups: new Map([
                [secondWorkspace, [{ semrush_project_id: secondProject }]],
              ]),
            });
            const sync = sinon.stub().resolves({ rejected: [] });
            // eslint-disable-next-line no-await-in-loop
            const { body } = await invoke({
              state,
              sync,
              v2: true,
              workspace: null,
              projectTransport,
              scopes: sinon.stub().resolves(activeScopes),
            });
            expect(body).to.include({ partialSave: true, semrushSyncPending: true });
            expect(sync).not.to.have.been.called;
          }
        });

        it('stops later workspace writes when their current binding becomes ineligible', async () => {
          const state = sinon.stub().resolves(snapshot);
          state.onCall(3).resolves(null);
          const sync = sinon.stub().resolves({ rejected: [] });
          const { body } = await invoke({
            state,
            sync,
            v2: true,
            workspace: null,
            projectTransport,
            scopes: sinon.stub().resolves(activeScopes),
          });
          expect(body).to.include({ partialSave: true, semrushSyncPending: true });
          expect(sync).to.have.been.calledOnce;
          expect(sync.firstCall.args[3]).to.equal(firstWorkspace);
        });

        it('stops later workspace writes when the organization switches back to v1', async () => {
          const mode = sinon.stub().resolves(true);
          const sync = sinon.stub().callsFake(async () => {
            mode.resolves(false);
            return { rejected: [] };
          });
          const { body } = await invoke({
            state: sinon.stub().resolves(snapshot),
            scopes: sinon.stub().resolves(activeScopes),
            sync,
            v2: true,
            mode,
            workspace: null,
            projectTransport,
          });
          expect(body).to.include({ partialSave: true, semrushSyncPending: true });
          expect(sync).to.have.been.calledOnce;
          expect(sync.firstCall.args[3]).to.equal(firstWorkspace);
          expect(sync.firstCall.args[5].prefetchedProjects).to.deep.equal([{ id: firstProject }]);
        });
      });

      it('also removes ignored competitors, except the brand itself, during conflict recovery', async () => {
        const named = { ...current, name: 'Owned Brand' };
        const state = sinon.stub().resolves(named);
        const ignored = sinon.stub().resolves([
          {
            name: 'Dropped', url: 'https://dropped.example', aliases: [], regions: [],
          },
          {
            name: 'owned brand', url: 'https://owned.example', aliases: [], regions: [],
          },
        ]);
        const sync = sinon.stub().resolves({ rejected: [] });
        await invoke({
          state,
          scopes: sinon.stub().resolves(activeScopes),
          sync,
          getIgnoredBrandCompetitors: ignored,
        });
        expect(ignored.lastCall.args[0]).to.equal(BRAND_UUID);
        expect(sync.firstCall.args[2]).to.deep.equal([
          { name: 'Removed', key: 'removed', domain: 'removed.example' },
          {
            name: 'Dropped', key: 'dropped', domain: null, ignored: true,
          },
        ]);
      });

      [
        'binding-or-lifecycle', 'later-save', 'release-off', 'release-changed',
        'writer-error', 'second-read-error', 'upstream-error', 'publication-pending', 'rejected-alias',
      ].forEach((scenario) => {
        it(`preserves 409 and exposes incomplete synchronization on ${scenario}`, async () => {
          const state = sinon.stub().resolves(current);
          const scopes = sinon.stub().resolves(activeScopes);
          const sync = sinon.stub().resolves({ rejected: [] });
          if (scenario === 'binding-or-lifecycle') {
            state.onFirstCall().resolves(null);
          }
          if (scenario === 'later-save') {
            state.onSecondCall().resolves(null);
          }
          if (scenario === 'release-off') {
            state.resolves({ ...current, serenityActive: false });
          }
          if (scenario === 'release-changed') {
            state.onSecondCall().resolves({ ...current, serenityActive: false });
          }
          if (scenario === 'writer-error') {
            state.rejects(new Error('writer unavailable'));
          }
          if (scenario === 'second-read-error') {
            state.onSecondCall().rejects(new Error('writer unavailable'));
          }
          if (scenario === 'upstream-error') {
            sync.rejects(Object.assign(new Error('internal upstream URL'), { status: 503 }));
          }
          if (scenario === 'publication-pending') {
            sync.callsFake(async (...args) => {
              args[5].pendingProjects.add('unpublished-project');
              return { rejected: [] };
            });
          }
          if (scenario === 'rejected-alias') {
            sync.resolves({
              rejected: [{
                projectId: 'fresh-project',
                market: 'us',
                name: 'Later',
                domain: 'later.example',
                aliases: ['Later Alias'],
              }],
            });
          }
          const { body } = await invoke({ state, scopes, sync });
          expect(body).to.include({ partialSave: true, semrushSyncPending: true });
          expect(body.message).not.to.include('internal upstream URL');
          if (scenario === 'rejected-alias') {
            expect(body.semrushRejectedAliases).to.deep.equal([{
              projectId: 'fresh-project',
              market: 'us',
              name: 'Later',
              domain: 'later.example',
              aliases: ['Later Alias'],
            }]);
          } else {
            expect(body).not.to.have.property('semrushRejectedAliases');
          }
          if (!['upstream-error', 'publication-pending', 'rejected-alias'].includes(scenario)) {
            expect(sync).not.to.have.been.called;
          }
          expect(loggerStub.error).to.have.been.calledWith(
            'serenity: committed competitor conflict synchronization incomplete',
            sinon.match.object,
          );
        });
      });

      it('reports a committed unbound conflict without attempting synchronization', async () => {
        const state = sinon.stub();
        const scopes = sinon.stub().resolves(activeScopes);
        const sync = sinon.stub();
        const writer = sinon.stub();
        const { body } = await invoke({
          state, scopes, sync, workspace: null, createWriterPostgrestClient: writer,
        });
        expect(body).to.include({ partialSave: true, semrushSyncPending: false });
        expect(state).not.to.have.been.called;
        expect(writer).to.have.been.calledOnce;
        expect(sync).not.to.have.been.called;
      });

      it('refuses unsupported writer routing before persistence or publishing without falling back', async () => {
        const state = sinon.stub();
        const scopes = sinon.stub().resolves(activeScopes);
        const sync = sinon.stub();
        const { body, update } = await invoke({
          state,
          scopes,
          sync,
          expectedStatus: 500,
          createWriterPostgrestClient: sinon.stub().throws(
            new Error('Writer-consistent PostgREST routing is unsupported for competitor recovery'),
          ),
        });
        expect(body).not.to.have.property('partialSave');
        expect(body).not.to.have.property('semrushSyncPending');
        expect(update).not.to.have.been.called;
        expect(state).not.to.have.been.called;
        expect(sync).not.to.have.been.called;
      });

      it('does not attempt repair or claim partial competitor commit for a pre-write conflict', async () => {
        const state = sinon.stub();
        const scopes = sinon.stub();
        const sync = sinon.stub();
        const { body } = await invoke({
          state, scopes, sync, conflict: false,
        });
        expect(body).not.to.have.property('partialSave');
        expect(body).not.to.have.property('semrushSyncPending');
        expect(state).not.to.have.been.called;
        expect(sync).not.to.have.been.called;
      });
    });

    it('rejects malformed competitor alias lists before persistence', async () => {
      const updateBrand = sinon.stub();
      const controller = await buildUpdateController({ updateBrand });
      for (const aliases of [null, 'Alias', [1], ['Alias', {}]]) {
        // eslint-disable-next-line no-await-in-loop
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { competitors: [{ name: 'Rival', aliases }] },
          dataAccess: mockDataAccess,
        });
        expect(response.status).to.equal(400);
      }
      expect(updateBrand).not.to.have.been.called;
    });

    it('does NOT re-sync competitors when the edit leaves them untouched', async () => {
      const updateBrandStub = sinon.stub().resolves({
        id: BRAND_UUID, semrushSubWorkspaceId: 'ws-9', urls: [], socialAccounts: [], earnedContent: [],
      });
      const ciSyncStub = sinon.stub().resolves({});
      const getBrandCompetitorsStub = sinon.stub().resolves([]);
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
        syncCompetitorBenchmarksAcrossMarkets: ciSyncStub,
        getBrandCompetitors: getBrandCompetitorsStub,
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(getBrandCompetitorsStub).to.not.have.been.called;
      expect(ciSyncStub).to.not.have.been.called;
    });

    it('LLMO-6545: returns 200 with semrushSyncPending:true when Semrush re-sync fails after DB commit', async () => {
      // Invariant: DB row is committed before the re-sync block runs. A sync
      // failure must not surface as a 5xx on an edit that persisted. The response
      // carries semrushSyncPending:true and the error is logged for recovery.
      const updated = {
        id: BRAND_UUID,
        semrushSubWorkspaceId: 'ws-9',
        urls: [{ value: 'https://acme.com' }],
        socialAccounts: [],
        earnedContent: [],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      const syncError = Object.assign(new Error('Semrush unavailable'), { status: 503 });
      const syncStub = sinon.stub().rejects(syncError);
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncBrandUrlsAcrossMarkets: syncStub,
        createSerenityTransport: sinon.stub().returns({ name: 't', listProjects: sinon.stub().resolves({ items: [] }) }),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { urls: [{ value: 'https://acme.com' }] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(await response.json()).to.include({ semrushSyncPending: true });
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(loggerStub.error).to.have.been.calledWithMatch(
        'serenity: brand-edit Semrush re-sync failed after row commit',
      );
    });

    it('LLMO-6545: includes both semrushSyncPending and semrushRejectedAliases when competitor sync collected rejections before alias sync throws', async () => {
      // Execution order: competitors → aliases. Competitor sync resolves with
      // rejected entries (pushed into rejectedAliases[]); alias sync then throws.
      // The catch must preserve the partial rejections so the UI can still warn
      // the operator which aliases were refused by Semrush.
      const rejected = [{ name: 'alias-a' }, { name: 'alias-b' }];
      const updated = {
        id: BRAND_UUID,
        semrushSubWorkspaceId: 'ws-9',
        urls: [],
        socialAccounts: [],
        earnedContent: [],
        competitors: [{ url: 'https://rival.com', regions: ['us'] }],
        brandAliases: [{ name: 'alias-a' }, { name: 'alias-c' }],
      };
      const updateBrandStub = sinon.stub().resolves(updated);
      // Competitor sync succeeds with rejections; alias sync throws.
      const competitorSyncStub = sinon.stub().resolves({ rejected });
      const aliasSyncStub = sinon.stub().rejects(
        Object.assign(new Error('Semrush 503'), { status: 503 }),
      );
      const controller = await buildUpdateController({
        updateBrand: updateBrandStub,
        syncCompetitorBenchmarksAcrossMarkets: competitorSyncStub,
        syncBrandAliasesAcrossMarkets: aliasSyncStub,
        createSerenityTransport: sinon.stub().returns({
          name: 't',
          listProjects: sinon.stub().resolves({ items: [] }),
        }),
        getBrandCompetitors: sinon.stub().resolves([]),
      });

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: {
          competitors: [{ url: 'https://rival.com', regions: ['us'] }],
          brandAliases: [{ name: 'alias-a' }, { name: 'alias-c' }],
        },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { authorization: 'Bearer tok' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.include({ semrushSyncPending: true });
      expect(body.semrushRejectedAliases).to.deep.equal(rejected);
    });

    describe('LLMO-6565: the serenity_ui flag ends the migration-window allowance', () => {
      // Contract: serenity ON + serenity_ui OFF (mid-migration) absorbs a Semrush
      // failure — covered by the LLMO-6545 cases above, which run on the helper's
      // default of serenity_ui OFF. serenity ON + serenity_ui ON reports it: that
      // org's users are provisioned in Semrush, so a failure is a real fault.
      const SUB_WORKSPACE_BRAND = {
        id: BRAND_UUID,
        semrushSubWorkspaceId: 'ws-9',
        urls: [{ value: 'https://acme.com' }],
        socialAccounts: [],
        earnedContent: [],
      };

      function urlEditRequest() {
        return {
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { urls: [{ value: 'https://acme.com' }] },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: imsPersonAuthInfo() },
        };
      }

      it('reports a Semrush 403 on the post-commit re-sync instead of semrushSyncPending', async () => {
        // The unprovisioned-user case the allowance existed for. With the flag on it
        // is a 403 the customer is meant to see, not drift to absorb silently.
        const updateBrandStub = sinon.stub().resolves(SUB_WORKSPACE_BRAND);
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          syncBrandUrlsAcrossMarkets: sinon.stub().rejects(
            new SerenityTransportError(403, 'Semrush PUT https://gw.internal/x failed: 403', {}),
          ),
          createSerenityTransport: sinon.stub().returns({
            name: 't', listProjects: sinon.stub().resolves({ items: [] }),
          }),
          isSerenityUiActiveForOrg: sinon.stub().resolves(true),
        });

        const response = await controller.updateBrandForOrg(urlEditRequest());

        expect(response.status).to.equal(403);
        const body = await response.json();
        expect(body.semrushSyncPending).to.equal(undefined);
        // The row is still committed — the flag changes what the caller is told,
        // not whether the write happened.
        expect(updateBrandStub).to.have.been.calledOnce;
        // The breadcrumb for drift recovery is emitted on both paths.
        expect(loggerStub.warn).to.have.been.calledWithMatch(
          'serenity: brand-edit Semrush re-sync failed after row commit',
        );
        // The gateway URL stays out of the response on this path too.
        expect(JSON.stringify(body)).to.not.contain('gw.internal');
        expect(response.headers.get('x-error') || '').to.not.contain('gw.internal');
      });

      it('stamps the committed edit even when the post-commit re-sync failure is reported', async () => {
        let written = false;
        const sectionUpsert = sinon.stub().resolves({ error: null });
        const baseFrom = mockDataAccess.services.postgrestClient.from;
        const client = {
          from: sinon.stub().callsFake((table) => {
            if (table === 'brand_section_edits') {
              return { upsert: sectionUpsert };
            }
            const query = baseFrom(table);
            if (table === 'brands') {
              query.maybeSingle = sinon.stub().callsFake(async () => ({
                data: {
                  id: BRAND_UUID,
                  organization_id: ORGANIZATION_ID,
                  name: written ? 'New Name' : 'Old Name',
                  status: 'active',
                  updated_at: '2026-01-02T00:00:00Z',
                },
                error: null,
              }));
            }
            return query;
          }),
        };
        const controller = await buildUpdateController({
          updateBrand: sinon.stub().callsFake(async () => {
            written = true;
            return SUB_WORKSPACE_BRAND;
          }),
          syncBrandUrlsAcrossMarkets: sinon.stub().rejects(
            new SerenityTransportError(403, 'Semrush PUT failed: 403', {}),
          ),
          createSerenityTransport: sinon.stub().returns({
            name: 't', listProjects: sinon.stub().resolves({ items: [] }),
          }),
          isSerenityUiActiveForOrg: sinon.stub().resolves(true),
        });

        const response = await controller.updateBrandForOrg({
          ...urlEditRequest(),
          data: { name: 'New Name', urls: [{ value: 'https://acme.com' }] },
          dataAccess: { ...mockDataAccess, services: { postgrestClient: client } },
        });

        expect(response.status).to.equal(403);
        expect(sectionUpsert).to.have.been.calledOnceWith([{
          organization_id: ORGANIZATION_ID,
          brand_id: BRAND_UUID,
          section: 'name',
          updated_by: 'user@test.com',
        }], { onConflict: 'brand_id,section' });
      });

      it('runs alias synchronization after URL publication conflicts, then reports pending', async () => {
        const syncUrls = sinon.stub().callsFake(async (...args) => {
          args[4].pendingProjects.add('proj-1');
        });
        const syncAliases = sinon.stub().resolves({ rejected: [] });
        const controller = await buildUpdateController({
          updateBrand: sinon.stub().resolves(SUB_WORKSPACE_BRAND),
          syncBrandUrlsAcrossMarkets: syncUrls,
          syncBrandAliasesAcrossMarkets: syncAliases,
          createSerenityTransport: sinon.stub().returns({
            listProjects: sinon.stub().resolves({ items: [] }),
          }),
          isSerenityUiActiveForOrg: sinon.stub().resolves(true),
        });
        const response = await controller.updateBrandForOrg({
          ...urlEditRequest(),
          data: { urls: [{ value: 'https://acme.com' }], brandAliases: [{ name: 'Acme' }] },
        });
        expect(syncUrls).to.have.been.calledOnce;
        expect(syncAliases).to.have.been.calledOnce;
        expect(response.status).to.equal(409);
        const body = await response.json();
        expect(body.code || body.error).to.equal('publishPending');
      });

      it('returns a static conflict for staged brand edits when publish remains pending', async () => {
        const updateBrandStub = sinon.stub().resolves(SUB_WORKSPACE_BRAND);
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          syncBrandUrlsAcrossMarkets: sinon.stub().rejects(toPublishPendingError('proj-1')),
          createSerenityTransport: sinon.stub().returns({
            listProjects: sinon.stub().resolves({ items: [] }),
          }),
          isSerenityUiActiveForOrg: sinon.stub().resolves(true),
        });
        const response = await controller.updateBrandForOrg(urlEditRequest());
        expect(response.status).to.equal(409);
        const body = await response.json();
        expect(body.code || body.error).to.equal('publishPending');
        expect(JSON.stringify(body)).to.not.contain('proj-1');
        expect(updateBrandStub).to.have.been.calledOnce;
        expect(loggerStub.warn).to.have.been.calledWithMatch(
          'serenity: brand-edit Semrush re-sync failed after row commit',
        );
      });

      it('reports a non-auth Semrush failure as 502', async () => {
        const controller = await buildUpdateController({
          updateBrand: sinon.stub().resolves(SUB_WORKSPACE_BRAND),
          syncBrandUrlsAcrossMarkets: sinon.stub().rejects(
            new SerenityTransportError(503, 'Semrush PUT https://gw.internal/x failed: 503', {}),
          ),
          createSerenityTransport: sinon.stub().returns({
            name: 't', listProjects: sinon.stub().resolves({ items: [] }),
          }),
          isSerenityUiActiveForOrg: sinon.stub().resolves(true),
        });

        const response = await controller.updateBrandForOrg(urlEditRequest());

        expect(response.status).to.equal(502);
        const body = await response.json();
        expect(body.message).to.equal('Upstream request failed');
        // Same redaction guarantee as the 403 path: the generic 502 message must
        // not carry the internal gateway URL embedded in the upstream error.
        expect(JSON.stringify(body)).to.not.contain('gw.internal');
        expect(response.headers.get('x-error') || '').to.not.contain('gw.internal');
      });

      it('reports a 401 when the caller cannot be authenticated to Semrush', async () => {
        // resolveSemrushImsToken throws ErrorWithStatusCode(401) for an expired
        // promise-token exchange or a non-IMS bearer. It sits inside the re-sync
        // try, so mid-migration it soft-fails like any other re-sync failure; with
        // the flag on it maps through to the 401 the OpenAPI spec documents.
        const updateBrandStub = sinon.stub().resolves(SUB_WORKSPACE_BRAND);
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          createSerenityTransport: sinon.stub().returns({
            name: 't', listProjects: sinon.stub().resolves({ items: [] }),
          }),
          resolveSemrushImsToken: sinon.stub().rejects(
            Object.assign(new Error('Invalid or expired promise token'), { status: 401 }),
          ),
          isSerenityUiActiveForOrg: sinon.stub().resolves(true),
        });

        const response = await controller.updateBrandForOrg(urlEditRequest());

        expect(response.status).to.equal(401);
        expect((await response.json()).message).to.equal('Invalid or expired promise token');
        // The row still committed — only the re-sync failed.
        expect(updateBrandStub).to.have.been.calledOnce;
      });

      it('rejects the write when the pre-write competitor guard listing fails', async () => {
        // Mid-migration this degrades to a brand-URL-only reserved set and the write
        // proceeds. With the flag on the listing failure is real, so the write must
        // not happen at all — no row is touched.
        const updateBrandStub = sinon.stub().resolves({
          ...SUB_WORKSPACE_BRAND,
          competitors: [{ name: 'Rival', url: 'https://rival.com' }],
        });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: sinon.stub().resolves({
            id: BRAND_UUID,
            baseUrl: 'https://acme.com',
            urls: [],
            semrushSubWorkspaceId: 'ws-9',
          }),
          createSerenityTransport: sinon.stub().returns({
            name: 't',
            listProjects: sinon.stub().rejects(
              new SerenityTransportError(403, 'Semrush GET https://gw.internal/x failed: 403', {}),
            ),
          }),
          isSerenityUiActiveForOrg: sinon.stub().resolves(true),
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { competitors: [{ name: 'Rival', url: 'https://rival.com' }] },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(403);
        expect(updateBrandStub).to.not.have.been.called;
        // The outer catch only logs a generic "Error updating brand", so the guard's
        // own warn is the sole record of which workspace and which step failed. It
        // must survive the rethrow, flagged as having rejected the write.
        expect(loggerStub.warn).to.have.been.calledWithMatch(
          'serenity: competitor-guard project listing failed',
          sinon.match({ semrushSubWorkspaceId: 'ws-9', rejectingWrite: true }),
        );
      });

      it('does not read the flag when no Semrush call fails', async () => {
        // The flag only decides how a failure is reported, so a successful edit —
        // and every flat-mode brand edit, which reaches no Semrush call at all —
        // must not pay the flag read. Most orgs are not on Serenity, so this is the
        // common path.
        const flagStub = sinon.stub().resolves(true);
        const controller = await buildUpdateController({
          updateBrand: sinon.stub().resolves(SUB_WORKSPACE_BRAND),
          createSerenityTransport: sinon.stub().returns({
            name: 't', listProjects: sinon.stub().resolves({ items: [] }),
          }),
          isSerenityUiActiveForOrg: flagStub,
        });

        const response = await controller.updateBrandForOrg(urlEditRequest());

        expect(response.status).to.equal(200);
        expect(flagStub).to.not.have.been.called;
      });

      it('reads the flag once when both the guard and the re-sync fail', async () => {
        // One answer pinned per request: the guard and the re-sync must not disagree
        // and leave an edit half-absorbed.
        const flagStub = sinon.stub().resolves(false);
        // The guard and the re-sync each list the sub-workspace's projects. The
        // guard's listing failure leaves nothing prefetched, so the re-sync lists
        // again and fails there too — before it reaches any per-entity sync. Two
        // calls on this stub is therefore the proof that BOTH catch blocks ran.
        const listProjectsStub = sinon.stub().rejects(
          new SerenityTransportError(403, 'Semrush GET https://gw.internal/x failed: 403', {}),
        );
        const controller = await buildUpdateController({
          updateBrand: sinon.stub().resolves({
            ...SUB_WORKSPACE_BRAND,
            competitors: [{ name: 'Rival', url: 'https://rival.com' }],
          }),
          getBrandById: sinon.stub().resolves({
            id: BRAND_UUID,
            baseUrl: 'https://acme.com',
            urls: [],
            semrushSubWorkspaceId: 'ws-9',
          }),
          createSerenityTransport: sinon.stub().returns({
            name: 't',
            listProjects: listProjectsStub,
          }),
          isSerenityUiActiveForOrg: flagStub,
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { competitors: [{ name: 'Rival', url: 'https://rival.com' }] },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        // Flag off → both failures absorbed, and the flag was resolved exactly once.
        expect(response.status).to.equal(200);
        expect(await response.json()).to.include({ semrushSyncPending: true });
        expect(flagStub).to.have.been.calledOnce;
        // Both call sites really were reached — without this the single flag read
        // would prove nothing about the memo, since a handler that short-circuited
        // before the re-sync would also read the flag exactly once.
        expect(listProjectsStub).to.have.been.calledTwice;
      });
    });

    it('returns 409 when demoting an active brand to pending (LLMO-5587)', async () => {
      // beforeEach mock resolves a persisted brand with status 'active'; a generic
      // PATCH carrying status:'pending' must be rejected (and emit BrandDemotionBlocked).
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(409);
    });

    it('emits the BrandDemotionBlocked metric on a rejected demotion (LLMO-5587)', async () => {
      // The EMF emitter writes the envelope to stdout via console.log; spy that
      // sink and assert the emitted metric rather than mocking the emitter.
      const logSpy = sinon.stub(console, 'log');
      try {
        const response = await brandsController.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { status: 'pending' },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { 'x-product': 'llmo' } },
          attributes: { authInfo: { profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(409);
        const emfLine = logSpy.getCalls()
          .map((c) => c.args[0])
          .find((l) => typeof l === 'string' && l.includes('BrandDemotionBlocked'));
        expect(emfLine, 'expected a BrandDemotionBlocked EMF line').to.be.a('string');
        const envelope = JSON.parse(emfLine);
        expect(envelope.BrandDemotionBlocked).to.equal(1);
        expect(envelope.Operation).to.equal('updateBrand');
        expect(envelope.Product).to.equal('llmo');
        // eslint-disable-next-line no-underscore-dangle
        expect(envelope._aws.CloudWatchMetrics[0].Namespace).to.equal('Mysticat/Brands');
      } finally {
        logSpy.restore();
      }
    });

    it('swallows a logging failure during emission and still returns 409 (LLMO-5587, best-effort)', async () => {
      // emitMetric is already best-effort; this proves emitBrandDemotionBlocked's own
      // catch keeps a logger failure from breaking the request path (covers the catch).
      const logSpy = sinon.stub(console, 'log');
      const throwingLogger = {
        info: sandbox.stub(),
        error: sandbox.stub(),
        warn: sandbox.stub().throws(new Error('log boom')),
        debug: sandbox.stub(),
      };
      const controller = BrandsController(context, throwingLogger, mockEnv);
      try {
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { status: 'pending' },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { 'x-product': 'llmo' } },
          attributes: { authInfo: { profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(409);
        expect(throwingLogger.warn).to.have.been.called;
      } finally {
        logSpy.restore();
      }
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 409 with a code: brand_stale_write body when expectedUpdatedAt does not match (LLMO-6591)', async () => {
      // beforeEach's mock resolves updated_at: '2026-01-02T00:00:00Z' for every
      // read; a caller echoing a different (stale) timestamp must be rejected.
      // The `code` field lets elmo-ui distinguish this from any other 409
      // without regex-matching the message text.
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand', expectedUpdatedAt: '2026-01-01T00:00:00Z' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(409);
      const body = await response.json();
      expect(body.code).to.equal('brand_stale_write');
    });

    it('emits the BrandStaleWriteRejected metric on a rejected stale write (LLMO-6591)', async () => {
      const logSpy = sinon.stub(console, 'log');
      try {
        const response = await brandsController.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { name: 'Updated Brand', expectedUpdatedAt: '2026-01-01T00:00:00Z' },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { 'x-product': 'llmo' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(409);
        const emfLine = logSpy.getCalls()
          .map((c) => c.args[0])
          .find((l) => typeof l === 'string' && l.includes('BrandStaleWriteRejected'));
        expect(emfLine, 'expected a BrandStaleWriteRejected EMF line').to.be.a('string');
        const envelope = JSON.parse(emfLine);
        expect(envelope.BrandStaleWriteRejected).to.equal(1);
        expect(envelope.Operation).to.equal('updateBrand');
        expect(envelope.Product).to.equal('llmo');
        // eslint-disable-next-line no-underscore-dangle
        expect(envelope._aws.CloudWatchMetrics[0].Namespace).to.equal('Mysticat/Brands');
      } finally {
        logSpy.restore();
      }
    });

    it('strips a header-unsafe character from the X-Error header without altering the JSON body (serenity-docs#346)', async () => {
      // A brand name is customer-controlled, and any 409/500 whose message
      // echoes it (this guard, brand_status_demotion_not_allowed, ...) would
      // previously crash createErrorResponse's X-Error header with a raw
      // TypeError [ERR_INVALID_CHAR] instead of returning the intended
      // status, if that message contained a character outside the header-safe
      // range (printable ASCII + Latin-1, 0x20-0x7E/0x80-0xFF — plain accented
      // characters like "é" are actually fine; an em dash is not). This is
      // exactly what the it-postgres IT suite caught for an em dash in this
      // guard's own message.
      const err = new Error(
        'Cannot anchor brand "Global — Direct" to site abc: that site does not belong to organization xyz.',
      );
      err.status = 409;
      err.code = 'brand_site_org_mismatch';
      const updateBrandStub = sinon.stub().rejects(err);

      const controller = await buildUpdateController({ updateBrand: updateBrandStub });
      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { baseSiteId: 'some-other-orgs-site' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(409);
      const body = await response.json();
      expect(body.code).to.equal('brand_site_org_mismatch');
      expect(body.message).to.equal(err.message); // body keeps the full, unsanitized message
      expect(response.headers.get('x-error')).to.equal(
        'Cannot anchor brand "Global  Direct" to site abc: that site does not belong to organization xyz.',
      );
    });

    it('keeps an untyped update storage failure private in both body and X-Error', async () => {
      const err = new Error('DB read failed — connection reset');
      const updateBrandStub = sinon.stub().rejects(err);

      const controller = await buildUpdateController({ updateBrand: updateBrandStub });
      const before = loggerStub.error.callCount;
      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { baseSiteId: 'some-other-orgs-site' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(500);
      const body = await response.json();
      expect(body).to.deep.equal({ message: 'Internal server error' });
      expect(response.headers.get('x-error')).to.equal('Internal server error');
      const calls = loggerStub.error.getCalls().slice(before);
      expect(calls).to.have.lengthOf(1);
      expect(calls[0].args[1].error).to.equal(err.message);
      expect(err.message).to.equal('DB read failed — connection reset');
    });

    it('succeeds when expectedUpdatedAt matches the persisted row (LLMO-6591)', async () => {
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand', expectedUpdatedAt: '2026-01-02T00:00:00Z' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(200);
    });

    it('swallows a logging failure emitting BrandStaleWriteRejected and still returns 409 (LLMO-6591, best-effort)', async () => {
      // Mirrors the LLMO-5587 demotion-guard test of the same shape: proves
      // emitBrandStaleWriteRejected's own catch keeps a logger failure from
      // breaking the request path (covers the catch).
      const logSpy = sinon.stub(console, 'log');
      const throwingLogger = {
        info: sandbox.stub(),
        error: sandbox.stub(),
        warn: sandbox.stub().throws(new Error('log boom')),
        debug: sandbox.stub(),
      };
      const controller = BrandsController(context, throwingLogger, mockEnv);
      try {
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { name: 'Updated Brand', expectedUpdatedAt: '2026-01-01T00:00:00Z' },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(409);
        expect(throwingLogger.warn).to.have.been.called;
      } finally {
        logSpy.restore();
      }
    });

    it('emits BrandCollectionWiped when a successful write empties a previously non-empty collection (LLMO-6591)', async () => {
      // Override the default fixture with a non-empty brand_aliases so the
      // pre-write wipe-check read has something to detect as wiped.
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          in: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          delete: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              name: 'Updated Brand',
              status: 'active',
              origin: 'human',
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'user@test.com',
              brand_aliases: [{ alias: 'Existing Alias', regions: [] }],
              brand_social_accounts: [],
              brand_earned_sources: [],
              competitors: [],
              brand_sites: [],
            },
            error: null,
          }),
        })),
      };
      const controller = BrandsController(context, loggerStub, mockEnv);
      const logSpy = sinon.stub(console, 'log');
      try {
        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { brandAliases: [] },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { 'x-product': 'llmo' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(200);
        const emfLine = logSpy.getCalls()
          .map((c) => c.args[0])
          .find((l) => typeof l === 'string' && l.includes('BrandCollectionWiped'));
        expect(emfLine, 'expected a BrandCollectionWiped EMF line').to.be.a('string');
        const envelope = JSON.parse(emfLine);
        expect(envelope.BrandCollectionWiped).to.equal(1);
        expect(envelope.Operation).to.equal('updateBrand');
        expect(envelope.Collection).to.equal('brandAliases');
      } finally {
        logSpy.restore();
      }
    });

    it('still returns 200 (does not 500) when the best-effort wipe-check pre-read throws (LLMO-6591)', async () => {
      // getBrandById is also called earlier (touchesSemrushSync check) with the
      // exact same wide join select -- that occurrence must succeed; only the
      // SECOND wide-select call (the wipe-check's own getBrandById) must throw.
      let wideSelectCalls = 0;
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake((table) => ({
          select: sandbox.stub().callsFake((cols) => {
            if (table !== 'brands' || !cols.includes('brand_aliases(')) {
              return {
                eq: sandbox.stub().returnsThis(),
                maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
              };
            }
            wideSelectCalls += 1;
            // Only the SECOND wide-select call is the wipe-check's own getBrandById --
            // the first (touchesSemrushSync check) and any later ones (updateBrand's
            // own final getBrandById) must succeed.
            if (wideSelectCalls === 2) {
              return {
                eq: sandbox.stub().returnsThis(),
                maybeSingle: sandbox.stub().rejects(new Error('wipe-check read boom')),
              };
            }
            return {
              eq: sandbox.stub().returnsThis(),
              maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
            };
          }),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          in: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          delete: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
        })),
      };
      const controller = BrandsController(context, loggerStub, mockEnv);

      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandAliases: [] },
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(loggerStub.warn).to.have.been.calledWithMatch('wipe-check pre-read failed');
    });

    it('swallows a logging failure emitting BrandCollectionWiped and still returns 200 (LLMO-6591, best-effort)', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          in: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          upsert: sandbox.stub().returnsThis(),
          delete: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              name: 'Updated Brand',
              status: 'active',
              origin: 'human',
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'user@test.com',
              brand_aliases: [{ alias: 'Existing Alias', regions: [] }],
              brand_social_accounts: [],
              brand_earned_sources: [],
              competitors: [],
              brand_sites: [],
            },
            error: null,
          }),
        })),
      };
      const throwingLogger = {
        info: sandbox.stub(),
        error: sandbox.stub(),
        warn: sandbox.stub().throws(new Error('log boom')),
        debug: sandbox.stub(),
      };
      const controller = BrandsController(context, throwingLogger, mockEnv);
      const response = await controller.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandAliases: [] },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });

      expect(response.status).to.equal(200);
      expect(throwingLogger.warn).to.have.been.called;
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: undefined,
        data: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brand guidance update fields have the wrong type', async () => {
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { mentionSentimentGuidance: ['wrong'] },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brand guidance update fields are longer than 4000 characters', async () => {
      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { brandContext: 'x'.repeat(4001) },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when brand not found during resolve', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 404 when updateBrand returns null', async () => {
      const maybeSingleStub = sandbox.stub();
      // First call: resolveBrandUuid succeeds
      maybeSingleStub.onFirstCall().resolves({
        data: { id: BRAND_UUID },
        error: null,
      });
      // Second call: LLMO-7284 pre-read of the current row for the rename (null → no
      // dup scan; this brand is being treated as absent).
      maybeSingleStub.onSecondCall().resolves({ data: null, error: null });
      // Third call: updateBrand's UPDATE returns null (brand update returns no data)
      maybeSingleStub.onThirdCall().resolves({ data: null, error: null });
      // The opposite binding-class attempt also observes an absent writer row.
      maybeSingleStub.onCall(3).resolves({ data: null, error: null });

      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          is: sandbox.stub().returnsThis(),
          not: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          limit: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: maybeSingleStub,
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.updateBrandForOrg({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB connection lost')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.updateBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { name: 'Updated Brand' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });

    describe('competitor self-reference guard', () => {
      it('strips a self-referential competitor on a FLAT brand update (own website URL)', async () => {
        // Flat brand (no semrushSubWorkspaceId): reserved domains = primary + own
        // website URLs. A competitor whose domain is one of those must be dropped
        // before persist (it would benchmark the brand against itself).
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Flat Brand' });
        const getBrandByIdStub = sinon.stub().resolves({
          id: BRAND_UUID,
          baseUrl: 'https://acme.com',
          urls: [{ value: 'https://shop.acme.com' }],
          semrushSubWorkspaceId: undefined,
        });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: getBrandByIdStub,
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            competitors: [
              { name: 'Self', url: 'https://acme.com' },
              { name: 'Shop', url: 'https://shop.acme.com' },
              { name: 'Real Rival', url: 'https://rival.com' },
            ],
          },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(200);
        // Both own-property competitors dropped; only the real rival persists.
        const { updates } = updateBrandStub.firstCall.firstArg;
        expect(updates.competitors.map((c) => c.url)).to.deep.equal(['https://rival.com']);
        expect(loggerStub.info).to.have.been.calledWithMatch(
          'brands: dropped self-referential competitor(s) on update',
        );
      });

      it('rejects (400) rather than silently wiping competitors when EVERY submitted competitor is self-referential (LLMO-6591)', async () => {
        // If all submitted competitors get stripped by the guard, persisting the
        // resulting [] would wipe the brand's existing competitors even though
        // the caller never asked to clear the collection -- must reject instead.
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Flat Brand' });
        const getBrandByIdStub = sinon.stub().resolves({
          id: BRAND_UUID,
          baseUrl: 'https://acme.com',
          urls: [{ value: 'https://shop.acme.com' }],
          semrushSubWorkspaceId: undefined,
        });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: getBrandByIdStub,
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            competitors: [
              { name: 'Self', url: 'https://acme.com' },
              { name: 'Shop', url: 'https://shop.acme.com' },
            ],
          },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(400);
        expect(updateBrandStub).to.not.have.been.called;
      });

      it('strips a self-referential competitor on a SEMRUSH brand update (a market/project domain)', async () => {
        // Semrush brand: reserved domains come from the project listing (every
        // market domain) plus the brand's own URLs. A competitor on a market
        // domain must be dropped.
        const updated = {
          id: BRAND_UUID,
          name: 'Semrush Brand',
          semrushSubWorkspaceId: 'ws-7',
          competitors: [{ name: 'Real Rival', url: 'https://rival.com' }],
        };
        const updateBrandStub = sinon.stub().resolves(updated);
        const getBrandByIdStub = sinon.stub().resolves({
          id: BRAND_UUID,
          baseUrl: null,
          urls: [],
          semrushSubWorkspaceId: 'ws-7',
        });
        const listProjectsStub = sinon.stub().resolves({
          items: [{ domain: 'market-de.acme.com' }, { domain: 'market-fr.acme.com' }],
        });
        const createTransportStub = sinon.stub().returns({ listProjects: listProjectsStub });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: getBrandByIdStub,
          createSerenityTransport: createTransportStub,
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            competitors: [
              { name: 'Own Market', url: 'https://market-de.acme.com' },
              { name: 'Real Rival', url: 'https://rival.com' },
            ],
          },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(200);
        // listProjects is read ONCE on a competitor edit: the pre-commit self-
        // reference guard lists the workspace and stashes the result, which the
        // post-commit shared sync reuses (same workspace id) instead of re-listing.
        expect(listProjectsStub).to.have.been.calledOnceWith('ws-7');
        const { updates } = updateBrandStub.firstCall.firstArg;
        expect(updates.competitors.map((c) => c.url)).to.deep.equal(['https://rival.com']);
        expect(loggerStub.info).to.have.been.calledWithMatch(
          'brands: dropped self-referential competitor(s) on update',
        );
      });

      it('uses the INCOMING urls (not the stored ones) when the same PATCH edits both urls and competitors', async () => {
        // The same PATCH changes urls AND competitors → the guard must reserve the
        // incoming urls (updates.urls !== undefined branch), so a competitor on a
        // freshly-added own URL is dropped even though it is not a stored URL.
        const updated = {
          id: BRAND_UUID,
          name: 'Flat Brand',
          semrushSubWorkspaceId: null,
          urls: [{ value: 'https://new.acme.com' }],
          socialAccounts: [],
          earnedContent: [],
          competitors: [{ name: 'Real Rival', url: 'https://rival.com' }],
        };
        const updateBrandStub = sinon.stub().resolves(updated);
        const getBrandByIdStub = sinon.stub().resolves({
          id: BRAND_UUID,
          baseUrl: 'https://acme.com',
          // Stored urls differ from the incoming ones; the guard must ignore these.
          urls: [{ value: 'https://old.acme.com' }],
          semrushSubWorkspaceId: undefined,
        });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: getBrandByIdStub,
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            // Incoming urls (NOT the stored old.acme.com) drive the reserved set.
            urls: [{ value: 'https://new.acme.com' }],
            competitors: [
              { name: 'Incoming Own', url: 'https://new.acme.com' },
              { name: 'Real Rival', url: 'https://rival.com' },
            ],
          },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(200);
        const { updates } = updateBrandStub.firstCall.firstArg;
        // The incoming own-URL competitor is dropped; the stored old URL is NOT
        // reserved (so a competitor on it would have survived).
        expect(updates.competitors.map((c) => c.url)).to.deep.equal(['https://rival.com']);
      });

      it('falls back to an empty own-URL set when the stored brand has no urls (competitor-only edit)', async () => {
        // Competitor-only PATCH (updates.urls === undefined → use stored), and the
        // stored brand has no `urls` field at all → brandState?.urls || [] fallback.
        const updateBrandStub = sinon.stub().resolves({ id: BRAND_UUID, name: 'Flat Brand' });
        const getBrandByIdStub = sinon.stub().resolves({
          id: BRAND_UUID,
          baseUrl: 'https://acme.com',
          // No `urls` key → brandState?.urls is undefined → `|| []` fallback.
          semrushSubWorkspaceId: undefined,
        });
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: getBrandByIdStub,
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: {
            // No urls on the PATCH → updates.urls === undefined.
            competitors: [
              { name: 'Self', url: 'https://acme.com' },
              { name: 'Real Rival', url: 'https://rival.com' },
            ],
          },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(200);
        const { updates } = updateBrandStub.firstCall.firstArg;
        // Only the baseUrl is reserved (no website URLs), so the primary self-ref
        // is dropped and the real rival survives.
        expect(updates.competitors.map((c) => c.url)).to.deep.equal(['https://rival.com']);
      });

      it('tolerates a listProjects result without an items array and an alias sync without a rejected list', async () => {
        // sharedListing has no `items` array → sharedProjects falls back to [];
        // syncBrandAliasesAcrossMarkets resolves undefined → rejected fallback [].
        const updated = {
          id: BRAND_UUID,
          name: 'Updated Brand',
          semrushSubWorkspaceId: 'ws-9',
          brandAliases: [{ name: 'Acme', regions: [] }],
        };
        const updateBrandStub = sinon.stub().resolves(updated);
        // Resolves an object with NO items key → Array.isArray(items) === false.
        const listProjectsStub = sinon.stub().resolves({});
        const createTransportStub = sinon.stub().returns({
          name: 't', listProjects: listProjectsStub,
        });
        // Resolves undefined → aliasResult?.rejected ?? [] hits the ?? fallback.
        const aliasSyncStub = sinon.stub().resolves(undefined);
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          createSerenityTransport: createTransportStub,
          syncBrandAliasesAcrossMarkets: aliasSyncStub,
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { brandAliases: [{ name: 'Acme', regions: [] }] },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        expect(response.status).to.equal(200);
        expect(aliasSyncStub).to.have.been.calledOnce;
        // Empty fallback array passed to the alias sync (sharedProjects === []).
        expect(aliasSyncStub.firstCall.args[5].prefetchedProjects).to.deep.equal([]);
        const body = await response.json();
        // No rejected aliases accumulated (aliasResult?.rejected ?? [] → []), so
        // the response omits the semrushRejectedAliases key entirely.
        expect(body.semrushRejectedAliases).to.equal(undefined);
      });

      it('degrades to brand-URL-only reserved set when the pre-write project listing fails (LLMO-6545)', async () => {
        // A listing failure in the pre-write self-reference guard degrades: the
        // reserved set falls back to the brand's own URLs and the write proceeds.
        // The same transport error then also fails the post-commit re-sync, so the
        // response is the soft-fail 200 — either way the gateway URL embedded in the
        // error must not reach the client. (The redaction path proper —
        // createErrorResponse mapping a Semrush error to a generic message — is not
        // reachable from this handler; it is covered on the create path, where
        // provisioning errors do escape to the outer catch.)
        const leakUrl = 'https://gw.internal/enterprise/workspaces/ws-7/projects';
        const updated = {
          id: BRAND_UUID,
          semrushSubWorkspaceId: 'ws-7',
          competitors: [{ name: 'Rival', url: 'https://rival.com' }],
          urls: [],
          socialAccounts: [],
          earnedContent: [],
        };
        const updateBrandStub = sinon.stub().resolves(updated);
        const getBrandByIdStub = sinon.stub().resolves({
          id: BRAND_UUID,
          baseUrl: 'https://acme.com',
          urls: [],
          semrushSubWorkspaceId: 'ws-7',
        });
        // Pre-write listing fails with a gateway error — must not block the write.
        const listProjectsStub = sinon.stub().rejects(
          new SerenityTransportError(502, `GET ${leakUrl} failed: 502`, {}),
        );
        const controller = await buildUpdateController({
          updateBrand: updateBrandStub,
          getBrandById: getBrandByIdStub,
          createSerenityTransport: sinon.stub().returns({
            name: 't', listProjects: listProjectsStub,
          }),
        });

        const response = await controller.updateBrandForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { competitors: [{ name: 'Rival', url: 'https://rival.com' }] },
          dataAccess: mockDataAccess,
          pathInfo: { headers: { authorization: 'Bearer tok' } },
          attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
        });

        // Write must succeed despite the listing failure.
        expect(response.status).to.equal(200);
        expect(updateBrandStub).to.have.been.calledOnce;
        // Guard degraded — warn logged.
        expect(loggerStub.warn).to.have.been.calledWithMatch(
          'serenity: competitor-guard project listing failed',
        );
        // Internal gateway URL must not leak to the client via body or headers.
        const body = await response.json();
        expect(JSON.stringify(body)).to.not.contain('gw.internal');
        expect(response.headers.get('x-error') || '').to.not.contain('gw.internal');
      });
    });
  });

  describe('activateBrandForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';

    // ---------------------------------------------------------------------------
    // Shared helpers
    // ---------------------------------------------------------------------------

    /**
     * Builds a controller with all dependencies mocked. Every option can be
     * overridden; sensible defaults are provided so individual tests only have
     * to vary the one thing they care about.
     */
    async function buildActivateController({
      hasAccess = async () => true,
      hasAdminAccess = () => true,
      isLLMOAdministrator = () => true,
      resolveBrandUuidResult = BRAND_UUID,
      getBrandByIdResult = {
        id: BRAND_UUID,
        name: 'Acme',
        baseSiteId: SITE_ID,
        baseUrl: 'https://site1.com',
        region: ['us'],
        status: 'pending',
        urls: [],
      },
      updateBrandResult = { id: BRAND_UUID },
      getPromptStatsResult = { branded: 0, unbranded: 0, intents: {} },
      fakeDrsClient = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: sinon.stub().resolves({ job_id: 'pg-1' }),
        createBrandPresenceSchedule: sinon.stub().resolves({ scheduleId: 'sch-1' }),
        submitJob: sinon.stub().resolves({ job_id: 'ps-1' }),
        createSchedule: sinon.stub().resolves({ scheduleId: 'ps-sch-1' }),
      },
      // Recurring prompt-suggestion provisioning (the shared module) is stubbed at
      // its boundary so activation tests exercise the wiring, not the real
      // TierClient/DRS tier logic (covered by the support module's own tests).
      isPayingLlmoSiteStub = sinon.stub().resolves(false),
      // Default: empty results (as if DRS returned nothing) so existing exact-body
      // assertions are unaffected; wiring tests override this to assert the call.
      ensurePromptSuggestionSchedulesStub = sinon.stub().resolves({
        results: [],
        allSucceeded: true,
      }),
      // Default: returns null (as if the brand-profile agent isn't configured / autorun off),
      // so existing exact-body assertions are unaffected; wiring tests override this.
      triggerBrandProfileAgentStub = sinon.stub().resolves(null),
      // Serenity off by default: the legacy activation path.
      isSerenityActiveForBrandStub = sinon.stub().resolves(false),
    } = {}) {
      const getBrandByIdStub = typeof getBrandByIdResult === 'function'
        ? getBrandByIdResult
        : sinon.stub().resolves(getBrandByIdResult);
      const updateBrandStub = typeof updateBrandResult === 'function'
        ? updateBrandResult
        : sinon.stub().resolves(updateBrandResult);
      const getPromptStatsStub = typeof getPromptStatsResult === 'function'
        ? getPromptStatsResult
        : sinon.stub().resolves(getPromptStatsResult);
      const resolveBrandUuidStub = sinon.stub().resolves(resolveBrandUuidResult);
      const postLlmoAlertStub = sinon.stub().resolves();

      const Mocked = await esmock('../../src/controllers/brands.js', {
        '../../src/support/access-control-util.js': {
          default: {
            fromContext: () => ({
              hasAccess,
              hasAdminAccess,
              isLLMOAdministrator,
              hasOrgCapability: async () => ({ allowed: true, reason: 'admin', capability: '' }),
            }),
          },
        },
        '../../src/support/prompts-storage.js': {
          resolveBrandUuid: resolveBrandUuidStub,
          getPromptStats: getPromptStatsStub,
          // other prompts-storage exports needed by the controller at module level
          listPrompts: sinon.stub().resolves({ data: [], count: 0 }),
          getPromptById: sinon.stub().resolves(null),
          upsertPrompts: sinon.stub().resolves({}),
          updatePromptById: sinon.stub().resolves(null),
          deletePromptById: sinon.stub().resolves(false),
          bulkDeletePrompts: sinon.stub().resolves({}),
          checkPromptsExist: sinon.stub().resolves([]),
          findPromptsBlockingRegionRemoval: sinon.stub().resolves({}),
        },
        '../../src/support/brands-storage.js': {
          getBrandById: getBrandByIdStub,
          updateBrand: updateBrandStub,
          getBrandCompetitors: sinon.stub().resolves([]),
          listBrands: sinon.stub().resolves([]),
          upsertBrand: sinon.stub().resolves({}),
          deleteBrand: sinon.stub().resolves(true),
          getBrandBySite: sinon.stub().resolves(null),
        },
        '@adobe-aem-sites/spacecat-shared-drs-client': {
          default: {
            createFrom: () => fakeDrsClient,
          },
        },
        '../../src/controllers/llmo/llmo-onboarding.js': {
          postLlmoAlert: postLlmoAlertStub,
        },
        '../../src/support/prompt-suggestion-schedules.js': {
          isPayingLlmoSite: isPayingLlmoSiteStub,
          ensurePromptSuggestionSchedules: ensurePromptSuggestionSchedulesStub,
        },
        '../../src/support/brand-profile-trigger.js': {
          triggerBrandProfileAgent: triggerBrandProfileAgentStub,
        },
        '../../src/support/serenity/serenity-active.js': {
          isSerenityActiveForBrand: isSerenityActiveForBrandStub,
        },
      });

      return {
        controller: Mocked.default(context, loggerStub, mockEnv),
        getBrandByIdStub,
        updateBrandStub,
        getPromptStatsStub,
        resolveBrandUuidStub,
        postLlmoAlertStub,
        fakeDrsClient,
        isPayingLlmoSiteStub,
        ensurePromptSuggestionSchedulesStub,
        triggerBrandProfileAgentStub,
        isSerenityActiveForBrandStub,
      };
    }

    /** Builds a minimal valid request context for activateBrandForOrg. */
    function buildActivateRequest({
      spaceCatId = ORGANIZATION_ID,
      brandId = BRAND_UUID,
      generatePrompts = true,
      dataAccessOverride,
    } = {}) {
      return {
        ...context,
        params: { spaceCatId, brandId },
        data: { generatePrompts },
        dataAccess: dataAccessOverride || mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      };
    }

    // -------------------------------------------------------------------------
    // 1. Input validation — 400s
    // -------------------------------------------------------------------------

    it('returns 400 when spaceCatId is missing', async () => {
      const { controller } = await buildActivateController();
      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ spaceCatId: '' }),
      );
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('Organization ID required');
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const { controller } = await buildActivateController();
      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ spaceCatId: 'not-a-uuid' }),
      );
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('Organization ID must be a valid UUID');
    });

    it('returns 400 when brandId is missing', async () => {
      const { controller } = await buildActivateController();
      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ brandId: '' }),
      );
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('Brand ID required');
    });

    it('returns 400 when generatePrompts is omitted (undefined)', async () => {
      const { controller } = await buildActivateController();
      const req = buildActivateRequest();
      req.data = {}; // omit generatePrompts entirely
      const response = await controller.activateBrandForOrg(req);
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('generatePrompts is required and must be a boolean');
    });

    it('returns 400 when generatePrompts is a string', async () => {
      const { controller } = await buildActivateController();
      const req = buildActivateRequest();
      req.data = { generatePrompts: 'true' };
      const response = await controller.activateBrandForOrg(req);
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('generatePrompts is required and must be a boolean');
    });

    // -------------------------------------------------------------------------
    // 2. Not-found paths — 404
    // -------------------------------------------------------------------------

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      const { controller } = await buildActivateController();
      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(404);
      mockDataAccess.Organization.findById.resolves(organizations[0]);
    });

    it('returns 404 when getBrandById returns null', async () => {
      const { controller } = await buildActivateController({ getBrandByIdResult: null });
      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(404);
    });

    it('returns 404 (does not resurrect) when the brand is soft-deleted', async () => {
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: 'https://site1.com',
          region: ['us'],
          status: 'deleted',
          urls: [],
        },
      });
      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(404);
      expect(updateBrandStub).to.not.have.been.called;
    });

    it('short-circuits to 200 (no-op) when the brand is already active', async () => {
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-x' });
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-x' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: 'https://site1.com',
          region: ['us'],
          status: 'active',
          urls: [],
        },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        brandId: BRAND_UUID,
        status: 'active',
        baseSiteId: SITE_ID,
      });
      // No re-run: no write, no prompt-gen, no schedule.
      expect(updateBrandStub).to.not.have.been.called;
      expect(submitJobStub).to.not.have.been.called;
      expect(scheduleStub).to.not.have.been.called;
    });

    it('returns 400 for a brand in a non-pending, non-active state (promote-only)', async () => {
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: 'https://site1.com',
          region: ['us'],
          status: 'suspended',
          urls: [],
        },
      });
      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal("Cannot activate a brand in status 'suspended'");
      expect(updateBrandStub).to.not.have.been.called;
    });

    describe('serenity brands', () => {
      it('returns 409 serenityActivationRequired for a pending brand with serenity active, with no side effects', async () => {
        const isSerenityActiveForBrandStub = sinon.stub().resolves(true);
        const siteFindByIdCalls = mockDataAccess.Site.findById.callCount;
        const {
          controller,
          updateBrandStub,
          fakeDrsClient,
          postLlmoAlertStub,
          ensurePromptSuggestionSchedulesStub,
          triggerBrandProfileAgentStub,
        } = await buildActivateController({ isSerenityActiveForBrandStub });

        const req = buildActivateRequest();
        const response = await controller.activateBrandForOrg(req);

        expect(response.status).to.equal(409);
        expect(await response.json()).to.deep.equal({
          brandId: BRAND_UUID,
          status: 'pending',
          error: 'serenityActivationRequired',
          message: `Pending Serenity brands must be activated via POST /v2/orgs/${ORGANIZATION_ID}/brands/${BRAND_UUID}/serenity/activate`,
        });
        expect(isSerenityActiveForBrandStub).to.have.been.calledOnceWith(
          req,
          ORGANIZATION_ID,
          BRAND_UUID,
        );
        expect(updateBrandStub).to.not.have.been.called;
        expect(mockDataAccess.Site.findById.callCount).to.equal(siteFindByIdCalls);
        expect(fakeDrsClient.submitPromptGenerationJob).to.not.have.been.called;
        expect(fakeDrsClient.createBrandPresenceSchedule).to.not.have.been.called;
        expect(ensurePromptSuggestionSchedulesStub).to.not.have.been.called;
        expect(triggerBrandProfileAgentStub).to.not.have.been.called;
        expect(postLlmoAlertStub).to.not.have.been.called;
      });

      it('returns 409, not the site-resolution 400, for a pending serenity brand without a primary site', async () => {
        const { controller, updateBrandStub } = await buildActivateController({
          isSerenityActiveForBrandStub: sinon.stub().resolves(true),
          getBrandByIdResult: {
            id: BRAND_UUID,
            name: 'Acme',
            region: ['us'],
            status: 'pending',
            urls: [],
          },
        });
        const response = await controller.activateBrandForOrg(buildActivateRequest());
        expect(response.status).to.equal(409);
        expect((await response.json()).error).to.equal('serenityActivationRequired');
        expect(updateBrandStub).to.not.have.been.called;
      });

      it('keeps the 200 no-op for an already-active brand with serenity active', async () => {
        const isSerenityActiveForBrandStub = sinon.stub().resolves(true);
        const { controller, updateBrandStub } = await buildActivateController({
          isSerenityActiveForBrandStub,
          getBrandByIdResult: {
            id: BRAND_UUID,
            name: 'Acme',
            baseSiteId: SITE_ID,
            baseUrl: 'https://site1.com',
            region: ['us'],
            status: 'active',
            urls: [],
          },
        });
        const response = await controller.activateBrandForOrg(buildActivateRequest());
        expect(response.status).to.equal(200);
        expect(updateBrandStub).to.not.have.been.called;
        expect(isSerenityActiveForBrandStub).to.not.have.been.called;
      });

      it('keeps the 404 for a missing brand with serenity active', async () => {
        const isSerenityActiveForBrandStub = sinon.stub().resolves(true);
        const { controller } = await buildActivateController({
          isSerenityActiveForBrandStub,
          getBrandByIdResult: null,
        });
        const response = await controller.activateBrandForOrg(buildActivateRequest());
        expect(response.status).to.equal(404);
        expect(isSerenityActiveForBrandStub).to.not.have.been.called;
      });

      it('keeps the 403 for a caller without access with serenity active', async () => {
        const isSerenityActiveForBrandStub = sinon.stub().resolves(true);
        const { controller } = await buildActivateController({
          isSerenityActiveForBrandStub,
          hasAccess: async () => false,
        });
        const response = await controller.activateBrandForOrg(buildActivateRequest());
        expect(response.status).to.equal(403);
        expect(isSerenityActiveForBrandStub).to.not.have.been.called;
      });

      it('activates through the legacy path when serenity is off for the brand', async () => {
        const isSerenityActiveForBrandStub = sinon.stub().resolves(false);
        const { controller, updateBrandStub } = await buildActivateController({
          isSerenityActiveForBrandStub,
        });
        const response = await controller.activateBrandForOrg(buildActivateRequest());
        expect(response.status).to.equal(200);
        expect(isSerenityActiveForBrandStub).to.have.been.calledOnce;
        expect(updateBrandStub).to.have.been.calledOnce;
      });
    });

    // -------------------------------------------------------------------------
    // 3. Auth — 403 on membership only; activation is NOT paid-gated (LLMO-6634)
    // -------------------------------------------------------------------------

    it('returns 403 when hasAccess is false', async () => {
      const { controller } = await buildActivateController({
        hasAccess: async () => false,
      });
      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(403);
    });

    // LLMO-6634: activation performs NO entitlement check — the controller no longer
    // has any paid-gate dependency, so a brand with a valid onboarded primary site
    // activates on the org-membership check alone (only hasAccess can 403 here). This
    // guards against re-introducing an entitlement lookup on this path: an unmocked one
    // would surface here as a 500. The real free-vs-paid distinction is exercised
    // against real ORG_1 (FREE_TRIAL) / ORG_2 (no-entitlement) rows in the IT suite
    // (test/it/shared/tests/activate-brand-for-org.js). The paid gate stays on NEW-URL
    // onboarding (onboardSiteOnly), covered separately.
    it('activates a brand with no entitlement check — no paid-gate dependency remains (LLMO-6634)', async () => {
      const { controller, updateBrandStub } = await buildActivateController();
      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.status).to.equal('active');
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(updateBrandStub.firstCall.args[0].updates.status).to.equal('active');
    });

    // -------------------------------------------------------------------------
    // 4. Service unavailability — 503
    // -------------------------------------------------------------------------

    it('returns 503 when postgrestClient.from is missing', async () => {
      const { controller } = await buildActivateController();
      const brokenDataAccess = {
        ...mockDataAccess,
        services: { postgrestClient: {} }, // no `from`
      };
      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ dataAccessOverride: brokenDataAccess }),
      );
      expect(response.status).to.equal(503);
    });

    // -------------------------------------------------------------------------
    // 5. Happy path — already-sited brand, generatePrompts:true
    // -------------------------------------------------------------------------

    it('returns 200 with promptGenerationJobId and scheduleId for already-sited brand with generatePrompts:true', async () => {
      const listJobsStub = sinon.stub().resolves([]);
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-1' });
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-1' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: listJobsStub,
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: 'https://site1.com',
          region: ['us'],
          status: 'pending',
          urls: [],
        },
        updateBrandResult: { id: BRAND_UUID },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        brandId: BRAND_UUID,
        status: 'active',
        baseSiteId: SITE_ID,
        promptGenerationJobId: 'pg-1',
        scheduleId: 'sch-1',
      });

      // Single atomic write: updateBrand with status:active + baseSiteId together.
      expect(updateBrandStub).to.have.been.calledOnce;
      const updateArg = updateBrandStub.firstCall.args[0];
      expect(updateArg.updates).to.deep.include({ status: 'active', baseSiteId: SITE_ID });

      // submitPromptGenerationJob must carry source:'brand-activation', region, siteId, imsOrgId
      expect(submitJobStub).to.have.been.calledOnce;
      const submitArg = submitJobStub.firstCall.args[0];
      expect(submitArg.source).to.equal('brand-activation');
      expect(submitArg.region).to.equal('us');
      expect(submitArg.siteId).to.equal(SITE_ID);
      expect(submitArg.imsOrgId).to.equal(IMS_ORG_ID);

      // createBrandPresenceSchedule must be called with correct ids, and tier:
      // 'FREE_TRIAL' (this route has no paid gate on activation itself — LLMO-6634 —
      // so the tier must be resolved from the org's real LLMO entitlement rather than
      // hardcoded; isPayingLlmoSiteStub defaults to resolving false).
      expect(scheduleStub).to.have.been.calledOnceWith({
        siteId: SITE_ID,
        brandId: BRAND_UUID,
        orgId: ORGANIZATION_ID,
        tier: 'FREE_TRIAL',
      });
    });

    it('passes tier: PAID through to createBrandPresenceSchedule for a paying site', async () => {
      // Regression test for LLMO-7366 x LLMO-6634: activation has no paid gate, so a
      // hardcoded tier: 'PAID' would wrongly restrict a genuinely paying org, and a
      // hardcoded tier: 'FREE_TRIAL' would wrongly restrict a genuinely paying org too.
      // The tier must track the real per-org LLMO entitlement either way.
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-paid' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: sinon.stub().resolves({ job_id: 'pg-1' }),
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: 'https://site1.com',
          region: ['us'],
          status: 'pending',
          urls: [],
        },
        updateBrandResult: { id: BRAND_UUID },
        fakeDrsClient: fakeDrs,
        isPayingLlmoSiteStub: sinon.stub().resolves(true),
      });

      await controller.activateBrandForOrg(buildActivateRequest({ generatePrompts: true }));

      expect(scheduleStub).to.have.been.calledOnceWith({
        siteId: SITE_ID,
        brandId: BRAND_UUID,
        orgId: ORGANIZATION_ID,
        tier: 'PAID',
      });
    });

    // -------------------------------------------------------------------------
    // 6. Idempotency — reuse in-flight prompt-gen job
    // -------------------------------------------------------------------------

    it('reuses an in-flight RUNNING job instead of submitting a new one', async () => {
      const listJobsStub = sinon.stub().resolves([{ job_id: 'existing-1', status: 'RUNNING' }]);
      const submitJobStub = sinon.stub().resolves({ job_id: 'new-job' });
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-1' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: listJobsStub,
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID, name: 'Acme', baseSiteId: SITE_ID, baseUrl: 'https://site1.com', region: ['us'], status: 'pending', urls: [],
        },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.promptGenerationJobId).to.equal('existing-1');
      expect(submitJobStub).to.not.have.been.called;
      expect(scheduleStub).to.have.been.calledOnce;
    });

    it('reuses an in-flight QUEUED job instead of submitting a new one', async () => {
      const listJobsStub = sinon.stub().resolves([{ job_id: 'queued-1', status: 'QUEUED' }]);
      const submitJobStub = sinon.stub().resolves({ job_id: 'new-job' });
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-1' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: listJobsStub,
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID, name: 'Acme', baseSiteId: SITE_ID, baseUrl: 'https://site1.com', region: ['us'], status: 'pending', urls: [],
        },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.promptGenerationJobId).to.equal('queued-1');
      expect(submitJobStub).to.not.have.been.called;
      expect(scheduleStub).to.have.been.calledOnce;
    });

    // -------------------------------------------------------------------------
    // 7. generatePrompts:false + brand has existing prompts → schedule is created
    // -------------------------------------------------------------------------

    it('creates schedule but skips prompt-gen when generatePrompts:false and brand has prompts', async () => {
      const listJobsStub = sinon.stub().resolves([]);
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-1' });
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-2' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: listJobsStub,
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID, name: 'Acme', baseSiteId: SITE_ID, baseUrl: 'https://site1.com', region: ['us'], status: 'pending', urls: [],
        },
        getPromptStatsResult: { branded: 2, unbranded: 1, intents: {} },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: false }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.have.property('scheduleId', 'sch-2');
      expect(body).to.not.have.property('promptGenerationJobId');
      expect(listJobsStub).to.not.have.been.called;
      expect(submitJobStub).to.not.have.been.called;
      expect(scheduleStub).to.have.been.calledOnce;
    });

    // -------------------------------------------------------------------------
    // 8. generatePrompts:false + no existing prompts → no schedule
    // -------------------------------------------------------------------------

    it('skips both prompt-gen and schedule when generatePrompts:false and no prompts exist', async () => {
      const listJobsStub = sinon.stub().resolves([]);
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-1' });
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-3' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: listJobsStub,
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID, name: 'Acme', baseSiteId: SITE_ID, baseUrl: 'https://site1.com', region: ['us'], status: 'pending', urls: [],
        },
        getPromptStatsResult: { branded: 0, unbranded: 0, intents: {} },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: false }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        brandId: BRAND_UUID,
        status: 'active',
        baseSiteId: SITE_ID,
      });
      expect(submitJobStub).to.not.have.been.called;
      expect(scheduleStub).to.not.have.been.called;
    });

    // -------------------------------------------------------------------------
    // 9. Pending brand with primaryUrl that resolves to null site → 400
    // -------------------------------------------------------------------------

    it('returns 400 when brand has no baseSiteId and primary URL does not resolve to an onboarded site', async () => {
      mockDataAccess.Site.findByBaseURL = sinon.stub().resolves(null);
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: null,
          baseUrl: null,
          pendingSemrushProvisioning: { primaryUrl: 'https://site1.com' },
          region: [],
          status: 'pending',
          urls: [],
        },
      });

      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('Brand has no onboarded primary site');
      expect(updateBrandStub).to.not.have.been.called;

      delete mockDataAccess.Site.findByBaseURL;
    });

    // -------------------------------------------------------------------------
    // 10. Pending brand resolves via stash primaryUrl
    // -------------------------------------------------------------------------

    it('resolves site via pendingSemrushProvisioning.primaryUrl and activates when generatePrompts:false + no prompts', async () => {
      mockDataAccess.Site.findByBaseURL = sinon.stub().resolves(sites[0]);
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-x' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: sinon.stub().resolves({}),
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: null,
          baseUrl: null,
          pendingSemrushProvisioning: { primaryUrl: 'https://site1.com' },
          region: [],
          status: 'pending',
          urls: [],
        },
        getPromptStatsResult: { branded: 0, unbranded: 0, intents: {} },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: false }),
      );

      expect(response.status).to.equal(200);
      const updateArg = updateBrandStub.firstCall.args[0];
      expect(updateArg.updates.baseSiteId).to.equal(SITE_ID);
      expect(scheduleStub).to.not.have.been.called;

      delete mockDataAccess.Site.findByBaseURL;
    });

    // -------------------------------------------------------------------------
    // 11. Pending brand with no baseSiteId and no stash → 400 (never guesses urls[])
    // -------------------------------------------------------------------------

    it('returns 400 and does NOT fall back to brand.urls[] when no baseSiteId and no stash primaryUrl', async () => {
      const findByBaseURLStub = sinon.stub().resolves(sites[0]);
      mockDataAccess.Site.findByBaseURL = findByBaseURLStub;
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: null,
          baseUrl: null,
          pendingSemrushProvisioning: null,
          region: [],
          status: 'pending',
          urls: [{ value: 'https://site1.com', type: 'base' }],
        },
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: false }),
      );

      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('Brand has no onboarded primary site');
      // urls[] must NOT be used as an activation anchor — no site lookup, no write.
      expect(findByBaseURLStub).to.not.have.been.called;
      expect(updateBrandStub).to.not.have.been.called;

      delete mockDataAccess.Site.findByBaseURL;
    });

    // -------------------------------------------------------------------------
    // 12. updateBrand throws a base-site unique conflict → 409
    // -------------------------------------------------------------------------

    it('returns 409 when updateBrand throws a base-site unique conflict', async () => {
      const conflictError = new Error('This site is already the primary URL for another brand');
      conflictError.status = 409;
      const { controller } = await buildActivateController({
        updateBrandResult: sinon.stub().rejects(conflictError),
      });

      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(409);
    });

    // -------------------------------------------------------------------------
    // 13. updateBrand returns null (concurrent delete) → 404
    // -------------------------------------------------------------------------

    it('returns 404 when updateBrand resolves null (concurrent delete)', async () => {
      const { controller } = await buildActivateController({ updateBrandResult: null });
      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(404);
    });

    // -------------------------------------------------------------------------
    // 14. DRS not configured → 200 with no job/schedule
    // -------------------------------------------------------------------------

    it('returns 200 with no job or schedule when DRS client is not configured', async () => {
      const fakeDrs = {
        isConfigured: () => false,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: sinon.stub().resolves({ job_id: 'pg-x' }),
        createBrandPresenceSchedule: sinon.stub().resolves({ scheduleId: 'sch-x' }),
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID, name: 'Acme', baseSiteId: SITE_ID, baseUrl: 'https://site1.com', region: ['us'], status: 'pending', urls: [],
        },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        brandId: BRAND_UUID,
        status: 'active',
        baseSiteId: SITE_ID,
      });
      expect(fakeDrs.listJobs).to.not.have.been.called;
      expect(fakeDrs.submitPromptGenerationJob).to.not.have.been.called;
      expect(fakeDrs.createBrandPresenceSchedule).to.not.have.been.called;
    });

    // -------------------------------------------------------------------------
    // 15. Region absent → submitPromptGenerationJob called without region key
    // -------------------------------------------------------------------------

    it('calls submitPromptGenerationJob without region when brand.region is empty', async () => {
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-nr' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: sinon.stub().resolves({ scheduleId: 'sch-nr' }),
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: 'https://site1.com',
          region: [], // empty → region is undefined
          status: 'pending',
          urls: [],
        },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      expect(submitJobStub).to.have.been.calledOnce;
      const submitArg = submitJobStub.firstCall.args[0];
      expect(submitArg).to.not.have.property('region');
    });

    it('tolerates listJobs returning undefined and a non-array region (defensive fallbacks)', async () => {
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-def' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves(undefined), // → (inFlight || []) fallback
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: sinon.stub().resolves({ scheduleId: 'sch-def' }),
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: 'https://site1.com',
          region: null, // non-array → region resolves to undefined
          status: 'pending',
          urls: [],
        },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.promptGenerationJobId).to.equal('pg-def');
      expect(submitJobStub).to.have.been.calledOnce;
      // non-array region → no region key on the prompt-gen payload
      expect(submitJobStub.firstCall.args[0]).to.not.have.property('region');
    });

    // -------------------------------------------------------------------------
    // 16. baseSiteId set but baseUrl missing → re-look up the site for the URL (#7)
    // -------------------------------------------------------------------------

    it('re-looks up the site for baseUrl when baseSiteId is set but baseUrl is missing', async () => {
      mockDataAccess.Site.findById = sinon.stub().resolves(sites[0]);
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-rl' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: sinon.stub().resolves({ scheduleId: 'sch-rl' }),
      };
      const { controller } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: null, // base_site embed didn't carry a URL
          region: ['us'],
          status: 'pending',
          urls: [],
        },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      expect(mockDataAccess.Site.findById).to.have.been.calledWith(SITE_ID);
      // prompt-gen must use the re-looked-up base URL, never an empty string
      expect(submitJobStub).to.have.been.calledOnce;
      expect(submitJobStub.firstCall.args[0].baseUrl).to.equal(sites[0].getBaseURL());

      mockDataAccess.Site.findById = sinon.stub().resolves(sites[0]);
    });

    it('returns 400 when baseSiteId is set but the site cannot be re-looked up', async () => {
      mockDataAccess.Site.findById = sinon.stub().resolves(null);
      const { controller, updateBrandStub } = await buildActivateController({
        getBrandByIdResult: {
          id: BRAND_UUID,
          name: 'Acme',
          baseSiteId: SITE_ID,
          baseUrl: null,
          region: ['us'],
          status: 'pending',
          urls: [],
        },
      });

      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(400);
      const body = await response.json();
      expect(body.message).to.equal('Brand has no onboarded primary site');
      expect(updateBrandStub).to.not.have.been.called;

      mockDataAccess.Site.findById = sinon.stub().resolves(sites[0]);
    });

    // -------------------------------------------------------------------------
    // 17. DRS side-effect failure is non-fatal — 200 + ops alert carrying the
    //     real error (the client never sees the upstream detail) (#4, #5)
    // -------------------------------------------------------------------------

    it('returns 200 (brand active) and alerts ops with the error when prompt-gen fails', async () => {
      const drsError = new Error('DRS POST /jobs failed: 500 - upstream boom');
      const submitJobStub = sinon.stub().rejects(drsError);
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-x' });
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller, updateBrandStub, postLlmoAlertStub } = await buildActivateController({
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      // The brand IS active — a DRS failure must not fail the request.
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body).to.deep.equal({
        brandId: BRAND_UUID,
        status: 'active',
        baseSiteId: SITE_ID,
      });
      expect(updateBrandStub).to.have.been.calledOnce;
      expect(scheduleStub).to.not.have.been.called; // short-circuited by the throw
      // The client body carries no upstream detail; the real error goes to ops.
      const warnCall = postLlmoAlertStub.getCalls().find(
        (c) => typeof c.args[0] === 'string' && c.args[0].includes(':warning:'),
      );
      expect(warnCall, 'a :warning: alert should be posted').to.exist;
      expect(warnCall.args[0]).to.include('DRS POST /jobs failed: 500 - upstream boom');
    });

    it('returns 200 with the prompt-gen job id when only the schedule fails', async () => {
      const submitJobStub = sinon.stub().resolves({ job_id: 'pg-ok' });
      const scheduleStub = sinon.stub().rejects(new Error('schedule service down'));
      const fakeDrs = {
        isConfigured: () => true,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: submitJobStub,
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller, postLlmoAlertStub } = await buildActivateController({
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      // prompt-gen succeeded before the schedule threw → its id is still returned
      expect(body).to.deep.equal({
        brandId: BRAND_UUID,
        status: 'active',
        baseSiteId: SITE_ID,
        promptGenerationJobId: 'pg-ok',
      });
      const warnCall = postLlmoAlertStub.getCalls().find(
        (c) => typeof c.args[0] === 'string' && c.args[0].includes(':warning:'),
      );
      expect(warnCall, 'a :warning: alert should be posted').to.exist;
    });

    it('skips the getPromptStats DB roundtrip when DRS is unavailable (generatePrompts:false)', async () => {
      const scheduleStub = sinon.stub().resolves({ scheduleId: 'sch-x' });
      const fakeDrs = {
        isConfigured: () => false,
        listJobs: sinon.stub().resolves([]),
        submitPromptGenerationJob: sinon.stub().resolves({}),
        createBrandPresenceSchedule: scheduleStub,
      };
      const { controller, getPromptStatsStub } = await buildActivateController({
        getPromptStatsResult: { branded: 5, unbranded: 5, intents: {} },
        fakeDrsClient: fakeDrs,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: false }),
      );

      expect(response.status).to.equal(200);
      // DRS is down → no schedule could be created, so don't bother computing stats.
      expect(getPromptStatsStub).to.not.have.been.called;
      expect(scheduleStub).to.not.have.been.called;
    });

    it('still returns 200 when the activation alert itself throws', async () => {
      const { controller, postLlmoAlertStub } = await buildActivateController();
      postLlmoAlertStub.rejects(new Error('slack boom'));

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.status).to.equal('active');
    });

    it('preserves the error status when the failure-path alert itself throws', async () => {
      // updateBrand fails (409); the outer catch's alert then also throws. The alert
      // failure must not mask the 409 with an unhandled-rejection 500.
      const conflictError = new Error('This site is already the primary URL for another brand');
      conflictError.status = 409;
      const { controller, postLlmoAlertStub } = await buildActivateController({
        updateBrandResult: sinon.stub().rejects(conflictError),
      });
      postLlmoAlertStub.rejects(new Error('slack boom'));

      const response = await controller.activateBrandForOrg(buildActivateRequest());
      expect(response.status).to.equal(409);
    });

    // -------------------------------------------------------------------------
    // Recurring prompt-suggestion provisioning (Path C wiring) — the gap that
    // left brands added to an existing org via activate with no auto-generated
    // prompt strategies. Mirrors onboarding's activateBrandAndGeneratePrompts.
    // -------------------------------------------------------------------------

    it('provisions recurring prompt-suggestion pipelines on activation', async () => {
      const {
        controller, ensurePromptSuggestionSchedulesStub, isPayingLlmoSiteStub,
      } = await buildActivateController({
        ensurePromptSuggestionSchedulesStub: sinon.stub().resolves({
          results: [
            { providerId: 'prompt_generation_semrush', status: 'submitted' },
            { providerId: 'prompt_generation_agentic_traffic', status: 'submitted' },
            { providerId: 'prompt_generation_synthetic_personas', status: 'submitted' },
          ],
          allSucceeded: true,
        }),
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      expect(isPayingLlmoSiteStub).to.have.been.calledOnce;
      expect(isPayingLlmoSiteStub.firstCall.args[2]).to.deep.equal({ throwOnError: true });
      expect(ensurePromptSuggestionSchedulesStub).to.have.been.calledOnce;
      const args = ensurePromptSuggestionSchedulesStub.firstCall.args[0];
      expect(args.siteId).to.equal(SITE_ID);
      expect(args.brandId).to.equal(BRAND_UUID);
      expect(args.isPaying).to.equal(false);
      expect(args.drsClient).to.exist;
      expect(args.site.getId()).to.equal(SITE_ID);
      expect(args.context.dataAccess).to.exist;
      expect(args.context.log).to.exist;
      const body = await response.json();
      expect(body.promptSuggestionSchedules).to.have.lengthOf(3);
    });

    it('provisions prompt-suggestion pipelines even when generatePrompts is false', async () => {
      // Unconditional: every active brand is monitored, unlike the one-shot
      // base_url job which is generatePrompts-gated.
      const { controller, ensurePromptSuggestionSchedulesStub } = await buildActivateController();

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: false }),
      );

      expect(response.status).to.equal(200);
      expect(ensurePromptSuggestionSchedulesStub).to.have.been.calledOnce;
    });

    it('passes isPaying=true through for a paying site (recurring schedules)', async () => {
      const { controller, ensurePromptSuggestionSchedulesStub } = await buildActivateController({
        isPayingLlmoSiteStub: sinon.stub().resolves(true),
      });

      await controller.activateBrandForOrg(buildActivateRequest({ generatePrompts: true }));

      expect(ensurePromptSuggestionSchedulesStub.firstCall.args[0].isPaying).to.equal(true);
    });

    it('reports tier lookup failures as retryable without making schedule calls', async () => {
      const tierRead = sinon.stub().rejects(new Error('temporary tier outage'));
      const {
        controller, ensurePromptSuggestionSchedulesStub, fakeDrsClient,
        triggerBrandProfileAgentStub, postLlmoAlertStub,
      } = await buildActivateController({
        isPayingLlmoSiteStub: tierRead,
      });
      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );
      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.brandPresenceScheduleError).to.equal('llmo_tier_lookup_failed');
      expect(body).not.to.have.property('scheduleId');
      expect(fakeDrsClient.submitPromptGenerationJob).to.have.been.calledOnce;
      expect(fakeDrsClient.submitPromptGenerationJob).to.have.been.calledBefore(tierRead);
      const acceptedJob = await fakeDrsClient.submitPromptGenerationJob.firstCall.returnValue;
      expect(body.promptGenerationJobId).to.equal(acceptedJob.job_id);
      expect(body.promptSuggestionSchedules).to.have.length(3);
      body.promptSuggestionSchedules.forEach((r) => {
        expect(r).to.include({
          status: 'failed',
          code: 'llmo_tier_lookup_failed',
          upstreamStatus: 503,
          retryable: true,
          executionUncertain: false,
        });
      });
      expect(ensurePromptSuggestionSchedulesStub).not.to.have.been.called;
      expect(fakeDrsClient.createBrandPresenceSchedule).not.to.have.been.called;
      expect(triggerBrandProfileAgentStub).to.have.been.calledOnce;
      expect(postLlmoAlertStub).to.have.been.calledOnce;
      const alert = postLlmoAlertStub.firstCall.args[0];
      expect(alert).to.include('temporary tier outage');
      expect(alert).to.include('brand-presence scheduling skipped');
      expect(alert).to.include('service-owner recovery');
      expect(alert).to.include('/prompt-suggestion-schedules');
      expect(alert).to.include('Do not retry activation');
      expect(loggerStub.error).to.have.been.calledOnce;
      expect(loggerStub.error).not.to.have.been.calledWithMatch('isPaying=false');
    });

    [true, false].forEach((isPaying) => {
      it(`labels deterministic pre-submit blocks as policy for isPaying=${isPaying}`, async () => {
        const { controller, postLlmoAlertStub } = await buildActivateController({
          isPayingLlmoSiteStub: sinon.stub().resolves(isPaying),
          ensurePromptSuggestionSchedulesStub: sinon.stub().resolves({
            results: [{
              providerId: 'prompt_generation_semrush',
              status: 'failed',
              code: 'brand_target_consumer_unsupported',
              executionUncertain: false,
            }],
            allSucceeded: false,
          }),
        });
        await controller.activateBrandForOrg(buildActivateRequest({ generatePrompts: false }));
        expect(loggerStub.error).not.to.have.been.calledWithMatch('pipelines failed to provision');
        expect(loggerStub.warn).to.have.been.calledWithMatch('prompt-suggestion provisioning blocked');
        expect(postLlmoAlertStub.firstCall.args[0]).to.include(':warning:');
        expect(postLlmoAlertStub.firstCall.args[0]).to.include('brand_target_consumer_unsupported');
        expect(postLlmoAlertStub.firstCall.args[0]).to.include('blocked by policy');
        expect(postLlmoAlertStub.firstCall.args[0]).not.to.include('prompt-gen/schedule failed');
        expect(postLlmoAlertStub.firstCall.args[0]).not.to.include(':white_check_mark:');
      });
    });

    ['failed', 'partial', 'trigger-failed'].forEach((status) => {
      it(`keeps activation 200 and warns on ${status} prompt-suggestion outcomes`, async () => {
        const triggeredJobs = status === 'partial' ? [{ job_id: 'accepted-prompt-job' }] : [];
        const results = [{ providerId: 'prompt_generation_semrush', status, triggeredJobs }];
        const { controller, postLlmoAlertStub } = await buildActivateController({
          ensurePromptSuggestionSchedulesStub: sinon.stub().resolves({
            results,
            allSucceeded: false,
          }),
        });

        const response = await controller.activateBrandForOrg(
          buildActivateRequest({ generatePrompts: true }),
        );

        expect(response.status).to.equal(200);
        const body = await response.json();
        expect(body.status).to.equal('active');
        expect(body.promptSuggestionSchedules).to.deep.equal(results);
        expect(loggerStub.error).to.have.been.calledWith(
          sinon.match('one or more prompt-suggestion pipelines failed to provision'),
        );
        expect(postLlmoAlertStub.firstCall.args[0]).to.include(':warning:');
        expect(postLlmoAlertStub.firstCall.args[0]).to.include(`prompt_generation_semrush:${status}`);
        expect(postLlmoAlertStub.firstCall.args[0]).to.include('prompt-gen/schedule failed');
        expect(postLlmoAlertStub.firstCall.args[0]).not.to.include('blocked by policy');
      });
    });

    // -------------------------------------------------------------------------
    // Brand-profile agent ("Brandaid") trigger — closes the gap where a brand
    // added via activate had no brand profile, hard-failing Semrush/Synthetic
    // prompt-gen. (#3014)
    // -------------------------------------------------------------------------

    it('triggers the brand-profile agent on activation', async () => {
      const { controller, triggerBrandProfileAgentStub } = await buildActivateController({
        triggerBrandProfileAgentStub: sinon.stub().resolves('brand-profile-site-123-brand-activation-abc'),
      });

      const request = buildActivateRequest({ generatePrompts: true });
      const response = await controller.activateBrandForOrg(request);

      expect(response.status).to.equal(200);
      expect(triggerBrandProfileAgentStub).to.have.been.calledOnce;
      const args = triggerBrandProfileAgentStub.firstCall.args[0];
      expect(args.site).to.exist;
      expect(args.brandId).to.equal(request.params.brandId);
      expect(args.reason).to.equal('brand-activation');
      const body = await response.json();
      expect(body.brandProfileExecutionName).to.equal('brand-profile-site-123-brand-activation-abc');
    });

    it('triggers brand-profile even when generatePrompts is false', async () => {
      const { controller, triggerBrandProfileAgentStub } = await buildActivateController({
        triggerBrandProfileAgentStub: sinon.stub().resolves('exec-1'),
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: false }),
      );

      expect(response.status).to.equal(200);
      expect(triggerBrandProfileAgentStub).to.have.been.calledOnce;
    });

    it('keeps activation a 200 (and still provisions schedules) when the brand-profile trigger throws', async () => {
      const ensureStub = sinon.stub().resolves({ results: [], allSucceeded: true });
      const { controller } = await buildActivateController({
        triggerBrandProfileAgentStub: sinon.stub().rejects(new Error('sfn boom')),
        ensurePromptSuggestionSchedulesStub: ensureStub,
      });

      const response = await controller.activateBrandForOrg(
        buildActivateRequest({ generatePrompts: true }),
      );

      expect(response.status).to.equal(200);
      const body = await response.json();
      expect(body.status).to.equal('active');
      // Its own try/catch means the throw doesn't skip prompt-suggestion provisioning.
      expect(ensureStub).to.have.been.calledOnce;
    });
  });

  describe('deleteBrandForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          not: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: { id: BRAND_UUID }, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 204 when brand is deleted', async () => {
      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(204);
    });

    it('returns 400 when params is undefined', async () => {
      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: undefined,
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when brand not found during resolve', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('F11: cancels the attempt on BOTH sides of the delete (order: cancel, delete, cancel)', async () => {
      const writes = [];
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => {
          const q = { payload: null };
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            not: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            limit: sandbox.stub().returnsThis(),
            ilike: sandbox.stub().returnsThis(),
            update: sandbox.stub().callsFake((payload) => {
              q.payload = payload;
              return chain;
            }),
            maybeSingle: sandbox.stub().callsFake(async () => {
              if (q.payload) {
                writes.push(q.payload);
              }
              return { data: { id: BRAND_UUID }, error: null };
            }),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(204);
      expect(writes).to.have.length(3);
      expect(writes[0]).to.include({ semrush_provisioning_status: 'failed' });
      expect(writes[0].semrush_provisioning_error).to.match(/deleted or deactivated/);
      expect(writes[1]).to.include({ status: 'deleted' });
      expect(writes[2]).to.include({ semrush_provisioning_status: 'failed' });
      expect(writes[2].semrush_provisioning_error).to.match(/deleted or deactivated/);
    });

    it('F11: a failed delete (throws) still leaves the pre-delete cancel done, no post-cancel, 500', async () => {
      const writes = [];
      let call = 0;
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => {
          const q = { payload: null };
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            not: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            limit: sandbox.stub().returnsThis(),
            ilike: sandbox.stub().returnsThis(),
            update: sandbox.stub().callsFake((payload) => {
              q.payload = payload;
              return chain;
            }),
            maybeSingle: sandbox.stub().callsFake(async () => {
              call += 1;
              if (q.payload) {
                writes.push(q.payload);
              }
              return call === 4
                ? { data: null, error: { message: 'delete boom' } }
                : { data: { id: BRAND_UUID }, error: null };
            }),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(500);
      expect(writes.map((w) => w.status || w.semrush_provisioning_status))
        .to.deep.equal(['failed', 'deleted']);
    });

    it('F11/R1-F3b: each cancel is retried up to 3 times; exhaustion is alerted and the delete still succeeds', async () => {
      const warnStub = sandbox.stub();
      const errorStub = sandbox.stub();
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => {
          const q = { payload: null };
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            not: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            limit: sandbox.stub().returnsThis(),
            ilike: sandbox.stub().returnsThis(),
            update: sandbox.stub().callsFake((payload) => {
              q.payload = payload;
              return chain;
            }),
            maybeSingle: sandbox.stub().callsFake(async () => (
              q.payload?.semrush_provisioning_status === 'failed'
                ? { data: null, error: { message: 'cancel boom' } }
                : { data: { id: BRAND_UUID }, error: null })),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(
        context,
        { ...loggerStub, warn: warnStub, error: errorStub },
        mockEnv,
      );

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(204);
      // two sides x (2 intermediate warns) and one exhaustion error each
      expect(warnStub).to.have.callCount(4);
      expect(errorStub).to.have.been.calledTwice;
      expect(errorStub.firstCall.args[0]).to.match(/^SEMRUSH_PROVISIONING_CANCEL_FAILED:/);
    });

    it('R2-F3: a cancel that fails once then succeeds still gives 204', async () => {
      const warnStub = sandbox.stub();
      let cancelTries = 0;
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => {
          const q = { payload: null };
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            not: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            limit: sandbox.stub().returnsThis(),
            ilike: sandbox.stub().returnsThis(),
            update: sandbox.stub().callsFake((payload) => {
              q.payload = payload;
              return chain;
            }),
            maybeSingle: sandbox.stub().callsFake(async () => {
              if (q.payload?.semrush_provisioning_status === 'failed') {
                cancelTries += 1;
                if (cancelTries === 1) {
                  return { data: null, error: { message: 'cancel boom' } };
                }
              }
              return { data: { id: BRAND_UUID }, error: null };
            }),
          };
          return chain;
        }),
      };
      brandsController = BrandsController(
        context,
        { ...loggerStub, warn: warnStub },
        mockEnv,
      );

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(204);
      expect(warnStub).to.have.been.calledOnce;
    });

    it('returns 404 when deleteBrand returns false (pre-cancel ran, post-cancel never does)', async () => {
      const maybeSingleStub = sandbox.stub();
      // 1: resolveBrandUuid, 2: pre-delete cancel, 3: deleteBrand read -> not found
      maybeSingleStub.onCall(0).resolves({ data: { id: BRAND_UUID }, error: null });
      maybeSingleStub.onCall(1).resolves({ data: { id: BRAND_UUID }, error: null });
      maybeSingleStub.onCall(2).resolves({ data: null, error: null });
      maybeSingleStub.onCall(3).throws(new Error('post-cancel must not run'));

      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          limit: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: maybeSingleStub,
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.deleteBrandForOrg({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB connection lost')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.deleteBrandForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });
  });

  describe('transitionBrandStatusForOrg', () => {
    const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';

    beforeEach(() => {
      mockDataAccess.services.postgrestClient = stubBindingRpc({
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          in: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({
            data: {
              id: BRAND_UUID,
              name: 'Express',
              status: 'pending',
              origin: 'human',
              updated_at: '2026-01-02T00:00:00Z',
              updated_by: 'user@test.com',
              brand_aliases: [],
              brand_social_accounts: [],
              brand_earned_sources: [],
              competitors: [],
              brand_sites: [],
            },
            error: null,
          }),
        })),
      });
      brandsController = BrandsController(context, loggerStub, mockEnv);
    });

    it('returns 200 and transitions status via the explicit path (LLMO-5587)', async () => {
      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(200);
    });

    const recordingClient = (writes) => {
      const client = {
        from: sandbox.stub().callsFake(() => {
          const q = { payload: null };
          const chain = {
            select: sandbox.stub().returnsThis(),
            eq: sandbox.stub().returnsThis(),
            neq: sandbox.stub().returnsThis(),
            in: sandbox.stub().returnsThis(),
            is: sandbox.stub().returnsThis(),
            or: sandbox.stub().returnsThis(),
            order: sandbox.stub().returnsThis(),
            limit: sandbox.stub().returnsThis(),
            ilike: sandbox.stub().returnsThis(),
            update: sandbox.stub().callsFake((payload) => {
              q.payload = payload;
              return chain;
            }),
            maybeSingle: sandbox.stub().callsFake(async () => {
              if (q.payload) {
                writes.push(q.payload);
              }
              return {
                data: {
                  id: BRAND_UUID,
                  name: 'Express',
                  status: q.payload?.status || 'pending',
                  origin: 'human',
                  updated_at: '2026-01-02T00:00:00Z',
                  updated_by: 'user@test.com',
                  brand_aliases: [],
                  brand_social_accounts: [],
                  brand_earned_sources: [],
                  competitors: [],
                  brand_sites: [],
                },
                error: null,
              };
            }),
          };
          return chain;
        }),
      };
      client.rpc = sandbox.stub().callsFake((name, params) => {
        expect(name).to.equal('wrpc_write_brand_primary_binding');
        writes.push({ status: params.p_status });
        return client.from('brands');
      });
      return client;
    };

    it('F3: a demotion to pending cancels the in-flight attempt BEFORE the status write', async () => {
      const writes = [];
      mockDataAccess.services.postgrestClient = recordingClient(writes);
      brandsController = BrandsController(context, loggerStub, mockEnv);
      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(200);
      const idxCancel = writes.findIndex((w) => w.semrush_provisioning_status === 'failed');
      const idxStatus = writes.findIndex((w) => w.status === 'pending');
      expect(idxCancel, 'cancel write').to.be.at.least(0);
      expect(idxStatus, 'status write').to.be.at.least(0);
      expect(idxCancel).to.be.below(idxStatus);
    });

    it('F3: a promotion to active does not cancel any attempt', async () => {
      const writes = [];
      mockDataAccess.services.postgrestClient = recordingClient(writes);
      brandsController = BrandsController(context, loggerStub, mockEnv);
      await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'active' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      });
      expect(writes.some((w) => w.semrush_provisioning_status === 'failed')).to.equal(false);
    });

    [undefined, 'deleted', 'Active', 'invalid', null, '', false, 0, [], {}].forEach((status) => {
      it(`rejects ${JSON.stringify(status)} status before organization or storage reads`, async () => {
        const response = await brandsController.transitionBrandStatusForOrg({
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: status === undefined ? {} : { status },
          dataAccess: mockDataAccess,
        });
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal("status must be one of 'active' or 'pending'");
        expect(mockDataAccess.Organization.findById).to.not.have.been.called;
        expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
      });
    });

    it('returns 400 when organization ID is missing', async () => {
      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when spaceCatId is not a valid UUID', async () => {
      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 400 when brandId is missing', async () => {
      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(400);
    });

    it('returns 404 when organization is not found', async () => {
      mockDataAccess.Organization.findById.resolves(null);
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 503 when postgrestClient is unavailable', async () => {
      mockDataAccess.services.postgrestClient = null;
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(503);
    });

    it('returns 404 when brand not found during resolve', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: sandbox.stub().resolves({ data: null, error: null }),
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(404);
    });

    it('returns 404 when the brand is soft-deleted (no resurrection via status transition)', async () => {
      const maybeSingleStub = sandbox.stub();
      // resolveBrandUuid succeeds...
      maybeSingleStub.onFirstCall().resolves({ data: { id: BRAND_UUID }, error: null });
      // LLMO-7284 pre-transition read (status→active): the soft-deleted brand is
      // excluded by .neq('status','deleted'), so it reads back as null and the
      // duplicate-active check is skipped.
      maybeSingleStub.onSecondCall().resolves({ data: null, error: null });
      // ...then the status update is filtered out by .neq('status','deleted') → no row.
      maybeSingleStub.onThirdCall().resolves({ data: null, error: null });

      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          limit: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: maybeSingleStub,
        })),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'active' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(404);
    });

    it('returns 403 when user lacks access', async () => {
      const authContextUser = {
        attributes: {
          authInfo: new AuthInfo()
            .withType('jwt')
            .withScopes([{ name: 'user' }])
            .withProfile({ is_admin: false })
            .withAuthenticated(true),
        },
      };
      const unauthorizedController = BrandsController({
        dataAccess: mockDataAccess,
        pathInfo: { headers: { 'x-product': 'llmo' } },
        ...authContextUser,
      }, loggerStub, mockEnv);

      const response = await unauthorizedController.transitionBrandStatusForOrg({
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(403);
    });

    it('returns 400 when activating a brand without a base site (chk_active_brand_has_site_id, lifted from #2504)', async () => {
      const maybeSingleStub = sandbox.stub();
      // resolveBrandUuid resolves the UUID...
      maybeSingleStub.onFirstCall().resolves({ data: { id: BRAND_UUID }, error: null });
      // LLMO-7284 pre-transition read (status→active): a pending brand with a
      // unique name, so the duplicate-active check passes and the write proceeds.
      maybeSingleStub.onSecondCall().resolves({
        data: {
          id: BRAND_UUID, name: 'Test Brand', status: 'pending', updated_at: '2026-01-02T00:00:00Z',
        },
        error: null,
      });
      // ...then setBrandStatus hits the DB constraint on the update.
      maybeSingleStub.onThirdCall().resolves({
        data: null,
        error: {
          code: '23514',
          message: 'new row violates check constraint "chk_active_brand_has_site_id"',
        },
      });

      mockDataAccess.services.postgrestClient = stubBindingRpc({
        from: sandbox.stub().callsFake(() => ({
          select: sandbox.stub().returnsThis(),
          eq: sandbox.stub().returnsThis(),
          neq: sandbox.stub().returnsThis(),
          order: sandbox.stub().returnsThis(),
          limit: sandbox.stub().returnsThis(),
          update: sandbox.stub().returnsThis(),
          ilike: sandbox.stub().returnsThis(),
          maybeSingle: maybeSingleStub,
        })),
      });
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'active' },
        dataAccess: mockDataAccess,
        attributes: { authInfo: { profile: { email: 'user@test.com' } } },
      });
      expect(response.status).to.equal(400);
    });

    it('returns 500 when storage throws', async () => {
      mockDataAccess.services.postgrestClient = {
        from: sandbox.stub().throws(new Error('DB connection lost')),
      };
      brandsController = BrandsController(context, loggerStub, mockEnv);

      const response = await brandsController.transitionBrandStatusForOrg({
        ...context,
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        data: { status: 'pending' },
        dataAccess: mockDataAccess,
      });
      expect(response.status).to.equal(500);
    });

    describe('serenity brands', () => {
      let isSerenityActiveForBrandStub;
      let getBrandByIdStub;
      let setBrandStatusStub;
      let resolveBrandUuidStub;

      async function buildStatusController() {
        const Mocked = await esmock('../../src/controllers/brands.js', {
          '../../src/support/prompts-storage.js': { resolveBrandUuid: resolveBrandUuidStub },
          '../../src/support/brands-storage.js': {
            getBrandById: getBrandByIdStub,
            setBrandStatus: setBrandStatusStub,
            readSerenityFlagScopes: sandbox.stub().resolves({ orgRow: null, brandRows: new Map() }),
          },
          '../../src/support/serenity/serenity-active.js': { isSerenityActiveForBrand: isSerenityActiveForBrandStub },
        });
        return Mocked.default(context, loggerStub, mockEnv);
      }

      function buildStatusRequest(status) {
        return {
          ...context,
          params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
          data: { status },
          dataAccess: mockDataAccess,
          attributes: { authInfo: { profile: { email: 'user@test.com' } } },
        };
      }

      beforeEach(() => {
        isSerenityActiveForBrandStub = sandbox.stub().resolves(true);
        getBrandByIdStub = sandbox.stub().resolves({ id: BRAND_UUID, status: 'pending' });
        resolveBrandUuidStub = sandbox.stub().resolves(BRAND_UUID);
        setBrandStatusStub = sandbox.stub()
          .callsFake(async ({ status }) => ({ id: BRAND_UUID, status }));
      });

      it('returns 409 serenityActivationRequired when promoting a pending brand with serenity active, without writing', async () => {
        const controller = await buildStatusController();
        const req = buildStatusRequest('active');
        const response = await controller.transitionBrandStatusForOrg(req);

        expect(response.status).to.equal(409);
        expect(await response.json()).to.deep.equal({
          brandId: BRAND_UUID,
          status: 'pending',
          error: 'serenityActivationRequired',
          message: `Pending Serenity brands must be activated via POST /v2/orgs/${ORGANIZATION_ID}/brands/${BRAND_UUID}/serenity/activate`,
        });
        expect(isSerenityActiveForBrandStub)
          .to.have.been.calledOnceWith(req, ORGANIZATION_ID, BRAND_UUID);
        expect(getBrandByIdStub).to.have.been.calledOnceWith(ORGANIZATION_ID, BRAND_UUID);
        expect(setBrandStatusStub).to.not.have.been.called;
      });

      it('keeps the 200 for an already-active brand with serenity active', async () => {
        getBrandByIdStub.resolves({ id: BRAND_UUID, status: 'active' });
        const controller = await buildStatusController();
        const response = await controller.transitionBrandStatusForOrg(buildStatusRequest('active'));
        expect(response.status).to.equal(200);
        expect(setBrandStatusStub).to.have.been.calledOnce;
      });

      it('keeps the 404 for a brand that disappears before the status read', async () => {
        getBrandByIdStub.resolves(null);
        setBrandStatusStub.resolves(null);
        const controller = await buildStatusController();
        const response = await controller.transitionBrandStatusForOrg(buildStatusRequest('active'));
        expect(response.status).to.equal(404);
      });

      it('keeps the 404 for an unresolvable brand without reading the flag', async () => {
        resolveBrandUuidStub.resolves(null);
        const controller = await buildStatusController();
        const response = await controller.transitionBrandStatusForOrg(buildStatusRequest('active'));
        expect(response.status).to.equal(404);
        expect(isSerenityActiveForBrandStub).to.not.have.been.called;
      });

      it('allows demoting a brand to pending with serenity active, without the status read', async () => {
        const controller = await buildStatusController();
        const response = await controller.transitionBrandStatusForOrg(buildStatusRequest('pending'));
        expect(response.status).to.equal(200);
        expect(isSerenityActiveForBrandStub).to.not.have.been.called;
        expect(getBrandByIdStub).to.not.have.been.called;
        expect(setBrandStatusStub).to.have.been.calledOnce;
      });

      it('promotes a pending brand through the legacy path when serenity is off, without the status read', async () => {
        isSerenityActiveForBrandStub.resolves(false);
        const controller = await buildStatusController();
        const response = await controller.transitionBrandStatusForOrg(buildStatusRequest('active'));
        expect(response.status).to.equal(200);
        expect(getBrandByIdStub).to.not.have.been.called;
        expect(setBrandStatusStub).to.have.been.calledOnce;
      });
    });
  });
});

describe('Brands Controller — region removal consistency guard (LLMO-5645)', () => {
  const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
  const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
  const loggerStub = {
    info: stub(), error: stub(), warn: stub(), debug: stub(),
  };
  const mockEnv = { BRAND_IMS_HOST: 'https://ims-na1.adobelogin.com' };

  function buildContext() {
    return {
      dataAccess: {
        Organization: { findById: stub().resolves({ getId: () => ORG_ID }) },
        services: { postgrestClient: { from: () => ({}) } },
      },
      attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
    };
  }

  async function mountController({
    blocking = {}, oldRegion = ['US', 'DE'], updateBrand, binding = null,
  } = {}) {
    const findStub = stub().resolves(blocking);
    const updateStub = updateBrand || stub().resolves({ id: BRAND_UUID, region: ['US'] });
    const scopesStub = stub().resolves({ orgRow: null, brandRows: new Map() });
    const Mocked = await esmock('../../src/controllers/brands.js', {
      '../../src/support/prompts-storage.js': {
        resolveBrandUuid: stub().resolves(BRAND_UUID),
        findPromptsBlockingRegionRemoval: findStub,
      },
      '../../src/support/brands-storage.js': {
        getBrandById: stub().resolves({
          id: BRAND_UUID, region: oldRegion, semrushSubWorkspaceId: binding,
        }),
        updateBrand: updateStub,
        getBrandAliases: stub().resolves([]),
        // The handler resolves the serenity rollout rows for the response payload.
        // Irrelevant to the region guard, but the real one would query the stub
        // client here.
        readSerenityFlagScopes: scopesStub,
      },
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({
            hasAccess: async () => true,
            hasAdminAccess: () => true,
            hasOrgCapability: async () => ({ allowed: true, reason: 'admin', capability: '' }),
          }),
        },
      },
    });
    return {
      Mocked, findStub, updateStub, scopesStub,
    };
  }

  it('reads the serenity rollout rows BEFORE the write, so a flag-read fault cannot 500 a committed edit', async () => {
    // Load-bearing ordering. updateBrand commits the row and its child syncs, and
    // the Semrush re-sync that follows deliberately absorbs its own failures so a
    // persisted edit is never reported as a 500. Resolving these rows afterwards
    // would reintroduce exactly that: a throw between the commit and the response,
    // which also skips the re-sync.
    const { Mocked, updateStub, scopesStub } = await mountController({ blocking: {} });
    const ctx = buildContext();
    const controller = Mocked(ctx, loggerStub, mockEnv);

    const response = await controller.updateBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
      data: { region: ['US'] },
    });

    expect(response.status).to.equal(200);
    expect(scopesStub.calledBefore(updateStub)).to.be.true;
  });

  it('allows the region change and updates the brand when no prompt blocks removal', async () => {
    const { Mocked, findStub, updateStub } = await mountController({ blocking: {} });
    const ctx = buildContext();
    const controller = Mocked(ctx, loggerStub, mockEnv);

    const response = await controller.updateBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
      data: { region: ['US'] },
    });

    expect(response.status).to.equal(200);
    expect(findStub).to.have.been.calledOnce;
    const arg = findStub.firstCall.args[0];
    expect(arg.oldRegions).to.deep.equal(['US', 'DE']);
    expect(arg.newRegions).to.deep.equal(['US']);
    expect(updateStub).to.have.been.calledOnce;
  });

  it('rejects with 400 and does NOT update when prompts still use a removed region', async () => {
    const { Mocked, updateStub } = await mountController({ blocking: { de: 3, fr: 1 } });
    const ctx = buildContext();
    const controller = Mocked(ctx, loggerStub, mockEnv);

    const response = await controller.updateBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
      data: { region: ['US'] },
    });

    expect(response.status).to.equal(400);
    const body = await response.json();
    expect(body.message).to.contain('DE (3 prompts)');
    expect(body.message).to.contain('FR (1 prompt)');
    expect(body.message).to.contain('Reassign or delete those prompts first');
    // The brand must not be mutated when the guard rejects.
    expect(updateStub).to.not.have.been.called;
  });

  it('does not run the guard when the update carries no region change', async () => {
    const { Mocked, findStub, updateStub } = await mountController();
    const ctx = buildContext();
    const controller = Mocked(ctx, loggerStub, mockEnv);

    const response = await controller.updateBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
      data: { name: 'Renamed Brand' },
    });

    expect(response.status).to.equal(200);
    expect(findStub).to.not.have.been.called;
    expect(updateStub).to.have.been.calledOnce;
  });

  for (const binding of ['workspace', '']) {
    it(`guards a scoped region removal for binding ${JSON.stringify(binding)}`, async () => {
      const { Mocked, findStub, updateStub } = await mountController({
        binding, blocking: { de: 1 },
      });
      const ctx = buildContext();
      const controller = Mocked(ctx, loggerStub, mockEnv);
      const response = await controller.updateBrandForOrg({
        ...ctx,
        params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
        data: { region: ['US'] },
      });
      expect(response.status).to.equal(400);
      expect(findStub).to.have.been.calledOnce;
      expect(findStub.firstCall.args[0].newRegions).to.deep.equal(['US']);
      expect(updateStub).to.not.have.been.called;
    });

    it(`allows a scoped region addition for binding ${JSON.stringify(binding)}`, async () => {
      const { Mocked, findStub, updateStub } = await mountController({
        binding, oldRegion: ['US'],
      });
      const ctx = buildContext();
      const controller = Mocked(ctx, loggerStub, mockEnv);
      const response = await controller.updateBrandForOrg({
        ...ctx,
        params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
        data: { region: ['US', 'DE'] },
      });
      expect(response.status).to.equal(200);
      expect(findStub).to.have.been.calledOnce;
      expect(findStub.firstCall.args[0].oldRegions).to.deep.equal(['US']);
      expect(findStub.firstCall.args[0].newRegions).to.deep.equal(['US', 'DE']);
      expect(updateStub).to.have.been.calledOnce;
    });

    it(`allows explicit empty configuration for binding ${JSON.stringify(binding)}`, async () => {
      const { Mocked, findStub, updateStub } = await mountController({
        binding, blocking: { us: 5 }, oldRegion: ['US'],
      });
      const ctx = buildContext();
      const controller = Mocked(ctx, loggerStub, mockEnv);
      const response = await controller.updateBrandForOrg({
        ...ctx,
        params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
        data: { region: [] },
      });
      expect(response.status).to.equal(200);
      expect(findStub).to.not.have.been.called;
      expect(updateStub).to.have.been.calledOnce;
    });
  }

  for (const region of [null, [''], ['  ']]) {
    it(`does not treat ${JSON.stringify(region)} as explicit bound clearing`, async () => {
      const { Mocked, findStub, updateStub } = await mountController({
        binding: 'workspace', blocking: { us: 1 }, oldRegion: ['US'],
      });
      const ctx = buildContext();
      const controller = Mocked(ctx, loggerStub, mockEnv);
      const response = await controller.updateBrandForOrg({
        ...ctx,
        params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
        data: { region },
      });
      expect(response.status).to.equal(400);
      expect(findStub).to.have.been.calledOnce;
      expect(updateStub).to.not.have.been.called;
    });
  }

  it('rejects clearing ALL regions (region: []) when any prompt still uses one', async () => {
    // Removing every region makes all old regions "removed"; the guard fires if
    // any prompt references one of them.
    const { Mocked, findStub, updateStub } = await mountController({
      oldRegion: ['US', 'DE'],
      blocking: { us: 5, de: 2 },
    });
    const ctx = buildContext();
    const controller = Mocked(ctx, loggerStub, mockEnv);

    const response = await controller.updateBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
      data: { region: [] },
    });

    expect(response.status).to.equal(400);
    expect(findStub.firstCall.args[0].newRegions).to.deep.equal([]);
    const body = await response.json();
    expect(body.message).to.contain('US (5 prompts)');
    expect(body.message).to.contain('DE (2 prompts)');
    expect(updateStub).to.not.have.been.called;
  });
});

describe('Brands Controller — defensive branch coverage', () => {
  const ORG_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
  const BRAND_UUID = 'a1111111-1111-4111-b111-111111111111';
  const loggerStub = {
    info: stub(), error: stub(), warn: stub(), debug: stub(),
  };
  const mockEnv = {
    BRAND_IMS_HOST: 'https://ims-na1.adobelogin.com',
    BRAND_IMS_CLIENT_ID: 'client',
    BRAND_IMS_CLIENT_CODE: 'code',
    BRAND_IMS_CLIENT_SECRET: 'secret',
  };

  function buildContext() {
    return {
      pathInfo: { headers: { 'x-product': 'llmo' } },
      attributes: {
        authInfo: new AuthInfo()
          .withType('jwt')
          .withScopes([{ name: 'admin' }])
          .withProfile({ is_admin: true })
          .withAuthenticated(true),
      },
      dataAccess: {
        Organization: { findById: stub().resolves({ getId: () => ORG_ID }) },
        services: {
          postgrestClient: {
            from: stub().callsFake(() => ({
              select: stub().returnsThis(),
              eq: stub().returnsThis(),
              neq: stub().returnsThis(),
              maybeSingle: stub().resolves({
                data: { id: BRAND_UUID, name: 'New Brand' },
                error: null,
              }),
              single: stub().resolves({ data: { id: BRAND_UUID }, error: null }),
            })),
          },
        },
      },
    };
  }

  async function mountController({
    provisionBrandSubworkspace = stub().resolves({ semrushSubWorkspaceId: 'ws-1' }),
    upsertBrand = stub().resolves({ id: BRAND_UUID, name: 'New Brand' }),
    isSerenityActiveForOrg = stub().resolves(true),
    ensureMarketSite = stub().resolves('5175e000-0000-4000-8000-00000000000a'),
  } = {}) {
    const Mocked = await esmock('../../src/controllers/brands.js', {
      '../../src/support/serenity/brand-provisioning.js': { provisionBrandSubworkspace },
      '../../src/support/brands-storage.js': { upsertBrand },
      '../../src/support/serenity/serenity-active.js': { isSerenityActiveForOrg },
      '../../src/support/serenity/site-linkage.js': { ensureMarketSite },
    });
    const ctx = buildContext();
    return { controller: Mocked.default(ctx, loggerStub, mockEnv), ctx };
  }

  // Lines 102-103: brandDomainFromPayload catch block. The URL constructor throws
  // when the string is structurally invalid even after the 'https://' prefix is
  // prepended — for example a bare space is not a valid hostname.
  it('brandDomainFromPayload catch: returns 400 when the first URL is structurally invalid (new URL throws)', async () => {
    const { controller, ctx } = await mountController();

    // A semrushMarket create requires a parseable domain. Supplying a bare space
    // as the url value means `new URL('https:// ')` throws → brandDomainFromPayload
    // returns null → controller returns 400 "primary URL required".
    const response = await controller.createBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID },
      data: {
        name: 'Brand X',
        urls: [{ value: ' ' }], // space is not a valid hostname → URL throws
        semrushMarket: { market: 'us', languageCode: 'en' },
        semrushModelIds: ['model-a'],
      },
      dataAccess: ctx.dataAccess,
    });

    expect(response.status).to.equal(400);
    const body = await response.json();
    expect(body.message).to.match(/primary URL is required/i);
  });

  // brandAliases normalize: accepts both `{ name, regions }` objects and bare
  // strings (region-less), keeps `regions`, and filters entries without a name.
  // The create handler region-clamps them to the initial market downstream.
  it('brandAliases: normalizes objects + strings to { name, regions } and filters blanks', async () => {
    const provisionStub = stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
    const upsertStub = stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
    const { controller, ctx } = await mountController({
      provisionBrandSubworkspace: provisionStub,
      upsertBrand: upsertStub,
    });

    const response = await controller.createBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID },
      data: {
        name: 'Brand X',
        urls: [{ value: 'https://x.com' }],
        semrushMarket: { market: 'us', languageCode: 'en' },
        semrushModelIds: ['model-a'],
        brandAliases: [
          { name: 'Brand Alias Co', regions: ['us'] }, // object → keeps regions
          'plain string alias', // string → region-less
          { noName: true }, // object with no name → filtered out
        ],
      },
      dataAccess: ctx.dataAccess,
      attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
    });

    expect(response.status).to.equal(201);
    const provisionArgs = provisionStub.firstCall.args[1];
    expect(provisionArgs.brandAliases).to.deep.equal([
      { name: 'Brand Alias Co', regions: ['us'] },
      { name: 'plain string alias', regions: [] },
    ]);
  });

  // Line 91 else: `Array.isArray(brandData?.urls) ? brandData.urls : []` — fires
  // when urls is absent or not an array. brandDomainFromPayload then finds no first
  // URL and returns null → controller returns 400 "primary URL required".
  it('brandDomainFromPayload else-branch: treats absent urls as empty (no-array fallback → 400)', async () => {
    const { controller, ctx } = await mountController();

    const response = await controller.createBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID },
      data: {
        name: 'Brand X',
        // urls is a string (not an array) — triggers the `[]` else branch at line 91
        urls: 'https://x.com',
        semrushMarket: { market: 'us', languageCode: 'en' },
        semrushModelIds: ['model-a'],
      },
      dataAccess: ctx.dataAccess,
    });

    expect(response.status).to.equal(400);
    const body = await response.json();
    expect(body.message).to.match(/primary URL is required/i);
  });

  // Line 93 object-value branch: `typeof u === 'string' ? u : u?.value` — fires
  // when a URL entry is an object like {value: '...'}. Already covered by the catch
  // test above (space URL is an object entry). Adding an explicit test where the
  // object yields a valid hostname to cover the non-throw path of line 93.
  it('brandDomainFromPayload object-url: extracts hostname from {value} entry (line 93 u?.value branch)', async () => {
    const provisionStub = stub().resolves({ semrushSubWorkspaceId: 'ws-1' });
    const upsertStub = stub().resolves({ id: BRAND_UUID, name: 'New Brand' });
    const { controller, ctx } = await mountController({
      provisionBrandSubworkspace: provisionStub,
      upsertBrand: upsertStub,
    });

    const response = await controller.createBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID },
      data: {
        name: 'Brand X',
        urls: [{ value: 'https://brand.example.com' }], // object entry → u?.value branch
        semrushMarket: { market: 'us', languageCode: 'en' },
        semrushModelIds: ['model-a'],
      },
      dataAccess: ctx.dataAccess,
      attributes: { authInfo: { getType: () => 'ims', profile: { email: 'user@test.com' } } },
    });

    expect(response.status).to.equal(201);
    expect(provisionStub.firstCall.args[1].brandDomain).to.equal('brand.example.com');
  });

  // Line 100: `url.hostname || null` — the null branch fires when URL parsing
  // succeeds but yields an empty hostname. `file:///path` contains '://' so it is
  // used as-is in new URL(...); file URLs have an empty hostname → || null fires →
  // returns null → controller returns 400 "primary URL required".
  it('brandDomainFromPayload null-hostname: file:// URL has empty hostname → null → 400', async () => {
    const { controller, ctx } = await mountController();

    const response = await controller.createBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID },
      data: {
        name: 'Brand X',
        // file:///path contains '://' so it bypasses the https:// prefix, but
        // new URL('file:///path').hostname is '' → url.hostname || null → null.
        urls: ['file:///local/path'],
        semrushMarket: { market: 'us', languageCode: 'en' },
        semrushModelIds: ['model-a'],
      },
      dataAccess: ctx.dataAccess,
    });

    expect(response.status).to.equal(400);
    const body = await response.json();
    expect(body.message).to.match(/primary URL is required/i);
  });

  // Line 684: checkPromptsByBrand — `context.data || {}` — fires when context.data
  // is undefined. The handler then extracts `prompts` from {}, finds no array, and
  // returns 400.
  it('checkPromptsByBrand: falls back to {} when context.data is absent', async () => {
    const Mocked = await esmock('../../src/controllers/brands.js', {
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({
            hasAccess: async () => true,
            hasAdminAccess: () => true,
            hasOrgCapability: async () => ({ allowed: true, reason: 'admin', capability: '' }),
          }),
        },
      },
      '../../src/support/prompts-storage.js': {
        resolveBrandUuid: stub().resolves(BRAND_UUID),
        checkPromptsExist: stub().resolves([]),
        listPrompts: stub().resolves({ data: [], count: 0 }),
        getPromptById: stub().resolves(null),
        upsertPrompts: stub().resolves({}),
        updatePromptById: stub().resolves(null),
        deletePromptById: stub().resolves(false),
        bulkDeletePrompts: stub().resolves({}),
        getPromptStats: stub().resolves({}),
        findPromptsBlockingRegionRemoval: stub().resolves({}),
      },
    });
    const ctx = buildContext();
    const controller = Mocked.default(ctx, loggerStub, mockEnv);

    const response = await controller.checkPromptsByBrand({
      ...ctx,
      params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
      data: undefined, // exercises context.data || {} at line 684
    });

    expect(response.status).to.equal(400);
    const body = await response.json();
    expect(body.message).to.match(/prompts.*array required/i);
  });

  // Line 737: getPromptStatsByBrand — `context.params || {}` — fires when
  // context.params is undefined. spaceCatId and brandId are both undefined →
  // first validation check returns 400.
  it('getPromptStatsByBrand: falls back to {} when context.params is absent', async () => {
    const Mocked = await esmock('../../src/controllers/brands.js', {
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({
            hasAccess: async () => true,
            hasAdminAccess: () => true,
            hasOrgCapability: async () => ({ allowed: true, reason: 'admin', capability: '' }),
          }),
        },
      },
      '../../src/support/prompts-storage.js': {
        resolveBrandUuid: stub().resolves(BRAND_UUID),
        checkPromptsExist: stub().resolves([]),
        listPrompts: stub().resolves({ data: [], count: 0 }),
        getPromptById: stub().resolves(null),
        upsertPrompts: stub().resolves({}),
        updatePromptById: stub().resolves(null),
        deletePromptById: stub().resolves(false),
        bulkDeletePrompts: stub().resolves({}),
        getPromptStats: stub().resolves({}),
        findPromptsBlockingRegionRemoval: stub().resolves({}),
      },
    });
    const ctx = buildContext();
    const controller = Mocked.default(ctx, loggerStub, mockEnv);

    const response = await controller.getPromptStatsByBrand({
      ...ctx,
      params: undefined, // exercises context.params || {} at line 737
    });

    expect(response.status).to.equal(400);
    const body = await response.json();
    expect(body.message).to.match(/Organization ID required/i);
  });

  // Lines 1539-1540: updateBrandForOrg — `before?.region || []` and
  // `updates.region || []`. These fire when the before-brand has no region field
  // and the updates payload has no region (null/undefined/not set). In practice
  // `updates.region` is undefined when the caller sets region to something; here
  // we test the [] fallback.
  it('updateBrandForOrg: before.region || [] and updates.region || [] fallback when both are absent', async () => {
    const findPromptsStub = stub().resolves({});
    const updateBrandStubLocal = stub().resolves({ id: BRAND_UUID });
    const Mocked = await esmock('../../src/controllers/brands.js', {
      '../../src/support/access-control-util.js': {
        default: {
          fromContext: () => ({
            hasAccess: async () => true,
            hasAdminAccess: () => true,
            hasOrgCapability: async () => ({ allowed: true, reason: 'admin', capability: '' }),
          }),
        },
      },
      '../../src/support/prompts-storage.js': {
        resolveBrandUuid: stub().resolves(BRAND_UUID),
        findPromptsBlockingRegionRemoval: findPromptsStub,
        listPrompts: stub().resolves({ data: [], count: 0 }),
        getPromptById: stub().resolves(null),
        upsertPrompts: stub().resolves({}),
        updatePromptById: stub().resolves(null),
        deletePromptById: stub().resolves(false),
        bulkDeletePrompts: stub().resolves({}),
        checkPromptsExist: stub().resolves([]),
        getPromptStats: stub().resolves({}),
      },
      '../../src/support/brands-storage.js': {
        getBrandById: stub().resolves({ id: BRAND_UUID }), // no region field → undefined
        updateBrand: updateBrandStubLocal,
        getBrandCompetitors: stub().resolves([]),
        listBrands: stub().resolves([]),
        upsertBrand: stub().resolves({}),
        deleteBrand: stub().resolves(true),
        getBrandBySite: stub().resolves(null),
      },
    });
    const ctx = buildContext();
    const controller = Mocked.default(ctx, loggerStub, mockEnv);

    await controller.updateBrandForOrg({
      ...ctx,
      params: { spaceCatId: ORG_ID, brandId: BRAND_UUID },
      data: { region: null }, // sets updates.region to null → || [] fires at line 1540
    });

    // The brand row returned null (not found) → 404; the important thing is
    // that both || [] branches were exercised on the way to findPromptsBlockingRegionRemoval.
    expect(findPromptsStub).to.have.been.calledOnce;
    const arg = findPromptsStub.firstCall.args[0];
    expect(arg.oldRegions).to.deep.equal([]); // before?.region was undefined → line 1539
    expect(arg.newRegions).to.deep.equal([]); // updates.region was null → line 1540
  });
});
