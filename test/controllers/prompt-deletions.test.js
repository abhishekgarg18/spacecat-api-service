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
import AuthInfo from '@adobe-aem-sites/spacecat-shared-http-utils/src/auth/auth-info.js';

import PromptDeletionsController from '../../src/controllers/prompt-deletions.js';
import { ErrorWithStatusCode } from '../../src/support/utils.js';

describe('PromptDeletionsController', () => {
  const sandbox = sinon.createSandbox();

  const ORGANIZATION_ID = '9033554c-de8a-44ac-a356-09b51af8cc28';
  // The organization the brand belonged to when its earlier deletions were recorded.
  const EVENT_ORG_ID = 'e2222222-2222-4222-a222-222222222222';
  const BRAND_UUID = 'd1111111-1111-4111-b111-111111111111';
  const EVENTS_RPC = 'rpc_serenity_prompt_deletion_events';
  const PROMPTS_RPC = 'rpc_serenity_prompt_deletion_prompts';

  let loggerStub;
  let mockDataAccess;
  let brandRows;
  let brandLookups;
  let brandLookupError;
  let rpcCalls;
  let rpcResult;

  const eventRow = (overrides = {}) => ({
    event_id: '0199a000-0000-7000-8000-000000000001',
    deleted_at: '2026-10-20T14:03:11.482931Z',
    deletion_type: 'prompt',
    prompt_count: 1,
    semrush_prompt_id: 'prompt-1',
    geo_target_id: 2840,
    language_code: 'en',
    caller_id: 'caller-1',
    removal_reason: 'OFF_FOCUS',
    removal_note: null,
    prompt_text: null,
    ...overrides,
  });

  beforeEach(() => {
    loggerStub = {
      info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
    };
    brandRows = [{ id: BRAND_UUID, organization_id: ORGANIZATION_ID }];
    brandLookups = [];
    brandLookupError = null;
    rpcCalls = [];
    rpcResult = { data: [], error: null };

    const postgrestClient = {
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
      rpc: sandbox.stub().callsFake(async (fn, args) => {
        rpcCalls.push({ fn, args });
        return rpcResult;
      }),
    };

    mockDataAccess = {
      Organization: { findById: sandbox.stub().resolves({ id: ORGANIZATION_ID }) },
      services: { postgrestClient },
    };
  });

  afterEach(() => sandbox.restore());

  function buildController(authInfo, headers = { 'x-product': 'llmo' }, extraContext = {}) {
    const baseContext = {
      dataAccess: mockDataAccess,
      pathInfo: { method: 'GET', suffix: '/v2/orgs/x/brands/y/prompt-deletions/events', headers },
      attributes: { authInfo },
      ...extraContext,
    };
    const controller = PromptDeletionsController(baseContext, loggerStub, { SOME_ENV: 'x' });
    return {
      controller,
      request(params, rawQueryString = '') {
        return {
          ...baseContext,
          params,
          invocation: { event: { rawQueryString } },
        };
      },
    };
  }

  const adminAuthInfo = (extra = {}) => new AuthInfo().withType('jwt')
    .withScopes([{ name: 'admin' }])
    .withProfile({ is_admin: true, ...extra })
    .withAuthenticated(true);

  const expectNoBrandLookup = () => {
    expect(mockDataAccess.services.postgrestClient.from).to.not.have.been.called;
  };
  const expectNoRpcCall = () => {
    expect(rpcCalls).to.deep.equal([]);
  };

  it('throws an error if context is not an object', () => {
    expect(() => PromptDeletionsController()).to.throw('Context required');
  });

  it('throws an error if data access is not an object', () => {
    expect(() => PromptDeletionsController({ dataAccess: {} })).to.throw('Data access required');
  });

  it('throws an error if env is not an object', () => {
    expect(() => PromptDeletionsController({ dataAccess: mockDataAccess }, loggerStub))
      .to.throw('Environment object required');
  });

  describe('admin session access', () => {
    const directoryMethods = [
      ['TrialUser', 'findByEmailId'],
      ['OrganizationIdentityProvider', 'findByImsOrgId'],
      ['Entitlement', 'findByOrganizationIdAndProductCode'],
      ['SiteImsOrgAccess', 'findBySiteId'],
      ['SiteEnrollment', 'findBySiteId'],
    ];
    const spoofedHeaders = { 'x-product': 'llmo', 'x-client-type': 'internal', 'x-internal': 'true' };
    const cases = [
      ['admin JWT', 'jwt', { is_admin: true }, 200],
      ['admin with S2S privileges', 'jwt', { is_admin: true, is_s2s_admin: true, is_s2s_consumer: true }, 200],
      ['customer JWT', 'jwt', { is_admin: false }, 403],
      ['read-only admin', 'jwt', { is_admin: false, is_read_only_admin: true }, 403],
      ['S2S-only JWT', 'jwt', { is_s2s_consumer: true }, 403],
      ['IMS admin', 'ims', { is_admin: true }, 403],
      ['scoped API key with admin-shaped claims', 'scopedApiKey', { is_admin: true }, 403],
      ['legacy API key', 'legacyApiKey', {}, 403],
      ['unrecognized identity', 'bogus-token-type', { is_admin: true }, 403],
      ['customer with spoofed headers', 'jwt', { is_admin: false }, 403, spoofedHeaders],
      ['admin with spoofed headers', 'jwt', { is_admin: true }, 200, spoofedHeaders],
      ['missing auth context', null, {}, 500],
    ];
    ['getPromptDeletionEvents', 'getDeletedPrompts'].forEach((method) => {
      cases.forEach(([name, type, profile, status, headers]) => {
        it(`${method}: ${name} returns ${status} without a person lookup`, async () => {
          directoryMethods.forEach(([model, lookup]) => {
            mockDataAccess[model] = { [lookup]: sandbox.stub() };
          });
          const authInfo = type ? new AuthInfo().withType(type).withProfile(profile)
            .withAuthenticated(true) : undefined;
          const { controller, request } = buildController(authInfo, headers);
          const response = await controller[method](
            request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
          );
          expect(response.status).to.equal(status);
          if (status !== 200) {
            expectNoBrandLookup();
            expectNoRpcCall();
          }
          directoryMethods.forEach(([model, lookup]) => {
            expect(mockDataAccess[model][lookup]).to.not.have.been.called;
          });
        });
      });
    });
  });

  describe('S2S history access', () => {
    const imsOrgId = 'AAAAAAAABBBBBBBBCCCCCCCC@AdobeOrg';
    const capability = 'promptDeletion:read';
    const cases = [
      ['granted', {}, 200],
      ['missing capability', { capabilities: ['organization:read', 'brand:read'] }, 403],
      ['revoked', { revoked: true }, 403],
      ['inactive', { status: 'SUSPENDED' }, 403],
      ['removed consumer', { missing: true }, 403],
      ['foreign organization', { foreignOrg: true }, 403],
      ['foreign brand', { foreignBrand: true }, 404],
      ['API key with consumer context', { type: 'scopedApiKey' }, 403],
    ];
    ['getPromptDeletionEvents', 'getDeletedPrompts'].forEach((method) => {
      cases.forEach(([name, options, status]) => {
        it(`${method}: ${name} returns ${status}`, async () => {
          const consumer = {
            getClientId: () => 'history-reader',
            getImsOrgId: () => imsOrgId,
            getId: () => 'history-reader-id',
            isRevoked: () => options.revoked ?? false,
            getStatus: () => options.status ?? 'ACTIVE',
            getCapabilities: () => options.capabilities ?? [capability],
          };
          mockDataAccess.Consumer = {
            findByClientIdAndImsOrgId: sandbox.stub().resolves(options.missing ? null : consumer),
          };
          mockDataAccess.Organization.findById.resolves({
            constructor: { ENTITY_NAME: 'Organization' },
            getImsOrgId: () => (options.foreignOrg ? 'FOREIGN@AdobeOrg' : imsOrgId),
          });
          if (options.foreignBrand) {
            brandRows = [];
          }
          const auth = new AuthInfo().withType(options.type ?? 'jwt').withAuthenticated(true)
            .withProfile({ is_s2s_consumer: true, tenants: [{ id: imsOrgId.split('@')[0] }] });
          const { controller, request } = buildController(auth, undefined, {
            s2sConsumer: { ...consumer, getCapabilities: () => [capability] },
          });
          const response = await controller[method](
            request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
          );
          expect(response.status).to.equal(status);
          if (status === 200) {
            expect(rpcCalls).to.have.lengthOf(1);
            expect(rpcCalls[0].args.p_brand_id).to.equal(BRAND_UUID);
          } else {
            expectNoRpcCall();
            if (status === 403) {
              expectNoBrandLookup();
            }
          }
        });
      });
    });
  });

  describe('access-check failure classification', () => {
    it('treats an unexpected access-check failure (e.g. missing authInfo) as a 500, never a 403', async () => {
      const { controller } = buildController(adminAuthInfo());
      const brokenContext = {
        dataAccess: mockDataAccess,
        pathInfo: {
          method: 'GET', suffix: '/v2/orgs/x/brands/y/prompt-deletions/events', headers: { 'x-product': 'llmo' },
        },
        attributes: {},
        params: { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        invocation: { event: { rawQueryString: '' } },
      };

      const response = await controller.getPromptDeletionEvents(brokenContext);

      expect(response.status).to.equal(500);
      expectNoBrandLookup();
      expectNoRpcCall();
      expect(loggerStub.error).to.have.been.calledOnce;
      const loggedPayload = JSON.stringify(loggerStub.error.firstCall.args);
      expect(loggedPayload).to.not.include('Missing authInfo');
    });
  });

  describe('param validation', () => {
    [
      ['spaceCatId is missing', { brandId: BRAND_UUID }, 'Organization ID required'],
      ['spaceCatId is not a valid UUID', { spaceCatId: 'not-a-uuid', brandId: BRAND_UUID }, 'Organization ID must be a valid UUID'],
      ['brandId is missing', { spaceCatId: ORGANIZATION_ID }, 'Brand ID required'],
      ['brandId is not a valid UUID', { spaceCatId: ORGANIZATION_ID, brandId: 'all' }, 'Brand ID must be a valid UUID'],
    ].forEach(([name, params, message]) => {
      it(`returns 400 when ${name}`, async () => {
        const { controller, request } = buildController(adminAuthInfo());
        const response = await controller.getPromptDeletionEvents(request(params));
        expect(response.status).to.equal(400);
        expect((await response.json()).message).to.equal(message);
        expectNoBrandLookup();
        expectNoRpcCall();
      });
    });
  });

  describe('organization / brand resolution', () => {
    it('returns 404 when the organization is not found', async () => {
      mockDataAccess.Organization.findById = sandbox.stub().resolves(null);
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(404);
      expectNoRpcCall();
    });

    it('returns 503 when PostgREST is not available', async () => {
      mockDataAccess.services.postgrestClient = null;
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(503);
    });

    it('404s a brand outside the route organization, proving zero private reader I/O', async () => {
      brandRows = [{ id: BRAND_UUID, organization_id: EVENT_ORG_ID }];
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(404);
      expect(brandLookups).to.deep.equal([
        { table: 'brands', organization_id: ORGANIZATION_ID, id: BRAND_UUID },
      ]);
      expectNoRpcCall();
    });

    it('200s a brand reparented TO the current route organization', async () => {
      // The brand's earlier deletions were recorded under EVENT_ORG_ID, but it now belongs to
      // ORGANIZATION_ID; the current-organization lookup must resolve it under the new org.
      brandRows = [{ id: BRAND_UUID, organization_id: ORGANIZATION_ID }];
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(200);
      expect(rpcCalls).to.have.lengthOf(1);
      expect(rpcCalls[0].args.p_brand_id).to.equal(BRAND_UUID);
    });
  });

  describe('getPromptDeletionEvents', () => {
    it('reads via the events RPC with the exact keyset/limit arguments and returns the page', async () => {
      rpcResult = { data: [eventRow()], error: null };
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'limit=10&deletionType=prompt',
      ));

      expect(response.status).to.equal(200);
      expect(rpcCalls).to.have.lengthOf(1);
      expect(rpcCalls[0].fn).to.equal(EVENTS_RPC);
      expect(rpcCalls[0].args).to.include({
        p_brand_id: BRAND_UUID, p_limit: 10, p_deletion_type: 'prompt',
      });
      const body = await response.json();
      expect(body.data).to.have.lengthOf(1);
      expect(body.data[0]).to.deep.equal({
        deletedAt: '2026-10-20T14:03:11.482931Z',
        deletionType: 'prompt',
        reason: 'OFF_FOCUS',
        note: null,
        promptCount: 1,
        market: { geoTargetId: 2840, languageCode: 'en' },
        deletedBy: { callerId: 'caller-1' },
      });
      expect(body.pagination).to.deep.equal({ nextCursor: null });
    });

    it('returns 400 for an invalid limit without calling the RPC', async () => {
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'limit=0',
      ));

      expect(response.status).to.equal(400);
      expectNoRpcCall();
    });

    it('rejects "reason" as a query parameter rather than silently reinterpreting it', async () => {
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'reason=OFF_FOCUS',
      ));

      expect(response.status).to.equal(400);
      expectNoRpcCall();
    });

    it('returns an empty page with a null cursor', async () => {
      rpcResult = { data: [], error: null };
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      const body = await response.json();
      expect(body).to.deep.equal({ data: [], pagination: { nextCursor: null } });
    });

    it('returns a sanitized 500 on an RPC error, never the raw PostgREST message', async () => {
      rpcResult = {
        data: null,
        error: { message: 'contains secret note text and caller-9@example.com' },
      };
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(500);
      const body = await response.json();
      expect(JSON.stringify(body)).to.not.include('secret note');
      expect(JSON.stringify(body)).to.not.include('caller-9');
      expect(loggerStub.error).to.have.been.calledOnce;
      const loggedPayload = JSON.stringify(loggerStub.error.firstCall.args);
      expect(loggedPayload).to.not.include('secret note');
      expect(loggedPayload).to.not.include('caller-9');
    });

    it('returns a generic 500 when the RPC call throws an untyped error', async () => {
      mockDataAccess.services.postgrestClient.rpc = sandbox.stub().rejects(new Error('boom'));
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(500);
      expect(await response.json()).to.deep.equal({ message: 'Internal server error' });
    });

    it('never logs the raw message of an untyped upstream error, even one carrying sensitive content', async () => {
      const sentinel = 'SENSITIVE_CALLER_ID_9f3a_prompt-text@example.com';
      mockDataAccess.services.postgrestClient.rpc = sandbox.stub().rejects(new Error(sentinel));
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(500);
      expect(JSON.stringify(await response.json())).to.not.include(sentinel);
      expect(loggerStub.error).to.have.been.calledOnce;
      expect(JSON.stringify(loggerStub.error.firstCall.args)).to.not.include(sentinel);
    });
  });

  describe('getDeletedPrompts', () => {
    it('reads via the prompts RPC (no deletionType arg) and returns retained text', async () => {
      rpcResult = {
        data: [eventRow({
          removal_reason: null, removal_note: null, caller_id: null, prompt_text: 'Retained text',
        })],
        error: null,
      };
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getDeletedPrompts(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(200);
      expect(rpcCalls[0].fn).to.equal(PROMPTS_RPC);
      expect(rpcCalls[0].args).to.not.have.property('p_deletion_type');
      const body = await response.json();
      expect(body.data[0]).to.deep.equal({
        deletedAt: '2026-10-20T14:03:11.482931Z',
        deletionType: 'prompt',
        reason: null,
        note: null,
        promptId: 'prompt-1',
        promptText: 'Retained text',
        market: { geoTargetId: 2840, languageCode: 'en' },
        deletedBy: { callerId: null },
      });
    });

    it('rejects a non-"prompt" deletionType query for this endpoint', async () => {
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getDeletedPrompts(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'deletionType=market',
      ));

      expect(response.status).to.equal(400);
      expectNoRpcCall();
    });

    it('returns a sanitized 500 on an RPC error, never the raw PostgREST message', async () => {
      rpcResult = { data: null, error: { message: 'duplicate key for prompt text "secret prompt"' } };
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getDeletedPrompts(
        request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
      );

      expect(response.status).to.equal(500);
      expect(JSON.stringify(await response.json())).to.not.include('secret prompt');
    });
  });

  describe('query string parsing (URLSearchParams)', () => {
    it('decodes a percent-encoded literal "+" inside a timestamp offset, not as a space', async () => {
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'from=2026-01-01T00%3A00%3A00%2B05%3A00&to=2026-02-01T00%3A00%3A00%2B05%3A00',
      ));

      expect(response.status).to.equal(200);
      expect(rpcCalls[0].args.p_from).to.equal('2026-01-01T00:00:00+05:00');
      expect(rpcCalls[0].args.p_to).to.equal('2026-02-01T00:00:00+05:00');
    });

    it('takes the later value for a repeated key, matching the manual parser it replaces', async () => {
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'limit=10&limit=20',
      ));

      expect(response.status).to.equal(200);
      expect(rpcCalls[0].args.p_limit).to.equal(20);
    });

    it('treats a key with an empty value as absent (first page, not an invalid-cursor 400)', async () => {
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'cursor=&limit=10',
      ));

      expect(response.status).to.equal(200);
      expect(rpcCalls[0].args.p_before_id).to.equal(null);
      expect(rpcCalls[0].args.p_before_deleted_at).to.equal(null);
    });

    it('does not truncate a value at an embedded "=" the way a bare param.split(\'=\') would', async () => {
      const { controller, request } = buildController(adminAuthInfo());

      const response = await controller.getPromptDeletionEvents(request(
        { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
        'deletionType=prompt=invalid',
      ));

      expect(response.status).to.equal(400);
      expect((await response.json()).message).to.equal('Invalid query parameters');
      expectNoRpcCall();
    });
  });

  describe('diagnostic boundary (never echo arbitrary error content)', () => {
    const SENTINEL = 'SENSITIVE_SENTINEL_f3a9_prompt-text@example.com';

    async function expectNoLeak(response) {
      const body = await response.json();
      expect(JSON.stringify(body)).to.not.include(SENTINEL);
      const logged = response.status === 400 ? loggerStub.warn : loggerStub.error;
      expect(logged).to.have.been.calledOnce;
      expect(JSON.stringify(logged.firstCall.args)).to.not.include(SENTINEL);
      return body;
    }

    ['getPromptDeletionEvents', 'getDeletedPrompts'].forEach((method) => {
      describe(method, () => {
        it('does not echo a sentinel embedded in an invalid query value', async () => {
          const { controller, request } = buildController(adminAuthInfo());

          const response = await controller[method](request(
            { spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID },
            `limit=${encodeURIComponent(SENTINEL)}`,
          ));

          expect(response.status).to.equal(400);
          const body = await expectNoLeak(response);
          expect(body.message).to.equal('Invalid query parameters');
          expectNoRpcCall();
        });

        it('does not echo an upstream typed ErrorWithStatusCode carrying a sentinel message', async () => {
          mockDataAccess.services.postgrestClient.rpc = sandbox.stub().rejects(
            new ErrorWithStatusCode(SENTINEL, 500),
          );
          const { controller, request } = buildController(adminAuthInfo());

          const response = await controller[method](
            request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
          );

          expect(response.status).to.equal(500);
          const body = await expectNoLeak(response);
          expect(body.message).to.equal('Internal server error');
        });

        it('does not echo a custom Error carrying a sentinel name/message/cause/stack/payload', async () => {
          const err = new Error(SENTINEL);
          err.name = SENTINEL;
          err.cause = SENTINEL;
          err.stack = SENTINEL;
          err.arbitraryPayload = SENTINEL;
          mockDataAccess.services.postgrestClient.rpc = sandbox.stub().rejects(err);
          const { controller, request } = buildController(adminAuthInfo());

          const response = await controller[method](
            request({ spaceCatId: ORGANIZATION_ID, brandId: BRAND_UUID }),
          );

          expect(response.status).to.equal(500);
          const body = await expectNoLeak(response);
          expect(body.message).to.equal('Internal server error');
        });
      });
    });
  });
});
