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
import esmock from 'esmock';
import {
  siteLevelCapabilities,
  productHasCompositeSlots,
} from '../../src/controllers/state-access-mappings.js';
import { PRODUCTS_CAPABILITIES } from '../../src/routes/facs-capabilities.js';

use(chaiAsPromised);

const CALLER_ORG_BARE = 'CUST-ORG-001';
const CALLER_ORG_CANONICAL = 'CUST-ORG-001@AdobeOrg';
const CALLER_USER = 'userabc@AdobeID';
const VALID_UUID_RES = '11111111-2222-4333-9444-555555555555';
const VALID_UUID_MAPPING = 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee';

function makeRow(overrides = {}) {
  return {
    id: VALID_UUID_MAPPING,
    subject_type: 'user',
    subject_id: 'someone@AdobeID',
    resource_type: 'brand',
    resource_id: VALID_UUID_RES,
    ims_org_id: CALLER_ORG_CANONICAL,
    product: 'LLMO',
    granted_capabilities: ['llmo/can_view'],
    created_by: CALLER_USER,
    created_at: '2026-01-01T00:00:00Z',
    updated_by: 'system',
    updated_at: '2026-01-01T00:00:00Z',
    revoked_at: null,
    revoked_by: null,
    revoke_reason: null,
    ...overrides,
  };
}

function makeContext({
  product = 'LLMO',
  imsOrgId = CALLER_ORG_BARE,
  callerSub = CALLER_USER,
  body,
  pathParams,
  queryParams,
  postgrestClient = { from: () => {} },
  // Management endpoints are gated at the controller by `<product>/can_manage_users`
  // (the routes carry no ReBAC resource, so facsWrapper defers to the controller).
  // Default the caller to hold it for both products; gate-denial is covered by the
  // dedicated "controller-level can_manage_users gate" block, and the introspection
  // endpoints override this where empty JWT perms matter.
  facsPermissions = ['llmo/can_manage_users', 'aso/can_manage_users'],
  facsGrps = [],
  isAdmin = false,
  organization,
  awsEnv = 'dev',
} = {}) {
  return {
    // The state-layer management endpoints are kept dev-only for now (handlers
    // 404 elsewhere). Default to 'dev' so the behavioural tests exercise the real
    // handlers; the dev-only gate itself is covered by the dedicated
    // "dev-env blocker" block.
    env: { AWS_ENV: awsEnv },
    imsClient: {
      getImsAdminOrganizations: sinon.stub().resolves([
        { orgRef: imsOrgId?.includes('@') ? imsOrgId : `${imsOrgId}@AdobeOrg` },
      ]),
    },
    log: {
      debug: sinon.stub(),
      info: sinon.stub(),
      warn: sinon.stub(),
      error: sinon.stub(),
    },
    attributes: {
      authInfo: {
        getTenantIds: () => (imsOrgId ? [imsOrgId] : []),
        getProfile: () => ({ sub: callerSub, facs_grps: facsGrps }),
        getFacsPermissions: () => facsPermissions,
        hasFacsPermission: (cap) => facsPermissions.includes(cap),
        isAdmin: () => isAdmin,
      },
    },
    data: body,
    // The controller reads path params (:id, :resourceId) from ctx.params
    // (the runtime source), not pathInfo.params.
    params: pathParams || {},
    // The controller reads query params from invocation.event.rawQueryString
    // (the Lambda runtime source), so serialize the queryParams arg into a
    // raw query string here. pathInfo.queryParams is retained for any other
    // readers but is no longer the controller's source of truth.
    invocation: {
      event: {
        rawQueryString: Object.entries(queryParams || {})
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
          .join('&'),
      },
    },
    pathInfo: {
      params: pathParams || {},
      queryParams: queryParams || {},
      headers: product ? { 'x-product': product } : {},
    },
    dataAccess: {
      services: { postgrestClient },
      Organization: {
        findById: sinon.stub().resolves(organization ?? null),
      },
    },
  };
}

describe('StateAccessMappingsController', () => {
  let moduleSandbox;
  let sharedControllerFactory;
  let currentMappingStubs;
  let currentNotifications;

  before(async () => {
    const notification = await esmock('../../src/support/brand-user-notification.js', {
      '../../src/support/email-service.js': {
        sendEmail: (...args) => currentNotifications.sendEmail(...args),
      },
      '../../src/support/brands-storage.js': {
        getBrandIdentity: (...args) => currentNotifications.getBrandIdentity(...args),
      },
    });
    const controllerModule = await esmock('../../src/controllers/state-access-mappings.js', {
      '../../src/support/state-access-mapping-utils.js': Object.fromEntries([
        'listFacsAccessMappings', 'listFacsAccessMappingHistory', 'createFacsAccessMappings',
        'updateFacsAccessMappingCapabilities', 'listFacsAccessMappingAuditEvents',
        'insertFacsAccessMappingAuditEvent', 'getFacsAccessMappingById', 'getResourceImsOrgId',
        'requirePostgrestForFacsMappings', 'isValidGroupSubjectId', 'resolveSubjectGroupIds',
      ].map((name) => [name, (...args) => currentMappingStubs[name](...args)])),
      '../../src/support/brand-user-notification.js': {
        notifyBrandUser: notification.notifyBrandUser,
      },
    });
    sharedControllerFactory = controllerModule.default;
  });

  beforeEach(() => {
    moduleSandbox = sinon.createSandbox();
    currentMappingStubs = {
      listFacsAccessMappings: moduleSandbox.stub().resolves([]),
      listFacsAccessMappingHistory: moduleSandbox.stub().resolves([]),
      createFacsAccessMappings: moduleSandbox.stub().resolves({ created: [], skipped: [] }),
      updateFacsAccessMappingCapabilities: moduleSandbox.stub().resolves(null),
      listFacsAccessMappingAuditEvents: moduleSandbox.stub().resolves([]),
      insertFacsAccessMappingAuditEvent: moduleSandbox.stub().resolves({}),
      getFacsAccessMappingById: moduleSandbox.stub().resolves(null),
      getResourceImsOrgId: moduleSandbox.stub().resolves(CALLER_ORG_CANONICAL),
      requirePostgrestForFacsMappings: () => null,
      isValidGroupSubjectId: (value) => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value),
      resolveSubjectGroupIds: (ctx) => (ctx.attributes?.authInfo?.getProfile?.()?.facs_grps ?? [])
        .map(String)
        .filter((value, index, values) => /^[1-9][0-9]{0,18}$/.test(value)
          && values.indexOf(value) === index)
        .slice(0, 100),
    };
    currentNotifications = {
      sendEmail: moduleSandbox.stub().resolves({ success: true }),
      getBrandIdentity: moduleSandbox.stub().resolves(null),
    };
  });

  afterEach(() => {
    moduleSandbox.restore();
  });

  // Keep the existing per-test override boundary, not a per-test graph import.
  async function loadController(supportStubs = {}, notificationStubs = {}) {
    Object.assign(currentMappingStubs, supportStubs);
    Object.assign(currentNotifications, notificationStubs);
    return {
      Controller: sharedControllerFactory,
      stubs: currentMappingStubs,
      notifications: currentNotifications,
    };
  }

  describe('shared graph lifecycle', () => {
    it('uses the current test override at the real mapping boundary', async () => {
      const read = moduleSandbox.stub().resolves([makeRow()]);
      const loaded = await loadController({ listFacsAccessMappings: read });
      const ctx = makeContext({
        queryParams: { subjectType: 'user', subjectId: 'someone@AdobeID' },
      });
      const response = await loaded.Controller(ctx).listMappings(ctx);
      expect(response.status).to.equal(200);
      expect((await response.json()).items[0].id).to.equal(VALID_UUID_MAPPING);
      expect(read).to.have.been.calledOnce;
    });

    // Run after the override to verify fresh behavior and history across tests.
    it('starts the next test with fresh defaults and call history', async () => {
      const loaded = await loadController();
      expect(loaded.stubs.listFacsAccessMappings).not.to.have.been.called;
      const ctx = makeContext({
        queryParams: { subjectType: 'user', subjectId: 'someone@AdobeID' },
      });
      const response = await loaded.Controller(ctx).listMappings(ctx);
      expect(response.status).to.equal(200);
      expect((await response.json()).items).to.deep.equal([]);
      expect(loaded.stubs.listFacsAccessMappings).to.have.been.calledOnce;
    });

    it('routes a fresh boundary rejection through the real error handler', async () => {
      const read = moduleSandbox.stub().rejects(new Error('private database failure'));
      const loaded = await loadController({ listFacsAccessMappings: read });
      const ctx = makeContext({
        queryParams: { subjectType: 'user', subjectId: 'someone@AdobeID' },
      });
      const response = await loaded.Controller(ctx).listMappings(ctx);
      expect(response.status).to.equal(500);
      expect(JSON.stringify(await response.json())).not.to.include('private database failure');
      expect(read).to.have.been.calledOnce;
    });
  });

  describe('brand-user email', () => {
    let sandbox;
    let ctx;
    let row;
    let supportStubs;
    let notificationStubs;

    beforeEach(() => {
      sandbox = sinon.createSandbox();
      row = makeRow({
        granted_capabilities: [
          'llmo/can_view',
          'llmo/can_configure',
          'llmo/can_onboard',
          'llmo/can_deploy',
          'llmo/can_manage_users',
        ],
      });
      ctx = makeContext({
        body: {
          subjectType: 'user',
          subjectId: row.subject_id,
          resourceType: 'brand',
          resourceId: VALID_UUID_RES,
          grantedCapabilities: row.granted_capabilities,
        },
      });
      ctx.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL = 'llmo_modify_brand_user_capabilites';
      ctx.attributes.authInfo.getProfile = () => ({
        sub: CALLER_USER, first_name: 'Granting', last_name: 'Manager',
      });
      ctx.dataAccess.Organization.findByImsOrgId = sandbox.stub().resolves({
        getId: () => 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff',
        getName: () => 'Example Organization',
      });
      ctx.imsClient = {
        getImsAdminOrganizations: sandbox.stub().resolves([
          { orgRef: { ident: CALLER_ORG_CANONICAL.split('@')[0], authSrc: 'AdobeOrg' } },
        ]),
        getImsAdminProfile: sandbox.stub().resolves({
          email: 'member@example.com',
          first_name: 'New',
          last_name: 'Member',
        }),
      };
      supportStubs = {
        createFacsAccessMappings: sandbox.stub().resolves({ created: [row], skipped: [] }),
      };
      notificationStubs = {
        sendEmail: sandbox.stub().resolves({ success: true }),
        getBrandIdentity: sandbox.stub().resolves({ id: VALID_UUID_RES, name: 'Example Brand' }),
      };
    });

    afterEach(() => sandbox.restore());

    ['createMapping', 'patchMapping'].forEach((method) => {
      it(`omits a role inconsistent with the saved grant without blocking ${method}`, async () => {
        ctx.data.role = 'admin';
        row.granted_capabilities = ['llmo/can_view', 'llmo/can_configure'];
        ctx.params = { id: VALID_UUID_MAPPING };
        supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(makeRow());
        supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
        const { Controller, stubs } = await loadController(supportStubs, notificationStubs);
        const response = await Controller(ctx)[method](ctx);

        expect(response.status).to.equal(method === 'createMapping' ? 201 : 200);
        expect((await response.json()).grantedCapabilities)
          .to.deep.equal(['llmo/can_view', 'llmo/can_configure']);
        const write = method === 'createMapping'
          ? stubs.createFacsAccessMappings : stubs.updateFacsAccessMappingCapabilities;
        expect(write.calledOnce).to.equal(true);
        expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
        expect(notificationStubs.sendEmail.firstCall.args[1].templateData)
          .to.include({ can_view: true, can_configure: true, can_manage_users: false })
          .and.not.to.have.property('role_name');
      });

      it(`omits an invalid role from email without blocking ${method}`, async () => {
        ctx.data.role = 'owner';
        ctx.params = { id: VALID_UUID_MAPPING };
        supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(makeRow());
        supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
        const { Controller, stubs } = await loadController(supportStubs, notificationStubs);
        const response = await Controller(ctx)[method](ctx);

        expect(response.status).to.equal(method === 'createMapping' ? 201 : 200);
        expect((await response.json()).grantedCapabilities)
          .to.deep.equal(row.granted_capabilities);
        const write = method === 'createMapping'
          ? stubs.createFacsAccessMappings : stubs.updateFacsAccessMappingCapabilities;
        expect(write.calledOnce).to.equal(true);
        expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
        expect(notificationStubs.sendEmail.firstCall.args[1].templateData)
          .not.to.have.property('role_name');
      });
    });

    it('emails the complete persisted capability set after a fresh user-brand insert', async () => {
      ctx.data.role = 'admin';
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect((await res.json()).grantedCapabilities).to.deep.equal(row.granted_capabilities);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(supportStubs.createFacsAccessMappings.calledBefore(notificationStubs.sendEmail))
        .to.equal(true);
      expect(ctx.imsClient.getImsAdminProfile.calledOnceWithExactly('someone@AdobeID'))
        .to.equal(true);
      expect(notificationStubs.getBrandIdentity.firstCall.args.slice(0, 2)).to.deep.equal([
        'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff', VALID_UUID_RES,
      ]);
      expect(notificationStubs.sendEmail.firstCall.args).to.deep.equal([ctx, {
        recipients: ['member@example.com'],
        templateName: 'llmo_modify_brand_user_capabilites',
        templateData: {
          role_name: 'Brand Admin',
          recipient_name: 'New Member',
          actor_name: 'Granting Manager',
          brand_name: 'Example Brand',
          organization_name: 'Example Organization',
          brand_url: `https://llmo.now/org/bbbbbbbb-cccc-4ddd-9eee-ffffffffffff/overview?brandId=${VALID_UUID_RES}`,
          can_view: true,
          can_onboard: true,
          can_configure: true,
          can_deploy: true,
          can_manage_users: true,
          can_view_workspace: false,
          can_edit_workspace: false,
        },
      }]);
    });

    it('uses persisted baseline View and false booleans for capabilities not granted', async () => {
      ctx.data.grantedCapabilities = ['llmo/can_configure'];
      row.granted_capabilities = ['llmo/can_configure', 'llmo/can_view'];
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData).to.include({
        can_view: true,
        can_configure: true,
        can_onboard: false,
        can_deploy: false,
        can_manage_users: false,
      });
    });

    it('uses only IMS Admin name fields for the recipient', async () => {
      ctx.imsClient.getImsAdminProfile.resolves({
        email: 'member@example.com',
        first_name: 'New',
        last_name: 'Member',
        name: 'Unrelated Display Name',
        given_name: 'Unrelated Given Name',
        family_name: 'Unrelated Family Name',
      });
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData.recipient_name)
        .to.equal('New Member');
    });

    it('leaves recipient name empty when IMS Admin name fields are missing', async () => {
      ctx.imsClient.getImsAdminProfile.resolves({
        email: 'member@example.com',
        name: 'Unrelated Display Name',
        given_name: 'Unrelated Given Name',
        family_name: 'Unrelated Family Name',
      });
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData.recipient_name)
        .to.equal('');
    });

    const actorNameCases = [
      {
        title: 'prefers actor first_name and last_name from the authenticated profile',
        profile: {
          first_name: 'Granting',
          last_name: 'Manager',
          given_name: 'Other',
          family_name: 'Person',
          name: 'Unrelated Display Name',
        },
        expected: 'Granting Manager',
      },
      {
        title: 'falls back to actor given_name and family_name',
        profile: { given_name: 'Granting', family_name: 'Manager' },
        expected: 'Granting Manager',
      },
      {
        title: 'uses partial actor names without mixing naming conventions',
        profile: { first_name: 'Granting', family_name: 'Manager' },
        expected: 'Granting',
      },
      {
        title: 'falls back to the actor display name',
        profile: { name: 'Granting Manager' },
        expected: 'Granting Manager',
      },
      {
        title: 'escapes actor names before including them in template data',
        profile: {
          first_name: '<b>Granting</b>',
          last_name: 'Manager & "Partner"',
        },
        expected: '&lt;b&gt;Granting&lt;/b&gt; Manager &amp; &quot;Partner&quot;',
      },
      {
        title: 'escapes an actor display-name fallback',
        profile: { name: "<script>alert('name')</script>" },
        expected: '&lt;script&gt;alert(&#39;name&#39;)&lt;/script&gt;',
      },
      {
        title: 'trims actor name fields',
        profile: { first_name: ' Granting ', last_name: ' Manager ' },
        expected: 'Granting Manager',
      },
      {
        title: 'ignores blank primary actor names when falling back',
        profile: {
          first_name: ' ', last_name: '', given_name: 'Granting', family_name: 'Manager',
        },
        expected: 'Granting Manager',
      },
      {
        title: 'trims actor display-name fallback',
        profile: { name: ' Granting Manager ' },
        expected: 'Granting Manager',
      },
      {
        title: 'uses a generic actor when the profile has only identifiers',
        profile: { sub: CALLER_USER, email: 'manager@example.com' },
        expected: 'A brand manager',
      },
      {
        title: 'ignores non-string actor name fields',
        profile: { first_name: {}, last_name: 42, name: ['Granting Manager'] },
        expected: 'A brand manager',
      },
      {
        title: 'uses a generic actor when all name fields are blank',
        profile: { first_name: ' ', given_name: ' ', name: ' ' },
        expected: 'A brand manager',
      },
      {
        title: 'uses a generic actor when the authenticated profile is missing',
        profile: null,
        expected: 'A brand manager',
      },
      {
        title: 'normalizes actor-name whitespace and line breaks',
        profile: { name: ' Peter\t  El\r\nHachem ' },
        expected: 'Peter El Hachem',
      },
      {
        title: 'strips actor-name control characters',
        profile: { first_name: 'Pe\0ter\u001b', last_name: 'El Hachem\u0085' },
        expected: 'Peter El Hachem',
      },
      {
        title: 'strips actor-name bidi and invisible formatting characters',
        profile: { name: 'Pe\u202eter\u2066 El\u200b Hachem\u200f\u061c' },
        expected: 'Peter El Hachem',
      },
      {
        title: 'normalizes Unicode actor names',
        profile: { name: 'Rene\u0301 O\u2019Neill' },
        expected: 'Ren\u00e9 O\u2019Neill',
      },
      {
        title: 'preserves international actor names',
        profile: { name: '\u738b \u5c0f\u660e' },
        expected: '\u738b \u5c0f\u660e',
      },
      {
        title: 'preserves RTL letters in actor names',
        profile: { name: '\u0645\u062d\u0645\u062f \u0639\u0644\u064a' },
        expected: '\u0645\u062d\u0645\u062f \u0639\u0644\u064a',
      },
      {
        title: 'preserves initials and hyphenated actor names',
        profile: { name: 'J. R. O\u2019Neill-Smith' },
        expected: 'J. R. O\u2019Neill-Smith',
      },
      {
        title: 'accepts exactly 100 Unicode code points without splitting astral characters',
        profile: { name: '\u{10400}'.repeat(100) },
        expected: '\u{10400}'.repeat(100),
      },
      {
        title: 'uses a generic actor instead of truncating an overlong name',
        profile: { name: 'A'.repeat(101) },
        expected: 'A brand manager',
      },
      {
        title: 'applies the actor-name limit to the combined name',
        profile: { first_name: 'A'.repeat(80), last_name: 'B'.repeat(20) },
        expected: 'A brand manager',
      },
      {
        title: 'uses a generic actor when normalization leaves no name',
        profile: { name: '\u202e\u200b\u2066' },
        expected: 'A brand manager',
      },
    ];

    actorNameCases.forEach(({ title, profile, expected }) => {
      it(title, async () => {
        ctx.attributes.authInfo.getProfile = () => profile;
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).createMapping(ctx);

        expect(res.status).to.equal(201);
        expect(notificationStubs.sendEmail.firstCall.args[1].templateData.actor_name)
          .to.equal(expected);
        expect(ctx.imsClient.getImsAdminProfile.calledOnce).to.equal(true);
      });
    });

    [
      ['bare domain', 're-verify at attacker.example'],
      ['HTTPS URL', 're-verify at https://attacker.example'],
      ['www hostname', 're-verify at www.attacker.example'],
      ['zero-width domain', 're-verify at att\u200backer.example'],
      ['combining-joiner domain', 're-verify at attacker.e\u034fxample'],
      ['variation-selector domain', 're-verify at attacker.e\ufe0fxample'],
      ['bidi domain', 're-verify at attacker\u202e.example\u202c'],
      ['full-width dot', 're-verify at attacker\uff0eexample'],
      ['ideographic dot', 're-verify at attacker\u3002example'],
      ['internationalized domain', 're-verify at \u4f8b\u5b50.\u516c\u53f8'],
      ['punycode domain', 're-verify at attacker.xn--p1ai'],
      ['email address', 'contact manager@attacker.example'],
      ['IPv4 address', 're-verify at 127.0.0.1'],
      ['URI scheme', 'contact tel:+15555555555'],
    ].forEach(([description, name]) => {
      ['createMapping', 'patchMapping'].forEach((handler) => {
        it(`uses a generic actor for a ${description} in the profile on ${handler}`, async () => {
          ctx.attributes.authInfo.getProfile = () => ({
            sub: CALLER_USER,
            first_name: name,
            last_name: 'Manager',
            given_name: 'Other',
            family_name: 'Name',
            name: 'Other Name',
          });
          if (handler === 'patchMapping') {
            ctx.params = { id: VALID_UUID_MAPPING };
            supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(makeRow());
            supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
          }
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const res = await Controller(ctx)[handler](ctx);

          expect(res.status).to.equal(handler === 'createMapping' ? 201 : 200);
          expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
          expect(notificationStubs.sendEmail.firstCall.args[1].templateData.actor_name)
            .to.equal('A brand manager');
          expect(ctx.log.warn.calledWith(
            sinon.match({ tag: 'state-access-mappings', mappingId: row.id }),
            sinon.match(/generic actor name/),
          )).to.equal(true);
        });
      });
    });

    it('does not use actor names from the request body', async () => {
      ctx.data.actor_name = 'Request-body actor';
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData.actor_name)
        .to.equal('Granting Manager');
    });

    it('uses a generic actor when the authentication profile accessor is unavailable', async () => {
      delete ctx.attributes.authInfo.getProfile;
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData.actor_name)
        .to.equal('A brand manager');
    });

    it('confirms the recipient organization before persisting and looking up their profile', async () => {
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(ctx.imsClient.getImsAdminOrganizations.calledOnceWithExactly(row.subject_id))
        .to.equal(true);
      expect(ctx.imsClient.getImsAdminOrganizations.calledBefore(ctx.imsClient.getImsAdminProfile))
        .to.equal(true);
      expect(ctx.imsClient.getImsAdminOrganizations.calledBefore(
        supportStubs.createFacsAccessMappings,
      )).to.equal(true);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
    });

    ['POST', 'PATCH'].forEach((method) => {
      ['invalid-subject', 'non-member', 'ims-failure'].forEach((denial) => {
        it(`logs safe correlation context for ${method} ${denial} membership denial`, async () => {
          ctx.invocation.id = 'membership-denial-request';
          if (denial === 'invalid-subject') {
            ctx.data.subjectId = 'member@example.com';
            row.subject_id = 'member@example.com';
          } else if (denial === 'non-member') {
            ctx.imsClient.getImsAdminOrganizations.resolves([]);
          } else {
            ctx.imsClient.getImsAdminOrganizations.rejects(new Error(
              `IMS unavailable for ${row.subject_id} token=do-not-log`,
            ));
          }
          if (method === 'PATCH') {
            ctx.params = { id: VALID_UUID_MAPPING };
            supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(row);
            supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
          }
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const handler = method === 'POST' ? 'createMapping' : 'patchMapping';
          const res = await Controller(ctx)[handler](ctx);

          const expectedStatuses = {
            'invalid-subject': method === 'POST' ? 400 : 409,
            'non-member': 403,
            'ims-failure': 502,
          };
          expect(res.status).to.equal(expectedStatuses[denial]);
          expect(ctx.log.warn.calledOnce).to.equal(true);
          expect(ctx.log.warn.firstCall.args[0]).to.include({
            tag: 'state-access-mappings',
            requestId: 'membership-denial-request',
            mappingId: method === 'POST' ? null : VALID_UUID_MAPPING,
            imsOrgId: CALLER_ORG_CANONICAL,
            resourceId: VALID_UUID_RES,
            product: 'LLMO',
            operation: method === 'POST' ? 'create' : 'update',
          });
          const logged = JSON.stringify(ctx.log.warn.args);
          expect(logged).not.to.include(row.subject_id);
          expect(logged).not.to.include('do-not-log');
          expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
          if (method === 'PATCH') {
            expect(supportStubs.updateFacsAccessMappingCapabilities.called).to.equal(false);
          }
        });
      });
    });

    [
      'member@example.com',
      'someone@AdobeID&guid=other',
      'someone@AdobeID@AdobeID',
      'someone@AdobeID\n',
    ].forEach((subjectId) => {
      it(`skips all IMS lookups and email for malformed subject ${JSON.stringify(subjectId)}`, async () => {
        ctx.data.subjectId = subjectId;
        row.subject_id = subjectId;
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).createMapping(ctx);

        expect(res.status).to.equal(400);
        expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminOrganizations.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
        expect(notificationStubs.sendEmail.called).to.equal(false);
        expect(ctx.log.warn.called).to.equal(true);
      });
    });

    [
      {
        title: 'a recipient in a different organization', orgs: [{ orgRef: { ident: 'OTHER', authSrc: 'AdobeOrg' } }], orgCount: 1, recognizedOrgRefCount: 1,
      },
      {
        title: 'an empty organization list', orgs: [], orgCount: 0, recognizedOrgRefCount: 0,
      },
      {
        title: 'an unavailable organization list', orgs: null, orgCount: null, recognizedOrgRefCount: null,
      },
      {
        title: 'a malformed organization list', orgs: { orgRef: CALLER_ORG_CANONICAL }, orgCount: null, recognizedOrgRefCount: null,
      },
      {
        title: 'an incomplete organization reference', orgs: [{ orgRef: { ident: CALLER_ORG_CANONICAL.split('@')[0] } }], orgCount: 1, recognizedOrgRefCount: 0,
      },
      {
        title: 'an organization with the same identifier but a different auth source', orgs: [{ orgRef: { ident: CALLER_ORG_CANONICAL.split('@')[0], authSrc: 'OtherSource' } }], orgCount: 1, recognizedOrgRefCount: 1,
      },
      {
        title: 'mixed recognized and unrecognized organization references', orgs: [null, '', { orgRef: {} }, { orgRef: 'OTHER@AdobeOrg' }, { imsOrgId: 'ANOTHER@AdobeOrg' }, 'THIRD@AdobeOrg'], orgCount: 6, recognizedOrgRefCount: 3,
      },
    ].forEach(({
      title, orgs, orgCount, recognizedOrgRefCount,
    }) => {
      it(`skips profile lookup and email for ${title}`, async () => {
        ctx.imsClient.getImsAdminOrganizations.resolves(orgs);
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).createMapping(ctx);

        expect(res.status).to.equal(403);
        expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminOrganizations.calledOnce).to.equal(true);
        expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
        expect(notificationStubs.sendEmail.called).to.equal(false);
        expect(ctx.log.warn.called).to.equal(true);
        expect(ctx.log.warn.firstCall.args[0]).to.include({
          organizationsIsArray: orgCount !== null,
          orgCount,
          recognizedOrgRefCount,
        });
        expect(JSON.stringify(ctx.log.warn.args)).not.to.include(row.subject_id);
        expect(JSON.stringify(ctx.log.warn.args)).not.to.include('OTHER@AdobeOrg');
      });
    });

    it('skips profile lookup and email when organization verification fails', async () => {
      ctx.imsClient.getImsAdminOrganizations.rejects(new Error(`IMS unavailable for ${row.subject_id}`));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(502);
      expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
      expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
      expect(notificationStubs.sendEmail.called).to.equal(false);
      expect(ctx.log.warn.called).to.equal(true);
      expect(JSON.stringify(ctx.log.warn.args)).not.to.include(row.subject_id);
    });

    [
      { operation: 'getImsAdminOrganizations', status: 403 },
      { operation: 'getServiceAccessToken', status: 401 },
    ].forEach(({ operation, status }) => {
      it(`logs safe ${operation} failure diagnostics without upstream details`, async () => {
        ctx.imsClient.getImsAdminOrganizations.rejects(new Error(
          `IMS ${operation} request failed with status: ${status} - ${row.subject_id} token=do-not-log`,
        ));
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).createMapping(ctx);

        expect(res.status).to.equal(502);
        expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
        expect(ctx.log.warn.firstCall.args[0]).to.include({
          tag: 'state-access-mappings',
          imsOperation: operation,
          imsStatusCode: status,
          errorType: 'Error',
        });
        const logged = JSON.stringify(ctx.log.warn.args);
        expect(logged).not.to.include(row.subject_id);
        expect(logged).not.to.include('do-not-log');
        expect(JSON.stringify(await res.json())).not.to.include(operation);
      });
    });

    [
      { title: 'status', fields: { status: 429 }, expectedStatus: 429 },
      { title: 'statusCode', fields: { statusCode: 503 }, expectedStatus: 503 },
      { title: 'response status', fields: { response: { status: 401 } }, expectedStatus: 401 },
      { title: 'status before other fields', fields: { status: 429, statusCode: 503, response: { status: 401 } }, expectedStatus: 429 },
      { title: 'statusCode when status is null', fields: { status: null, statusCode: 503, response: { status: 401 } }, expectedStatus: 503 },
      { title: 'response status when other fields are absent', fields: { status: undefined, statusCode: null, response: { status: 401 } }, expectedStatus: 401 },
      { title: 'a valid field after an invalid field', fields: { status: 'do-not-log', statusCode: 503 }, expectedStatus: 503 },
    ].forEach(({ title, fields, expectedStatus }) => {
      it(`logs structured IMS ${title} independently of message wording`, async () => {
        ctx.imsClient.getImsAdminOrganizations.rejects(Object.assign(
          new Error(`Organization lookup failed for ${row.subject_id} token=do-not-log`),
          fields,
        ));
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).createMapping(ctx);

        expect(res.status).to.equal(502);
        expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
        expect(ctx.log.warn.firstCall.args[0]).to.include({
          imsStatusCode: expectedStatus,
          errorType: 'Error',
        });
        expect(ctx.log.warn.firstCall.args[0].imsOperation).to.equal(undefined);
        const logged = JSON.stringify(ctx.log.warn.args);
        expect(logged).not.to.include(row.subject_id);
        expect(logged).not.to.include('do-not-log');
      });
    });

    it('prefers a structured IMS status over the message fallback', async () => {
      ctx.imsClient.getImsAdminOrganizations.rejects(Object.assign(
        new Error('IMS getImsAdminOrganizations request failed with status: 403'),
        { status: 429 },
      ));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(502);
      expect(ctx.log.warn.firstCall.args[0]).to.include({
        imsOperation: 'getImsAdminOrganizations',
        imsStatusCode: 429,
      });
    });

    [99, 600, 403.5, NaN, Infinity, '403', 'do-not-log', {}, null].forEach((status) => {
      [false, true].forEach((hasFallback) => {
        it(`rejects invalid structured IMS status ${String(status)} with fallback ${hasFallback}`, async () => {
          const message = hasFallback
            ? 'IMS getImsAdminOrganizations request failed with status: 403'
            : 'Organization lookup failed';
          ctx.imsClient.getImsAdminOrganizations.rejects(Object.assign(new Error(message), {
            status, statusCode: status, response: { status },
          }));
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const res = await Controller(ctx).createMapping(ctx);

          expect(res.status).to.equal(502);
          expect(ctx.log.warn.firstCall.args[0].imsStatusCode)
            .to.equal(hasFallback ? 403 : undefined);
          expect(JSON.stringify(ctx.log.warn.args)).not.to.include('do-not-log');
        });
      });
    });

    it('logs a safe category when the IMS failure has no HTTP status', async () => {
      ctx.imsClient.getImsAdminOrganizations.rejects(new TypeError(
        `network failure for ${row.subject_id}`,
      ));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(502);
      expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
      expect(ctx.log.warn.firstCall.args[0]).to.include({ errorType: 'TypeError' });
      expect(ctx.log.warn.firstCall.args[0].imsStatusCode).to.equal(undefined);
      expect(JSON.stringify(ctx.log.warn.args)).not.to.include(row.subject_id);
    });

    it('handles non-Error IMS rejections without logging their contents', async () => {
      // eslint-disable-next-line prefer-promise-reject-errors -- test a non-Error rejection.
      ctx.imsClient.getImsAdminOrganizations.callsFake(() => Promise.reject({
        message: `unexpected failure for ${row.subject_id}`,
      }));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(502);
      expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
      expect(ctx.log.warn.firstCall.args[0]).to.include({ errorType: 'NonErrorThrown' });
      expect(JSON.stringify(ctx.log.warn.args)).not.to.include(row.subject_id);
    });

    it('skips profile lookup and email when the membership API is unavailable', async () => {
      delete ctx.imsClient.getImsAdminOrganizations;
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(502);
      expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
      expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
      expect(notificationStubs.sendEmail.called).to.equal(false);
      expect(ctx.log.warn.called).to.equal(true);
    });

    it('matches the canonical organization case-insensitively', async () => {
      ctx.imsClient.getImsAdminOrganizations.resolves([
        { orgRef: { ident: CALLER_ORG_CANONICAL.split('@')[0].toLowerCase(), authSrc: 'adobeorg' } },
      ]);
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
    });

    [
      { orgRef: CALLER_ORG_CANONICAL },
      { imsOrgId: CALLER_ORG_CANONICAL },
      CALLER_ORG_CANONICAL,
    ].forEach((entry, index) => {
      it(`accepts a canonical IMS organization reference representation ${index + 1}`, async () => {
        ctx.imsClient.getImsAdminOrganizations.resolves([null, '', entry]);
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).createMapping(ctx);

        expect(res.status).to.equal(201);
        expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      });
    });

    it('returns 409 without emailing when a duplicate POST has existing capabilities', async () => {
      supportStubs.createFacsAccessMappings.resolves({
        created: [], skipped: [{ reason: 'duplicate' }],
      });
      supportStubs.listFacsAccessMappings = sandbox.stub().resolves([row]);
      supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(409);
      expect(notificationStubs.sendEmail.called).to.equal(false);
      expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
      expect(supportStubs.updateFacsAccessMappingCapabilities.called).to.equal(false);
    });

    it('emails after refilling a duplicate whose capability set is empty', async () => {
      ctx.data.role = 'deployer';
      const updated = makeRow({
        granted_capabilities: [
          'llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure', 'llmo/can_deploy',
        ],
      });
      ctx.data.grantedCapabilities = updated.granted_capabilities;
      supportStubs.createFacsAccessMappings.resolves({
        created: [], skipped: [{ reason: 'duplicate' }],
      });
      supportStubs.listFacsAccessMappings = sandbox.stub().resolves([
        makeRow({ granted_capabilities: [] }),
      ]);
      supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(updated);
      const { Controller, stubs } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(200);
      expect((await res.json()).grantedCapabilities).to.deep.equal(updated.granted_capabilities);
      expect(stubs.insertFacsAccessMappingAuditEvent.calledBefore(
        notificationStubs.sendEmail,
      )).to.equal(true);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData).to.include({
        role_name: 'Brand Deployer',
        can_view: true,
        can_deploy: true,
        can_configure: true,
        can_onboard: true,
        can_manage_users: false,
      });
    });

    it('preserves a successful duplicate POST response when notification delivery fails', async () => {
      ctx.data.grantedCapabilities = ['llmo/can_deploy'];
      row.granted_capabilities = ['llmo/can_view', 'llmo/can_deploy'];
      supportStubs.createFacsAccessMappings.resolves({
        created: [], skipped: [{ reason: 'duplicate' }],
      });
      supportStubs.listFacsAccessMappings = sandbox.stub().resolves([
        makeRow({ granted_capabilities: [] }),
      ]);
      supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
      notificationStubs.sendEmail.rejects(new Error('delivery unavailable'));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(200);
      expect((await res.json()).grantedCapabilities)
        .to.deep.equal(['llmo/can_view', 'llmo/can_deploy']);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(ctx.log.error.calledWithMatch(
        { mappingId: row.id },
        'Brand capabilities saved, but the brand-user email failed',
      )).to.equal(true);
    });

    ['legacy-user@AdobeID', 'legacy_user@AdobeID', 'legacy.user@AdobeID', 'member@example.com'].forEach((subjectId) => {
      it(`returns a binding-specific 409 when PATCH targets non-canonical stored ID ${subjectId}`, async () => {
        ctx.params = { id: VALID_UUID_MAPPING };
        ctx.data = { grantedCapabilities: ['llmo/can_view'] };
        row.subject_id = subjectId;
        supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(row);
        supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
        const { Controller, stubs } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).patchMapping(ctx);

        expect(res.status).to.equal(409);
        expect(await res.json()).to.deep.equal({
          message: 'Stored access mapping has a non-canonical recipient IMS ID; capabilities cannot be updated',
          id: VALID_UUID_MAPPING,
        });
        expect(supportStubs.updateFacsAccessMappingCapabilities.called).to.equal(false);
        expect(stubs.insertFacsAccessMappingAuditEvent.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminOrganizations.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
        expect(notificationStubs.sendEmail.called).to.equal(false);
        expect(ctx.log.warn.calledWithMatch({ mappingId: VALID_UUID_MAPPING })).to.equal(true);
      });
    });

    [403, 502].forEach((status) => {
      it(`requires IMS membership verification for capability reductions (${status})`, async () => {
        ctx.params = { id: VALID_UUID_MAPPING };
        ctx.data = { grantedCapabilities: ['llmo/can_view'] };
        supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(row);
        supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
        if (status === 403) {
          ctx.imsClient.getImsAdminOrganizations.resolves([]);
        } else {
          ctx.imsClient.getImsAdminOrganizations.rejects(new Error('IMS unavailable'));
        }
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).patchMapping(ctx);

        expect(res.status).to.equal(status);
        expect(ctx.imsClient.getImsAdminOrganizations.calledOnceWithExactly(row.subject_id))
          .to.equal(true);
        expect(supportStubs.updateFacsAccessMappingCapabilities.called).to.equal(false);
        expect(notificationStubs.sendEmail.called).to.equal(false);
      });
    });

    it('emails persisted PATCH capabilities after verifying membership before the write', async () => {
      ctx.data.role = 'deployer';
      ctx.params = { id: VALID_UUID_MAPPING };
      row.granted_capabilities = [
        'llmo/can_deploy', 'llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure',
      ];
      ctx.data.grantedCapabilities = row.granted_capabilities;
      supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(makeRow());
      supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).patchMapping(ctx);

      expect(res.status).to.equal(200);
      expect(ctx.imsClient.getImsAdminOrganizations.calledOnceWithExactly(row.subject_id))
        .to.equal(true);
      expect(ctx.imsClient.getImsAdminOrganizations.calledBefore(
        supportStubs.updateFacsAccessMappingCapabilities,
      )).to.equal(true);
      expect(supportStubs.updateFacsAccessMappingCapabilities.calledBefore(
        ctx.imsClient.getImsAdminProfile,
      )).to.equal(true);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1]).to.include({
        templateName: 'llmo_modify_brand_user_capabilites',
      });
      expect(notificationStubs.sendEmail.firstCall.args[1].recipients)
        .to.deep.equal(['member@example.com']);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData).to.include({
        role_name: 'Brand Deployer',
        actor_name: 'Granting Manager',
        can_view: true,
        can_onboard: true,
        can_configure: true,
        can_deploy: true,
        can_manage_users: false,
      });
    });

    it('notifies when PATCH swaps capabilities without changing the set size', async () => {
      ctx.params = { id: VALID_UUID_MAPPING };
      ctx.data.grantedCapabilities = ['llmo/can_deploy'];
      supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(makeRow({
        granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
      }));
      row.granted_capabilities = ['llmo/can_view', 'llmo/can_deploy'];
      supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).patchMapping(ctx);

      expect(res.status).to.equal(200);
      expect((await res.json()).grantedCapabilities)
        .to.deep.equal(['llmo/can_view', 'llmo/can_deploy']);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData).to.include({
        can_view: true,
        can_configure: false,
        can_deploy: true,
      });
    });

    [
      { title: 'identical capabilities', requested: ['llmo/can_view', 'llmo/can_configure'] },
      { title: 'reordered capabilities', requested: ['llmo/can_configure', 'llmo/can_view'] },
      { title: 'duplicate capabilities', requested: ['llmo/can_configure', 'llmo/can_configure', 'llmo/can_view'] },
      { title: 'an omitted baseline View', requested: ['llmo/can_configure'] },
    ].forEach(({ title, requested }) => {
      it(`does not notify on POST with ${title}; active duplicates return 409 without a write`, async () => {
        ctx.data.role = 'editor';
        ctx.data.grantedCapabilities = requested;
        const existing = makeRow({
          granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
        });
        supportStubs.createFacsAccessMappings.resolves({
          created: [], skipped: [{ reason: 'duplicate' }],
        });
        supportStubs.listFacsAccessMappings = sandbox.stub().resolves([existing]);
        supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub();
        const { Controller, stubs } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).createMapping(ctx);

        expect(res.status).to.equal(409);
        expect((await res.json()).message).to.contain('already grants capabilities');
        expect(supportStubs.createFacsAccessMappings.calledOnce).to.equal(true);
        expect(supportStubs.updateFacsAccessMappingCapabilities.called).to.equal(false);
        expect(stubs.insertFacsAccessMappingAuditEvent.called).to.equal(false);
        expect(existing.granted_capabilities)
          .to.deep.equal(['llmo/can_view', 'llmo/can_configure']);
        expect(ctx.imsClient.getImsAdminOrganizations.calledOnce).to.equal(true);
        expect(ctx.dataAccess.Organization.findByImsOrgId.called).to.equal(false);
        expect(notificationStubs.getBrandIdentity.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
        expect(notificationStubs.sendEmail.called).to.equal(false);
      });

      it(`does not notify on PATCH with ${title} when the saved set is unchanged`, async () => {
        ctx.data.role = 'editor';
        ctx.params = { id: VALID_UUID_MAPPING };
        ctx.data.grantedCapabilities = requested;
        const existing = makeRow({
          granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
        });
        row.granted_capabilities = ['llmo/can_configure', 'llmo/can_view'];
        supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(existing);
        supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
        const { Controller, stubs } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).patchMapping(ctx);

        expect(res.status).to.equal(200);
        expect((await res.json()).grantedCapabilities)
          .to.have.members(['llmo/can_view', 'llmo/can_configure']);
        expect(ctx.imsClient.getImsAdminOrganizations.calledOnce).to.equal(true);
        expect(ctx.imsClient.getImsAdminOrganizations.calledBefore(
          supportStubs.updateFacsAccessMappingCapabilities,
        )).to.equal(true);
        expect(supportStubs.updateFacsAccessMappingCapabilities.calledOnce).to.equal(true);
        expect(stubs.insertFacsAccessMappingAuditEvent.calledOnce).to.equal(true);
        expect(ctx.dataAccess.Organization.findByImsOrgId.called).to.equal(false);
        expect(notificationStubs.getBrandIdentity.called).to.equal(false);
        expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
        expect(notificationStubs.sendEmail.called).to.equal(false);
      });
    });

    it('notifies when PATCH removes a capability from the saved set', async () => {
      ctx.params = { id: VALID_UUID_MAPPING };
      ctx.data.grantedCapabilities = ['llmo/can_view'];
      supportStubs.getFacsAccessMappingById = sandbox.stub().resolves(makeRow({
        granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
      }));
      row.granted_capabilities = ['llmo/can_view'];
      supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).patchMapping(ctx);

      expect(res.status).to.equal(200);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData).to.include({
        can_view: true,
        can_configure: false,
      });
    });

    ['POST', 'PATCH'].forEach((method) => {
      describe(`${method} membership and email timing`, () => {
        let handler;
        let write;

        beforeEach(() => {
          handler = method === 'POST' ? 'createMapping' : 'patchMapping';
          ctx.params = { id: VALID_UUID_MAPPING };
          supportStubs.getFacsAccessMappingById = sandbox.stub().callsFake(async () => ({
            ...row,
            granted_capabilities: row.product === 'ASO' ? ['aso/can_view'] : ['llmo/can_view'],
          }));
          supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
          write = method === 'POST'
            ? supportStubs.createFacsAccessMappings
            : supportStubs.updateFacsAccessMappingCapabilities;
        });

        it('blocks persistence when recipient membership is unconfirmed, even without email configuration', async () => {
          delete ctx.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL;
          ctx.imsClient.getImsAdminOrganizations.resolves([]);
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const res = await Controller(ctx)[handler](ctx);

          expect(res.status).to.equal(403);
          expect(write.called).to.equal(false);
          expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
          expect(notificationStubs.sendEmail.called).to.equal(false);
        });

        it('returns 502 without persisting when IMS verification fails', async () => {
          ctx.imsClient.getImsAdminOrganizations.rejects(new Error('IMS unavailable'));
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const res = await Controller(ctx)[handler](ctx);

          expect(res.status).to.equal(502);
          expect(write.called).to.equal(false);
          expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
          expect(notificationStubs.sendEmail.called).to.equal(false);
        });

        it('does not look up the profile or send email when persistence fails', async () => {
          write.rejects(new Error('database unavailable'));
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const res = await Controller(ctx)[handler](ctx);

          expect(res.status).to.equal(500);
          expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
          expect(notificationStubs.sendEmail.called).to.equal(false);
        });

        it('preserves the saved capabilities when email delivery fails', async () => {
          notificationStubs.sendEmail.resolves({ success: false, statusCode: 503 });
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const res = await Controller(ctx)[handler](ctx);

          expect(res.status).to.equal(method === 'POST' ? 201 : 200);
          expect((await res.json()).grantedCapabilities).to.deep.equal(row.granted_capabilities);
          expect(ctx.log.error.called).to.equal(true);
        });

        it('preserves the saved capabilities when the profile lookup fails', async () => {
          ctx.imsClient.getImsAdminProfile.rejects(new Error('IMS profile unavailable'));
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const res = await Controller(ctx)[handler](ctx);

          expect(res.status).to.equal(method === 'POST' ? 201 : 200);
          expect((await res.json()).grantedCapabilities).to.deep.equal(row.granted_capabilities);
          expect(write.calledOnce).to.equal(true);
          expect(notificationStubs.sendEmail.called).to.equal(false);
          expect(ctx.log.error.called).to.equal(true);
        });

        ['org', 'ASO'].forEach((binding) => {
          it(`does not check IMS membership or send email for ${binding} bindings`, async () => {
            if (binding === 'org') {
              ctx.data.subjectType = 'org';
              ctx.data.subjectId = CALLER_ORG_CANONICAL;
              row.subject_type = 'org';
              row.subject_id = CALLER_ORG_CANONICAL;
            } else {
              ctx.pathInfo.headers['x-product'] = 'ASO';
              ctx.data.resourceType = 'site';
              ctx.data.grantedCapabilities = ['aso/can_view'];
              row.product = 'ASO';
              row.resource_type = 'site';
              row.granted_capabilities = ['aso/can_view'];
            }
            const { Controller } = await loadController(supportStubs, notificationStubs);
            const res = await Controller(ctx)[handler](ctx);

            expect(res.status).to.equal(method === 'POST' ? 201 : 200);
            expect(write.calledOnce).to.equal(true);
            expect(ctx.imsClient.getImsAdminOrganizations.called).to.equal(false);
            expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
            expect(notificationStubs.sendEmail.called).to.equal(false);
          });
        });

        it('bounds notification waiting to five seconds when email sending hangs', async () => {
          notificationStubs.sendEmail.returns(new Promise(() => {}));
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          let response;
          const pending = Controller(ctx)[handler](ctx).then((res) => {
            response = res;
          });

          await clock.tickAsync(4999);
          expect(response).to.equal(undefined);
          expect(write.calledOnce).to.equal(true);
          expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
          await clock.tickAsync(1);
          await pending;
          expect(response.status).to.equal(method === 'POST' ? 201 : 200);
          expect(ctx.log.warn.calledOnce).to.equal(true);
          expect(clock.countTimers()).to.equal(0);
        });

        ['resolve', 'reject'].forEach((settlement) => {
          it(`returns 502 after five seconds of membership lookup and ignores late ${settlement}`, async () => {
            let settleLookup;
            ctx.imsClient.getImsAdminOrganizations.returns(new Promise((resolve, reject) => {
              settleLookup = settlement === 'resolve' ? resolve : reject;
            }));
            const { Controller } = await loadController(supportStubs, notificationStubs);
            const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
            let response;
            const pending = Controller(ctx)[handler](ctx).then((res) => {
              response = res;
            });

            await clock.tickAsync(4999);
            expect(response).to.equal(undefined);
            expect(write.called).to.equal(false);
            await clock.tickAsync(1);
            expect(response?.status).to.equal(502);
            await pending;
            expect(await response.json()).to.deep.equal({
              message: 'Unable to verify recipient organization membership',
            });
            expect(ctx.log.warn.calledWithMatch(
              { timeoutMs: 5000, operation: method === 'POST' ? 'create' : 'update' },
              'Brand capability write denied because recipient organization verification timed out',
            )).to.equal(true);
            settleLookup(settlement === 'resolve'
              ? [{ orgRef: CALLER_ORG_CANONICAL }] : new Error('late IMS failure'));
            await clock.tickAsync(0);
            expect(write.called).to.equal(false);
            expect(notificationStubs.sendEmail.called).to.equal(false);
            expect(clock.countTimers()).to.equal(0);
          });
        });

        it('uses separate membership and notification budgets and one total notification deadline', async () => {
          let finishMembership;
          let finishOrganization;
          let finishProfile;
          ctx.imsClient.getImsAdminOrganizations.returns(new Promise((resolve) => {
            finishMembership = resolve;
          }));
          ctx.dataAccess.Organization.findByImsOrgId.returns(new Promise((resolve) => {
            finishOrganization = resolve;
          }));
          ctx.imsClient.getImsAdminProfile.returns(new Promise((resolve) => {
            finishProfile = resolve;
          }));
          notificationStubs.sendEmail.returns(new Promise(() => {}));
          const { Controller } = await loadController(supportStubs, notificationStubs);
          const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          let response;
          const pending = Controller(ctx)[handler](ctx).then((res) => {
            response = res;
          });

          await clock.tickAsync(4000);
          finishMembership([{ orgRef: CALLER_ORG_CANONICAL }]);
          await clock.tickAsync(0);
          expect(write.calledOnce).to.equal(true);
          await clock.tickAsync(2000);
          finishOrganization({
            getId: () => 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff',
            getName: () => 'Example Organization',
          });
          await clock.tickAsync(0);
          await clock.tickAsync(2000);
          finishProfile({ email: 'member@example.com' });
          await clock.tickAsync(0);
          expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
          await clock.tickAsync(999);
          expect(response).to.equal(undefined);
          await clock.tickAsync(1);
          expect(response?.status).to.equal(method === 'POST' ? 201 : 200);
          await pending;
          expect(clock.countTimers()).to.equal(0);
        });
      });
    });

    it('does not email when insertion fails', async () => {
      supportStubs.createFacsAccessMappings.rejects(new Error('database unavailable'));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(500);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('does not email when authorization denies the grant', async () => {
      ctx.attributes.authInfo.hasFacsPermission = () => false;
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(403);
      expect(supportStubs.createFacsAccessMappings.called).to.equal(false);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('does not email org-subject bindings', async () => {
      ctx.data.subjectType = 'org';
      ctx.data.subjectId = CALLER_ORG_CANONICAL;
      row.subject_type = 'org';
      row.subject_id = CALLER_ORG_CANONICAL;
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('does not email ASO site bindings', async () => {
      ctx.pathInfo.headers['x-product'] = 'ASO';
      ctx.data.resourceType = 'site';
      ctx.data.grantedCapabilities = ['aso/can_view'];
      row.product = 'ASO';
      row.resource_type = 'site';
      row.granted_capabilities = ['aso/can_view'];
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    ['insert', 'upsert'].forEach((operation) => {
      it(`does not email bindings saved through admin provisioning (${operation})`, async () => {
        ctx.attributes.authInfo.isAdmin = () => true;
        ctx.data.imsOrgId = CALLER_ORG_CANONICAL;
        ctx.data.product = 'LLMO';
        if (operation === 'upsert') {
          supportStubs.createFacsAccessMappings.resolves({
            created: [], skipped: [{ reason: 'duplicate' }],
          });
          supportStubs.listFacsAccessMappings = sandbox.stub().resolves([makeRow()]);
          supportStubs.updateFacsAccessMappingCapabilities = sandbox.stub().resolves(row);
        }
        const { Controller } = await loadController(supportStubs, notificationStubs);
        const res = await Controller(ctx).adminCreateMapping(ctx);

        expect(res.status).to.equal(operation === 'insert' ? 201 : 200);
        expect(notificationStubs.sendEmail.called).to.equal(false);
      });
    });

    it('keeps the grant successful and logs a failed email delivery', async () => {
      notificationStubs.sendEmail.resolves({ success: false, error: 'Post Office returned 503' });
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect((await res.json()).id).to.equal(VALID_UUID_MAPPING);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(ctx.log.error.called).to.equal(true);
    });

    it('waits for notification completion before the deadline and clears its timer', async () => {
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      notificationStubs.sendEmail.callsFake(() => new Promise((resolve) => {
        setTimeout(() => resolve({ success: true }), 1000);
      }));
      let response;
      const pending = Controller(ctx).createMapping(ctx).then((res) => {
        response = res;
      });

      await clock.tickAsync(999);
      expect(response).to.equal(undefined);
      await clock.tickAsync(1);
      expect(response?.status).to.equal(201);
      await pending;
      expect(clock.countTimers()).to.equal(0);
      await clock.tickAsync(5000);
      expect(ctx.log.warn.called).to.equal(false);
    });

    it('logs a late notification failure without changing the returned grant', async () => {
      let rejectEmail;
      notificationStubs.sendEmail.returns(new Promise((resolve, reject) => {
        rejectEmail = reject;
      }));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let response;
      const pending = Controller(ctx).createMapping(ctx).then((res) => {
        response = res;
      });

      await clock.tickAsync(5000);
      expect(response?.status).to.equal(201);
      await pending;
      rejectEmail(new Error('late delivery failure'));
      await clock.tickAsync(0);

      expect((await response.json()).id).to.equal(VALID_UUID_MAPPING);
      expect(ctx.log.error.calledOnce).to.equal(true);
      expect(ctx.log.error.firstCall.args[0].err).to.equal('late delivery failure');
      expect(clock.countTimers()).to.equal(0);
    });

    it('keeps the grant successful when recipient lookup fails', async () => {
      ctx.imsClient.getImsAdminProfile.rejects(new Error('IMS unavailable'));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.called).to.equal(false);
      expect(ctx.log.error.called).to.equal(true);
    });

    it('logs missing template configuration without attempting external lookups', async () => {
      delete ctx.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL;
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(ctx.log.error.called).to.equal(true);
      expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('does not send to an invalid IMS email address', async () => {
      ctx.imsClient.getImsAdminProfile.resolves({ email: 'not-an-email' });
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(ctx.log.error.called).to.equal(true);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('does not email an unresolved or out-of-org brand', async () => {
      notificationStubs.getBrandIdentity.resolves(null);
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(ctx.log.error.called).to.equal(true);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('keeps the grant successful when the organization cannot be resolved', async () => {
      ctx.dataAccess.Organization.findByImsOrgId.resolves(null);
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(ctx.log.error.called).to.equal(true);
      expect(notificationStubs.getBrandIdentity.called).to.equal(false);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('keeps the grant successful when brand lookup throws', async () => {
      notificationStubs.getBrandIdentity.rejects(new Error('brand lookup unavailable'));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(ctx.log.error.called).to.equal(true);
      expect(notificationStubs.sendEmail.called).to.equal(false);
    });

    it('keeps the grant successful when email sending throws', async () => {
      notificationStubs.sendEmail.rejects(new Error('delivery unavailable'));
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(ctx.log.error.called).to.equal(true);
    });

    it('allows optional names to be absent and trims the recipient email', async () => {
      ctx.attributes.authInfo.getProfile = () => ({ sub: CALLER_USER });
      ctx.dataAccess.Organization.findByImsOrgId.resolves({
        getId: () => 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff',
        getName: () => undefined,
      });
      ctx.imsClient.getImsAdminProfile.resolves({ email: ' member@example.com ' });
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1].recipients)
        .to.deep.equal(['member@example.com']);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData).to.include({
        recipient_name: '',
        actor_name: 'A brand manager',
        organization_name: '',
      });
    });

    it('escapes names used as HTML template variables', async () => {
      notificationStubs.getBrandIdentity.resolves({ name: 'Brand <One> & "Two"' });
      ctx.imsClient.getImsAdminProfile.resolves({
        email: 'member@example.com', first_name: '<New>', last_name: "O'Member",
      });
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateData).to.include({
        recipient_name: '&lt;New&gt; O&#39;Member',
        brand_name: 'Brand &lt;One&gt; &amp; &quot;Two&quot;',
      });
    });

    it('honors a different configured Post Office template name', async () => {
      ctx.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL = 'staging_new_brand_user';
      const { Controller } = await loadController(supportStubs, notificationStubs);
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(201);
      expect(notificationStubs.sendEmail.calledOnce).to.equal(true);
      expect(notificationStubs.sendEmail.firstCall.args[1].templateName)
        .to.equal('staging_new_brand_user');
    });
  });

  describe('preamble / common gates', () => {
    it('listMappings returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext();
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(503);
    });

    it('patchMapping returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING } });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(503);
    });

    it('getAuditLogs returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext({ pathParams: { organizationId: VALID_UUID_RES } });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(503);
    });

    it('listHistory returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext();
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(503);
    });

    it('createMapping returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext({ body: {} });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(503);
    });

    it('deleteMapping returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING } });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(503);
    });

    it('listMappings returns 400 when x-product is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ product: null });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(400);
    });

    it('listMappings returns 400 when x-product is unknown', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ product: 'BOGUS' });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(400);
    });

    it('listMappings returns 403 when caller has no IMS org', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ imsOrgId: null });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(403);
    });
  });

  describe('GET /state/access-mappings (listMappings)', () => {
    it('returns 400 when neither subject nor resource filter is supplied', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext();
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when group subjectId filter is invalid', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        queryParams: { subjectType: 'group', subjectId: 'x' },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(400);
    });

    it('accepts a valid group subject filter', async () => {
      const listStub = sinon.stub().resolves([makeRow({ subject_type: 'group', subject_id: '945801205' })]);
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = makeContext({
        queryParams: { subjectType: 'group', subjectId: '945801205' },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
      expect(listStub.firstCall.args[1]).to.include({
        subjectType: 'group',
        subjectId: '945801205',
      });
    });

    it('returns 200 with items and cursor:null when single page', async () => {
      const row = makeRow();
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([row]),
      });
      const ctx = makeContext({
        queryParams: { subjectType: 'user', subjectId: 'someone@AdobeID' },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.items).to.have.lengthOf(1);
      expect(body.items[0].id).to.equal(row.id);
      expect(body.items[0].grantedCapabilities).to.deep.equal(['llmo/can_view']);
      expect(body.cursor).to.equal(null);
    });

    it('returns next cursor when more rows are available', async () => {
      // Fetch 22 rows with limit=20 → 20 returned + 1 over-fetch + 1 next-page row
      // to ensure hasMore=true.
      const rows = Array.from({ length: 22 }, (_, i) => makeRow({ id: `id-${i}` }));
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves(rows),
      });
      const ctx = makeContext({
        queryParams: {
          subjectType: 'user', subjectId: 'x', limit: '20',
        },
      });
      const res = await Controller(ctx).listMappings(ctx);
      const body = await res.json();
      expect(body.items).to.have.lengthOf(20);
      expect(body.cursor).to.be.a('string');
    });

    it('forwards the cursor offset to the DB layer and pages correctly', async () => {
      const rows = Array.from({ length: 30 }, (_, i) => makeRow({ id: `id-${i}` }));
      // Offset + limit are applied DB-side now; the stub mimics PostgREST
      // .range(offset, offset + limit - 1) so the controller no longer slices
      // by offset client-side.
      const listStub = sinon.stub().callsFake((_client, filters) => {
        const start = filters.offset ?? 0;
        return Promise.resolve(rows.slice(start, start + filters.limit));
      });
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const cursor = Buffer.from(JSON.stringify({ offset: 20 }), 'utf8').toString('base64url');
      const ctx = makeContext({
        queryParams: {
          subjectType: 'user', subjectId: 'x', limit: '5', cursor,
        },
      });
      const res = await Controller(ctx).listMappings(ctx);
      const body = await res.json();
      // Controller asked the DB for offset=20, limit=6 (page size + 1 for hasMore).
      expect(listStub.firstCall.args[1]).to.include({ offset: 20, limit: 6 });
      expect(body.items[0].id).to.equal('id-20');
      expect(body.items).to.have.lengthOf(5);
      // 6 rows came back (>5) → there is a next page at offset 25.
      const next = JSON.parse(Buffer.from(body.cursor, 'base64url').toString('utf8'));
      expect(next.offset).to.equal(25);
    });

    it('ignores a malformed cursor (treats as offset=0)', async () => {
      const rows = Array.from({ length: 3 }, (_, i) => makeRow({ id: `id-${i}` }));
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves(rows),
      });
      const ctx = makeContext({
        queryParams: {
          subjectType: 'user', subjectId: 'x', cursor: '!!!not-base64!!!',
        },
      });
      const res = await Controller(ctx).listMappings(ctx);
      const body = await res.json();
      expect(body.items).to.have.lengthOf(3);
    });

    it('ignores a cursor with a negative offset', async () => {
      const rows = [makeRow()];
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves(rows),
      });
      const cursor = Buffer.from(JSON.stringify({ offset: -5 }), 'utf8').toString('base64url');
      const ctx = makeContext({
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES, cursor },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
    });

    it('ignores a cursor whose offset exceeds the max (treats as offset=0)', async () => {
      const listStub = sinon.stub().callsFake((_client, f) => {
        // A rejected cursor means offset 0 reaches the DB.
        expect(f.offset).to.equal(0);
        return Promise.resolve([makeRow()]);
      });
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const cursor = Buffer.from(JSON.stringify({ offset: 5_000_000 }), 'utf8').toString('base64url');
      const ctx = makeContext({
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES, cursor },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns 500 when the helper throws', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().rejects(new Error('boom')),
      });
      const ctx = makeContext({
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(500);
    });
  });

  describe('GET /state/access-mappings — admin org-scope override (preview)', () => {
    const PREVIEW_ORG_BARE = 'PREVIEW-ORG-999';
    const PREVIEW_ORG_CANONICAL = 'PREVIEW-ORG-999@AdobeOrg';
    const previewOrg = { getImsOrgId: () => PREVIEW_ORG_BARE };
    const listQuery = {
      resourceType: 'brand', resourceId: VALID_UUID_RES, organizationId: VALID_UUID_RES,
    };

    it('admin: scopes the read to the previewed org from ?organizationId', async () => {
      const listStub = sinon.stub().resolves([makeRow({ ims_org_id: PREVIEW_ORG_CANONICAL })]);
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = makeContext({ isAdmin: true, organization: previewOrg, queryParams: listQuery });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
      expect(listStub.firstCall.args[1].imsOrgId).to.equal(PREVIEW_ORG_CANONICAL);
    });

    it('non-admin: ignores ?organizationId and stays caller-scoped', async () => {
      const listStub = sinon.stub().resolves([]);
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = makeContext({ isAdmin: false, organization: previewOrg, queryParams: listQuery });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
      expect(listStub.firstCall.args[1].imsOrgId).to.equal(CALLER_ORG_CANONICAL);
    });

    it('admin: without ?organizationId stays caller-scoped', async () => {
      const listStub = sinon.stub().resolves([]);
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = makeContext({
        isAdmin: true,
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
      expect(listStub.firstCall.args[1].imsOrgId).to.equal(CALLER_ORG_CANONICAL);
    });

    it('admin: returns 400 for an invalid organizationId', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        isAdmin: true,
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES, organizationId: 'not-a-uuid' },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(400);
    });

    it('admin: returns 404 when the previewed org is not found', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, organization: null, queryParams: listQuery });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(404);
    });

    it('admin: returns 404 when the previewed org has no IMS org', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        isAdmin: true, organization: { getImsOrgId: () => null }, queryParams: listQuery,
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(404);
    });

    it('admin: returns 500 when the org lookup throws', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, queryParams: listQuery });
      ctx.dataAccess.Organization.findById = sinon.stub().rejects(new Error('db down'));
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(500);
    });

    it('listHistory honours the admin org-scope override too', async () => {
      const histStub = sinon.stub().resolves([]);
      const { Controller } = await loadController({ listFacsAccessMappingHistory: histStub });
      const ctx = makeContext({ isAdmin: true, organization: previewOrg, queryParams: listQuery });
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(200);
      expect(histStub.firstCall.args[1].imsOrgId).to.equal(PREVIEW_ORG_CANONICAL);
    });

    it('listHistory returns 400 for an invalid organizationId (error-guard wiring)', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        isAdmin: true,
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES, organizationId: 'not-a-uuid' },
      });
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(400);
    });
  });

  describe('GET /state/access-mappings/history (listHistory)', () => {
    it('returns 400 when neither subject nor resource filter is supplied', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext();
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 on invalid subjectType', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        queryParams: { subjectType: 'bogus', subjectId: 'x' },
      });
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(400);
    });

    it('validates group subjectId filters', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        queryParams: { subjectType: 'group', subjectId: 'group@AdobeID' },
      });
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns items including revoked rows', async () => {
      const live = makeRow();
      const dead = makeRow({ id: 'tomb', revoked_at: '2026-01-02T00:00:00Z' });
      const { Controller } = await loadController({
        listFacsAccessMappingHistory: sinon.stub().resolves([live, dead]),
      });
      const ctx = makeContext({
        queryParams: { subjectType: 'user', subjectId: 'someone@AdobeID' },
      });
      const res = await Controller(ctx).listHistory(ctx);
      const body = await res.json();
      expect(body.items).to.have.lengthOf(2);
      expect(body.items[1].revokedAt).to.equal('2026-01-02T00:00:00Z');
    });

    it('returns 500 when the helper throws', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappingHistory: sinon.stub().rejects(new Error('boom')),
      });
      const ctx = makeContext({
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES },
      });
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(500);
    });

    it('paginates via cursor', async () => {
      const rows = Array.from({ length: 30 }, (_, i) => makeRow({ id: `id-${i}` }));
      const { Controller } = await loadController({
        listFacsAccessMappingHistory: sinon.stub().resolves(rows),
      });
      const ctx = makeContext({
        queryParams: { subjectType: 'user', subjectId: 'x', limit: '10' },
      });
      const res = await Controller(ctx).listHistory(ctx);
      const body = await res.json();
      expect(body.items).to.have.lengthOf(10);
      expect(body.cursor).to.be.a('string');
    });
  });

  describe('POST /state/access-mappings (createMapping)', () => {
    const validBody = {
      subjectType: 'user',
      subjectId: 'someone@AdobeID',
      resourceType: 'brand',
      resourceId: VALID_UUID_RES,
      grantedCapabilities: ['llmo/can_view'],
    };

    it('returns 400 when body is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ body: null });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 for invalid group subjectId', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ body: { ...validBody, subjectType: 'group' } });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('accepts a valid group subjectId', async () => {
      const row = makeRow({ subject_type: 'group', subject_id: '945801205' });
      const createStub = sinon.stub().resolves({ created: [row], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        body: { ...validBody, subjectType: 'group', subjectId: '945801205' },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1].subjects).to.deep.equal([
        { type: 'group', id: '945801205' },
      ]);
    });

    it('returns 400 when subjectId is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ body: { ...validBody, subjectId: '' } });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when user subjectId is not canonical', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ body: { ...validBody, subjectId: 'noatsign' } });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 403 when org subjectId differs from caller org', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        body: {
          ...validBody, subjectType: 'org', subjectId: 'OTHER@AdobeOrg',
        },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(403);
    });

    it('accepts org subjectId equal to caller canonical org', async () => {
      const row = makeRow({ subject_type: 'org', subject_id: CALLER_ORG_CANONICAL });
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [row], skipped: [] }),
      });
      const ctx = makeContext({
        body: {
          ...validBody, subjectType: 'org', subjectId: CALLER_ORG_CANONICAL,
        },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
    });

    it('returns 400 for unknown resourceType under the product', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ body: { ...validBody, resourceType: 'site' } });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when resourceId is empty', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ body: { ...validBody, resourceId: '' } });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when grantedCapabilities is empty', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ body: { ...validBody, grantedCapabilities: [] } });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when a granted capability has the wrong product prefix', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['aso/can_view'] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when a granted capability is not in the catalog', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['llmo/do_anything'] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when a granted capability is an empty string', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: [''] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 201 with the created mapping DTO', async () => {
      const row = makeRow();
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [row], skipped: [] }),
      });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      const body = await res.json();
      expect(body.id).to.equal(row.id);
      expect(body.grantedCapabilities).to.deep.equal(['llmo/can_view']);
      // DTO surfaces the updated_by/updated_at columns added to the table.
      expect(body.updatedBy).to.equal('system');
      expect(body.updatedAt).to.equal('2026-01-01T00:00:00Z');
    });

    it('defaults the composite-key qualifier to \'all\' for a product with no composite dimension (LLMO)', async () => {
      const createStub = sinon.stub().resolves({ created: [makeRow()], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'all', compositeKeyValue1: 'all',
      });
    });

    it('defaults the composite-key TYPE to the product dimension for ASO (opportunity/all)', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ product: 'ASO', resource_type: 'site' })], skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        product: 'ASO',
        body: {
          subjectType: 'user',
          subjectId: 'someone@AdobeID',
          resourceType: 'site',
          resourceId: VALID_UUID_RES,
          grantedCapabilities: ['aso/can_view'],
        },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      // ASO scopes by opportunity type: a plain create defaults to ('opportunity','all'),
      // aligning with the #923 backfill so it dedups against existing rows.
      expect(createStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'opportunity', compositeKeyValue1: 'all',
      });
    });

    // Composite key is ASO-scoped: builds a valid ASO/site create body.
    const asoBody = (overrides = {}) => ({
      subjectType: 'user',
      subjectId: 'someone@AdobeID',
      resourceType: 'site',
      resourceId: VALID_UUID_RES,
      grantedCapabilities: ['aso/can_view'],
      ...overrides,
    });

    it('passes the composite-key value through when provided (ASO)', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ product: 'ASO', resource_type: 'site' })], skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({ compositeKeyType1: 'opportunity', compositeKeyValue1: 'security' }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'opportunity', compositeKeyValue1: 'security',
      });
    });

    it('anchors compositeKeyType1 from config even when the value alone is sent (ASO)', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ product: 'ASO', resource_type: 'site' })], skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({ product: 'ASO', body: asoBody({ compositeKeyValue1: 'security' }) });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'opportunity', compositeKeyValue1: 'security',
      });
    });

    it('trims whitespace from the composite-key value before storing (ASO)', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ product: 'ASO', resource_type: 'site' })], skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({ product: 'ASO', body: asoBody({ compositeKeyValue1: '  security  ' }) });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'opportunity', compositeKeyValue1: 'security',
      });
    });

    it('returns 400 when compositeKeyValue1 is provided empty (ASO)', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ product: 'ASO', body: asoBody({ compositeKeyValue1: '' }) });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('rejects a compositeKeyType1 that does not match the product slot (ASO)', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({ compositeKeyType1: 'brand', compositeKeyValue1: 'security' }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('rejects a composite key for a product with no composite slots (LLMO)', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        body: { ...validBody, compositeKeyType1: 'opportunity', compositeKeyValue1: 'security' },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('accepts an explicit all/all composite key as a no-op for a no-slot product (LLMO round-trip)', async () => {
      const createStub = sinon.stub().resolves({ created: [makeRow()], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        body: { ...validBody, compositeKeyType1: 'all', compositeKeyValue1: 'all' },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'all', compositeKeyValue1: 'all',
      });
    });

    it('rejects a site-level capability scoped to an opportunity type (ASO)', async () => {
      const createStub = sinon.stub();
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_configure'],
          compositeKeyType1: 'opportunity',
          compositeKeyValue1: 'security',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
      // The scope guard fired (not some other validation) — assert on the message.
      expect((await res.json()).message).to.contain('Site-level capabilities');
      // Rejected before persistence — no row is written.
      expect(createStub.called).to.be.false;
    });

    it('rejects can_manage_users scoped to an opportunity type (ASO)', async () => {
      // Covers the OTHER site-level capability — a regression that dropped
      // can_manage_users from the site-level set would otherwise go unnoticed.
      const createStub = sinon.stub();
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_manage_users'],
          compositeKeyType1: 'opportunity',
          compositeKeyValue1: 'security',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
      expect((await res.json()).message).to.contain('Site-level capabilities');
      expect(createStub.called).to.be.false;
    });

    it('allows a site-level capability on the dedicated site row (scope/site) (ASO)', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ product: 'ASO', resource_type: 'site' })], skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_configure'],
          compositeKeyType1: 'scope',
          compositeKeyValue1: 'site',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      // The site row carries only the site-level cap — no baseline can_view is
      // injected there (view is an opportunity-tier capability).
      expect(createStub.firstCall.args[1].grantedCapabilities)
        .to.have.members(['aso/can_configure']);
    });

    it('rejects a site-level capability on an opportunity row (ASO)', async () => {
      const { Controller } = await loadController({});
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_configure'],
          compositeKeyType1: 'opportunity',
          compositeKeyValue1: 'all',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('rejects an opportunity capability on the site row (ASO)', async () => {
      const { Controller } = await loadController({});
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_edit'],
          compositeKeyType1: 'scope',
          compositeKeyValue1: 'site',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it("rejects the reserved 'site' value on an opportunity row (ASO)", async () => {
      const { Controller } = await loadController({});
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_view'],
          compositeKeyType1: 'opportunity',
          compositeKeyValue1: 'site',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it("rejects a scope-type key whose value is not 'site' (ASO)", async () => {
      const { Controller } = await loadController({});
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_manage_users'],
          compositeKeyType1: 'scope',
          compositeKeyValue1: 'security',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(400);
      const body = await res.json();
      expect(body.message).to.contain("'site'");
    });

    it('injects the baseline can_view for a composite opportunity grant (ASO)', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ product: 'ASO', resource_type: 'site' })], skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({
          grantedCapabilities: ['aso/can_edit'],
          compositeKeyType1: 'opportunity',
          compositeKeyValue1: 'all',
        }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      // Opportunity-tier grant still gets the baseline can_view (unlike the site row).
      expect(createStub.firstCall.args[1].grantedCapabilities)
        .to.have.members(['aso/can_edit', 'aso/can_view']);
    });

    it('surfaces the composite-key qualifier in the created DTO (ASO)', async () => {
      const row = makeRow({
        product: 'ASO',
        resource_type: 'site',
        composite_key_type_1: 'opportunity',
        composite_key_value_1: 'security',
      });
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [row], skipped: [] }),
      });
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({ compositeKeyType1: 'opportunity', compositeKeyValue1: 'security' }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      const body = await res.json();
      expect(body.compositeKeyType1).to.equal('opportunity');
      expect(body.compositeKeyValue1).to.equal('security');
    });

    it('surfaces the all sentinel (not null) in the DTO when a row has no qualifier', async () => {
      // Columns are NOT NULL DEFAULT 'all'; a row without the fields must round-trip
      // as 'all'/'all', not null, so a GET-then-POST does not 400.
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [makeRow()], skipped: [] }),
      });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      const body = await res.json();
      expect(body.compositeKeyType1).to.equal('all');
      expect(body.compositeKeyValue1).to.equal('all');
    });

    it('injects the baseline can_view when the request omits it', async () => {
      const created = makeRow();
      const createStub = sinon.stub().resolves({ created: [created], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      // The stored set is the request set PLUS the baseline llmo/can_view.
      expect(createStub.firstCall.args[1].grantedCapabilities)
        .to.have.members(['llmo/can_configure', 'llmo/can_view']);
    });

    it('does not duplicate can_view when the request already includes it', async () => {
      const created = makeRow();
      const createStub = sinon.stub().resolves({ created: [created], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['llmo/can_view', 'llmo/can_configure'] },
      });
      await Controller(ctx).createMapping(ctx);
      const stored = createStub.firstCall.args[1].grantedCapabilities;
      expect(stored.filter((c) => c === 'llmo/can_view')).to.have.lengthOf(1);
    });

    it('emits a create audit event (allow) on success', async () => {
      const row = makeRow();
      const { Controller, stubs } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [row], skipped: [] }),
      });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(stubs.insertFacsAccessMappingAuditEvent.calledOnce).to.be.true;
      const event = stubs.insertFacsAccessMappingAuditEvent.firstCall.args[1];
      expect(event).to.include({
        product: 'LLMO',
        operation: 'create',
        outcome: 'allow',
        mappingId: row.id,
      });
      expect(event.actorId).to.equal(CALLER_USER);
    });

    it('audits the persisted capabilities incl. the auto-injected can_view', async () => {
      const row = makeRow();
      const { Controller, stubs } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [row], skipped: [] }),
      });
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      const event = stubs.insertFacsAccessMappingAuditEvent.firstCall.args[1];
      // Records what the subject actually received, not the raw request.
      expect(event.grantedCapabilities).to.have.members([
        'llmo/can_configure',
        'llmo/can_view',
      ]);
    });

    it('still returns 201 when the audit write fails (logs a warning, not failure)', async () => {
      const row = makeRow();
      const ctx = makeContext({ body: validBody });
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [row], skipped: [] }),
        insertFacsAccessMappingAuditEvent: sinon.stub().rejects(new Error('audit table down')),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(ctx.log.warn.called).to.be.true;
    });

    it('returns 409 without changing an active duplicate that still grants capabilities', async () => {
      const existing = makeRow({ id: 'pre-existing-id' });
      const updateStub = sinon.stub().resolves(existing);
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'someone@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: sinon.stub().resolves([existing]),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(409);
      const body = await res.json();
      expect(body.message).to.contain('already grants capabilities');
      expect(body.id).to.equal('pre-existing-id');
      expect(updateStub.called).to.be.false;
      expect(existing.granted_capabilities).to.deep.equal(['llmo/can_view']);
    });

    it('refills an active duplicate whose capability set is empty', async () => {
      const existing = makeRow({
        id: 'pre-existing-id',
        granted_capabilities: [],
      });
      const updated = makeRow({
        id: 'pre-existing-id',
        granted_capabilities: ['llmo/can_configure', 'llmo/can_view'],
      });
      const updateStub = sinon.stub().resolves(updated);
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'someone@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: sinon.stub().resolves([existing]),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(200);
      expect((await res.json()).grantedCapabilities)
        .to.have.members(['llmo/can_configure', 'llmo/can_view']);
      expect(updateStub.calledOnce).to.be.true;
    });

    it('refills an active duplicate whose capability set is null', async () => {
      const existing = makeRow({
        id: 'pre-existing-id',
        granted_capabilities: null,
      });
      const updated = makeRow({
        id: 'pre-existing-id',
        granted_capabilities: ['llmo/can_configure', 'llmo/can_view'],
      });
      const updateStub = sinon.stub().resolves(updated);
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'someone@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: sinon.stub().resolves([existing]),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({
        body: { ...validBody, grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).createMapping(ctx);

      expect(res.status).to.equal(200);
      expect((await res.json()).grantedCapabilities)
        .to.have.members(['llmo/can_configure', 'llmo/can_view']);
      expect(updateStub.calledOnce).to.be.true;
    });

    it('re-looks-up the duplicate scoped by the composite qualifier (ASO)', async () => {
      const existing = makeRow({
        id: 'pre-existing-id',
        product: 'ASO',
        resource_type: 'site',
        composite_key_type_1: 'opportunity',
        composite_key_value_1: 'security',
      });
      const listStub = sinon.stub().resolves([existing]);
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'someone@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: listStub,
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(existing),
      });
      const ctx = makeContext({
        product: 'ASO',
        body: asoBody({ compositeKeyType1: 'opportunity', compositeKeyValue1: 'security' }),
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(409);
      // The conflict re-lookup MUST be scoped by the qualifier, else the POST
      // could conflict with a different-qualifier binding for the same subject+resource.
      expect(listStub.calledOnce).to.be.true;
      expect(listStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'opportunity', compositeKeyValue1: 'security',
      });
    });

    it('audits an update_capabilities event when refilling an empty row', async () => {
      const existing = makeRow({ id: 'pre-existing-id', granted_capabilities: [] });
      const { Controller, stubs } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'someone@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: sinon.stub().resolves([existing]),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(existing),
      });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(200);
      const event = stubs.insertFacsAccessMappingAuditEvent.firstCall.args[1];
      expect(event).to.include({
        product: 'LLMO',
        operation: 'update_capabilities',
        outcome: 'allow',
        mappingId: 'pre-existing-id',
      });
    });

    it('returns 409 with null id when conflict lookup misses', async () => {
      const updateStub = sinon.stub().resolves(null);
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'someone@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: sinon.stub().resolves([]),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      const body = await res.json();
      expect(res.status).to.equal(409);
      expect(body.id).to.equal(null);
      // No row id to update — the upsert update is never attempted.
      expect(updateStub.called).to.be.false;
    });

    it('returns 409 when the row is revoked between conflict and refill', async () => {
      const existing = makeRow({ id: 'pre-existing-id', granted_capabilities: [] });
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'someone@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: sinon.stub().resolves([existing]),
        // RPC finds no active row (raced revoke) → returns null.
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(null),
      });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      const body = await res.json();
      expect(res.status).to.equal(409);
      expect(body.id).to.equal('pre-existing-id');
    });

    it('returns 500 when the helper throws', async () => {
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().rejects(new Error('boom')),
      });
      const ctx = makeContext({ body: validBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(500);
    });
  });

  describe('POST /state/access-mappings/admin (adminCreateMapping)', () => {
    // A trial customer's org — deliberately DIFFERENT from the caller's tenant
    // (CALLER_ORG_BARE) so tests prove the org is taken from the payload, not
    // from authInfo.
    const TRIAL_ORG = 'TRIAL-ORG-777@AdobeOrg';
    const adminBody = {
      imsOrgId: TRIAL_ORG,
      product: 'LLMO',
      subjectType: 'user',
      subjectId: 'trial-user@AdobeID',
      resourceType: 'brand',
      resourceId: VALID_UUID_RES,
      grantedCapabilities: ['llmo/can_view'],
    };
    // Row the create helper returns — stamped with the payload org/product.
    const adminRow = () => makeRow({
      subject_id: 'trial-user@AdobeID', ims_org_id: TRIAL_ORG,
    });

    it('returns 403 when the caller is not an admin', async () => {
      const { Controller, stubs } = await loadController();
      const ctx = makeContext({ isAdmin: false, body: adminBody });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(403);
      // Denied before any DB work.
      expect(stubs.createFacsAccessMappings.called).to.be.false;
    });

    it('returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext({ isAdmin: true, body: adminBody });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(503);
    });

    it('returns 400 when body is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: null });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when product is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, product: undefined } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when product is unknown', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, product: 'BOGUS' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when imsOrgId is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, imsOrgId: '' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 for invalid group subjectId', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, subjectType: 'group' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('admin create accepts a valid group subjectId', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ subject_type: 'group', subject_id: '945801205' })],
        skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        isAdmin: true,
        body: { ...adminBody, subjectType: 'group', subjectId: '945801205' },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1].subjects).to.deep.equal([
        { type: 'group', id: '945801205' },
      ]);
    });

    it('returns 400 when subjectId is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, subjectId: '' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when user subjectId is not canonical', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, subjectId: 'noatsign' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it("returns 400 when an 'org' subjectId differs from the payload imsOrgId", async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        isAdmin: true,
        body: {
          ...adminBody, subjectType: 'org', subjectId: 'OTHER@AdobeOrg',
        },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it("accepts an 'org' subjectId equal to the payload imsOrgId (201)", async () => {
      const row = makeRow({ subject_type: 'org', subject_id: TRIAL_ORG, ims_org_id: TRIAL_ORG });
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [row], skipped: [] }),
      });
      const ctx = makeContext({
        isAdmin: true,
        body: {
          ...adminBody, subjectType: 'org', subjectId: TRIAL_ORG,
        },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
    });

    it('threads the composite qualifier into the admin create (ASO)', async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ product: 'ASO', resource_type: 'site' })], skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        isAdmin: true,
        body: {
          ...adminBody,
          product: 'ASO',
          resourceType: 'site',
          grantedCapabilities: ['aso/can_view'],
          compositeKeyType1: 'opportunity',
          compositeKeyValue1: 'security',
        },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1]).to.include({
        compositeKeyType1: 'opportunity', compositeKeyValue1: 'security',
      });
    });

    it('rejects a composite qualifier for a no-slot product on admin create (LLMO)', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        isAdmin: true,
        body: { ...adminBody, compositeKeyType1: 'opportunity', compositeKeyValue1: 'security' },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it("normalizes a bare 'org' subjectId so a bare imsOrgId + bare subjectId match (201)", async () => {
      const createStub = sinon.stub().resolves({
        created: [makeRow({ subject_type: 'org', subject_id: 'BARE-ORG@AdobeOrg', ims_org_id: 'BARE-ORG@AdobeOrg' })],
        skipped: [],
      });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        isAdmin: true,
        body: {
          ...adminBody, imsOrgId: 'BARE-ORG', subjectType: 'org', subjectId: 'BARE-ORG',
        },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      // Both values are normalized to the canonical form before compare + persist.
      expect(createStub.firstCall.args[1].imsOrgId).to.equal('BARE-ORG@AdobeOrg');
      expect(createStub.firstCall.args[1].subjects).to.deep.equal([
        { type: 'org', id: 'BARE-ORG@AdobeOrg' },
      ]);
    });

    it('returns 400 for a resourceType not valid for the product', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, resourceType: 'site' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when resourceId is empty', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, resourceId: '' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when resourceId is not a valid UUID', async () => {
      const { Controller, stubs } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, resourceId: 'not-a-uuid' } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
      // Denied before any write — no dangling reference is persisted.
      expect(stubs.createFacsAccessMappings.called).to.be.false;
    });

    it('returns 400 when grantedCapabilities is empty', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ isAdmin: true, body: { ...adminBody, grantedCapabilities: [] } });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when a granted capability is outside the payload product catalog', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        isAdmin: true, body: { ...adminBody, grantedCapabilities: ['aso/can_view'] },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('creates the binding from the PAYLOAD org + product, not from authInfo/x-product', async () => {
      const createStub = sinon.stub().resolves({ created: [adminRow()], skipped: [] });
      const { Controller, stubs } = await loadController({ createFacsAccessMappings: createStub });
      // Caller tenant is CALLER_ORG_BARE and the x-product header says ASO —
      // both MUST be ignored in favour of the payload's TRIAL_ORG / LLMO.
      const ctx = makeContext({
        isAdmin: true,
        product: 'ASO',
        imsOrgId: CALLER_ORG_BARE,
        body: adminBody,
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      const args = createStub.firstCall.args[1];
      expect(args.imsOrgId).to.equal(TRIAL_ORG);
      expect(args.product).to.equal('LLMO');
      // No manager/authority evaluation and no admin same-org resource check.
      expect(stubs.listFacsAccessMappings.called).to.be.false;
      expect(stubs.getResourceImsOrgId.called).to.be.false;
    });

    it('normalizes a bare payload imsOrgId to the canonical form', async () => {
      const createStub = sinon.stub().resolves({ created: [adminRow()], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        isAdmin: true, body: { ...adminBody, imsOrgId: 'BARE-TRIAL-ORG' },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1].imsOrgId).to.equal('BARE-TRIAL-ORG@AdobeOrg');
    });

    it('injects the baseline can_view when the request omits it', async () => {
      const createStub = sinon.stub().resolves({ created: [adminRow()], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        isAdmin: true, body: { ...adminBody, grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1].grantedCapabilities)
        .to.have.members(['llmo/can_configure', 'llmo/can_view']);
    });

    it('lets an admin grant can_manage_users (no FACS-layer gate on this surface)', async () => {
      const createStub = sinon.stub().resolves({ created: [adminRow()], skipped: [] });
      const { Controller } = await loadController({ createFacsAccessMappings: createStub });
      const ctx = makeContext({
        isAdmin: true,
        facsPermissions: [],
        body: { ...adminBody, grantedCapabilities: ['llmo/can_manage_users'] },
      });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      expect(createStub.firstCall.args[1].grantedCapabilities)
        .to.include('llmo/can_manage_users');
    });

    it('emits a create audit event stamped with the payload org + caller actor', async () => {
      const { Controller, stubs } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [adminRow()], skipped: [] }),
      });
      const ctx = makeContext({ isAdmin: true, body: adminBody });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(201);
      const event = stubs.insertFacsAccessMappingAuditEvent.firstCall.args[1];
      expect(event).to.include({
        imsOrgId: TRIAL_ORG,
        product: 'LLMO',
        operation: 'create',
        outcome: 'allow',
      });
      // Actor is the real admin caller (audit trail only).
      expect(event.actorId).to.equal(CALLER_USER);
    });

    it('upserts on an active duplicate: overwrites capabilities and returns 200', async () => {
      const existing = makeRow({ id: 'pre-existing-id', ims_org_id: TRIAL_ORG });
      const updateStub = sinon.stub().resolves(existing);
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({
          created: [],
          skipped: [{ subject: { type: 'user', id: 'trial-user@AdobeID' }, reason: 'duplicate' }],
        }),
        listFacsAccessMappings: sinon.stub().resolves([existing]),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({ isAdmin: true, body: adminBody });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(200);
      expect(updateStub.firstCall.args[1].imsOrgId).to.equal(TRIAL_ORG);
    });

    it('returns 500 when the helper throws', async () => {
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().rejects(new Error('boom')),
      });
      const ctx = makeContext({ isAdmin: true, body: adminBody });
      const res = await Controller(ctx).adminCreateMapping(ctx);
      expect(res.status).to.equal(500);
    });
  });

  describe('PATCH /state/access-mappings/:id (patchMapping)', () => {
    it('returns 400 when id is not a UUID', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ pathParams: { id: 'not-uuid' }, body: { grantedCapabilities: ['llmo/can_view'] } });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when body is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING }, body: null });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when updatedAt is not a non-empty string', async () => {
      const { Controller, stubs } = await loadController();
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'], updatedAt: null },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
      expect(stubs.getFacsAccessMappingById.called).to.be.false;
    });

    it('returns 412 when updatedAt differs by one microsecond and writes nothing', async () => {
      const existing = makeRow({ updated_at: '2026-01-01T00:00:00.123456Z' });
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(existing),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(makeRow()),
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: {
          grantedCapabilities: ['llmo/can_view'],
          updatedAt: '2026-01-01T00:00:00.123455Z',
        },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(412);
      expect((await res.json()).message).to.contain('fetch it again');
      expect(ctx.imsClient.getImsAdminOrganizations.calledOnce).to.be.true;
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
      expect(stubs.insertFacsAccessMappingAuditEvent.called).to.be.false;
    });

    it('checks membership authorization before rejecting a stale updatedAt token', async () => {
      const existing = makeRow({ updated_at: '2026-01-01T00:00:00.123456Z' });
      const updateStub = sinon.stub();
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(existing),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: {
          grantedCapabilities: ['llmo/can_view'],
          updatedAt: '2026-01-01T00:00:00.123455Z',
        },
      });
      ctx.imsClient.getImsAdminOrganizations.resolves([]);

      const res = await Controller(ctx).patchMapping(ctx);

      expect(res.status).to.equal(403);
      expect(ctx.imsClient.getImsAdminOrganizations.calledOnce).to.be.true;
      expect(updateStub.called).to.be.false;
      expect(stubs.insertFacsAccessMappingAuditEvent.called).to.be.false;
    });

    it('accepts an exact updatedAt string without losing microsecond precision', async () => {
      const currentUpdatedAt = '2026-01-01T00:00:00.123456Z';
      const updated = makeRow({
        updated_at: currentUpdatedAt,
        granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
      });
      const updateStub = sinon.stub().resolves(updated);
      const { Controller } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({ updated_at: currentUpdatedAt }),
        ),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: {
          grantedCapabilities: ['llmo/can_configure'],
          updatedAt: currentUpdatedAt,
        },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(updateStub.calledOnce).to.be.true;
    });

    it('returns 400 on invalid grantedCapabilities', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/nope'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when grantedCapabilities is not an array', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: 'llmo/can_view' },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when grantedCapabilities is empty (emptying is done via DELETE)', async () => {
      const { Controller, stubs } = await loadController({
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(makeRow()),
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: [] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('injects the baseline can_view when the request omits it', async () => {
      const updated = makeRow({ granted_capabilities: ['llmo/can_configure', 'llmo/can_view'] });
      const updateStub = sinon.stub().resolves(updated);
      const { Controller } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(makeRow()),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(updateStub.firstCall.args[1].grantedCapabilities)
        .to.have.members(['llmo/can_configure', 'llmo/can_view']);
    });

    it('returns 200 with the updated row (via the capability-edit RPC helper)', async () => {
      const updated = makeRow({ granted_capabilities: ['llmo/can_view', 'llmo/can_configure'] });
      const updateStub = sinon.stub().resolves(updated);
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(makeRow()),
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view', 'llmo/can_configure'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.grantedCapabilities).to.deep.equal(['llmo/can_view', 'llmo/can_configure']);
      // Helper invoked with org + product scope and the new capability set.
      expect(stubs.updateFacsAccessMappingCapabilities.calledOnce).to.be.true;
      const args = stubs.updateFacsAccessMappingCapabilities.firstCall.args[1];
      expect(args).to.include({ id: VALID_UUID_MAPPING, product: 'LLMO' });
      expect(args.grantedCapabilities).to.deep.equal(['llmo/can_view', 'llmo/can_configure']);
    });

    it('emits an update_capabilities audit event (allow) on success', async () => {
      const updated = makeRow({ granted_capabilities: ['llmo/can_view', 'llmo/can_configure'] });
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(makeRow()),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view', 'llmo/can_configure'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(stubs.insertFacsAccessMappingAuditEvent.calledOnce).to.be.true;
      const event = stubs.insertFacsAccessMappingAuditEvent.firstCall.args[1];
      expect(event).to.include({
        operation: 'update_capabilities',
        outcome: 'allow',
        mappingId: updated.id,
      });
      expect(event.grantedCapabilities).to.deep.equal(['llmo/can_view', 'llmo/can_configure']);
    });

    it('audits the persisted capabilities incl. the auto-injected can_view', async () => {
      const updated = makeRow({ granted_capabilities: ['llmo/can_configure', 'llmo/can_view'] });
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(makeRow()),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_configure'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      const event = stubs.insertFacsAccessMappingAuditEvent.firstCall.args[1];
      // Records what the subject actually received, not the raw request.
      expect(event.grantedCapabilities).to.have.members([
        'llmo/can_configure',
        'llmo/can_view',
      ]);
    });

    it('does not emit an audit event and still 200s when audit write fails', async () => {
      const updated = makeRow();
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const { Controller } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(makeRow()),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
        insertFacsAccessMappingAuditEvent: sinon.stub().rejects(new Error('boom')),
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(ctx.log.warn.called).to.be.true;
    });

    it('rejects adding a site-level capability to a type-scoped row (ASO)', async () => {
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({
            product: 'ASO',
            resource_type: 'site',
            composite_key_type_1: 'opportunity',
            composite_key_value_1: 'security',
          }),
        ),
      });
      const ctx = makeContext({
        product: 'ASO',
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['aso/can_configure'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
      expect((await res.json()).message).to.contain('Site-level capabilities');
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('rejects adding can_manage_users to a type-scoped row (ASO)', async () => {
      // The other site-level capability, on the PATCH path.
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({
            product: 'ASO',
            resource_type: 'site',
            composite_key_type_1: 'opportunity',
            composite_key_value_1: 'security',
          }),
        ),
      });
      const ctx = makeContext({
        product: 'ASO',
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['aso/can_manage_users'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
      expect((await res.json()).message).to.contain('Site-level capabilities');
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('rejects adding an opportunity capability to the site row (ASO)', async () => {
      // The mirror invariant on the PATCH path: the (scope,'site') row may only
      // carry site-level caps.
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({
            product: 'ASO',
            resource_type: 'site',
            composite_key_type_1: 'scope',
            composite_key_value_1: 'site',
          }),
        ),
      });
      const ctx = makeContext({
        product: 'ASO',
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['aso/can_edit'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(400);
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('allows a site-level capability when the target row is the site row (scope/site) (ASO)', async () => {
      const updated = makeRow({
        product: 'ASO',
        resource_type: 'site',
        composite_key_type_1: 'scope',
        composite_key_value_1: 'site',
        granted_capabilities: ['aso/can_configure'],
      });
      const { Controller } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({
            product: 'ASO',
            resource_type: 'site',
            composite_key_type_1: 'scope',
            composite_key_value_1: 'site',
          }),
        ),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
      });
      const ctx = makeContext({
        product: 'ASO',
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['aso/can_configure'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns 404 when no active row matched', async () => {
      const { Controller } = await loadController({
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(null),
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(404);
    });

    it('returns 500 when the RPC helper throws', async () => {
      const { Controller } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(makeRow()),
        updateFacsAccessMappingCapabilities: sinon.stub().rejects(new Error('db down')),
      });
      const ctx = makeContext({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(500);
    });
  });

  describe('DELETE /state/access-mappings/:id (deleteMapping)', () => {
    it('returns 400 when id is not a UUID', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ pathParams: { id: 'not-uuid' } });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(400);
    });

    it('empties the capability set and returns 200', async () => {
      const updated = makeRow({ granted_capabilities: [] });
      const updateStub = sinon.stub().resolves(updated);
      const { Controller } = await loadController({
        updateFacsAccessMappingCapabilities: updateStub,
      });
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING } });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.grantedCapabilities).to.deep.equal([]);
      // Empties via the capability-edit RPC with [] (no tombstone/revoke).
      expect(updateStub.firstCall.args[1].grantedCapabilities).to.deep.equal([]);
    });

    it('is idempotent: DELETE on an already-empty row returns 200 unchanged', async () => {
      const alreadyEmpty = makeRow({ granted_capabilities: [] });
      const { Controller } = await loadController({
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(alreadyEmpty),
      });
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING } });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.id).to.equal(alreadyEmpty.id);
      expect(body.grantedCapabilities).to.deep.equal([]);
      expect(body.revokedAt).to.equal(null);
    });

    it('emits an update_capabilities audit event (allow, empty caps)', async () => {
      const updated = makeRow({ granted_capabilities: [] });
      const { Controller, stubs } = await loadController({
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
      });
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING } });
      await Controller(ctx).deleteMapping(ctx);
      expect(stubs.insertFacsAccessMappingAuditEvent.calledOnce).to.be.true;
      const event = stubs.insertFacsAccessMappingAuditEvent.firstCall.args[1];
      expect(event).to.include({
        operation: 'update_capabilities',
        outcome: 'allow',
        mappingId: updated.id,
      });
      expect(event.grantedCapabilities).to.deep.equal([]);
    });

    it('returns 404 when no active row matched', async () => {
      const { Controller } = await loadController({
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(null),
      });
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING } });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(404);
    });

    it('returns 403 without can_manage_users', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        facsPermissions: [], isAdmin: false, pathParams: { id: VALID_UUID_MAPPING },
      });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(403);
    });

    it('flow 8.3: 403s when a state-layer manager targets a row on an unmanaged resource', async () => {
      const managerRow = makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: VALID_UUID_RES,
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller, stubs } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({ resource_id: 'cccccccc-cccc-4ccc-9ccc-cccccccccccc' }),
        ),
      });
      const ctx = makeContext({
        facsPermissions: [], isAdmin: false, pathParams: { id: VALID_UUID_MAPPING },
      });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(403);
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('flow 8.3: 404s when a state-layer manager targets a row that does not exist', async () => {
      const managerRow = makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: VALID_UUID_RES,
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller, stubs } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
        getFacsAccessMappingById: sinon.stub().resolves(null),
      });
      const ctx = makeContext({
        facsPermissions: [], isAdmin: false, pathParams: { id: VALID_UUID_MAPPING },
      });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(404);
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('returns 500 when the RPC helper throws', async () => {
      const { Controller } = await loadController({
        updateFacsAccessMappingCapabilities: sinon.stub().rejects(new Error('db down')),
      });
      const ctx = makeContext({ pathParams: { id: VALID_UUID_MAPPING } });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(500);
    });
  });

  describe('controller-level can_manage_users gate', () => {
    // These routes carry no ReBAC-scoped resource, so facsWrapper defers to the
    // controller when the JWT lacks the capability. The controller must enforce
    // `<product>/can_manage_users` itself (admin bypasses).
    const denyCtx = (over = {}) => makeContext({
      facsPermissions: [], isAdmin: false, ...over,
    });

    it('listMappings returns 403 without can_manage_users', async () => {
      const { Controller } = await loadController();
      const ctx = denyCtx({ queryParams: { subjectType: 'org', subjectId: CALLER_ORG_CANONICAL } });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(403);
    });

    it('listHistory returns 403 without can_manage_users', async () => {
      const { Controller } = await loadController();
      const ctx = denyCtx({ queryParams: { subjectType: 'org', subjectId: CALLER_ORG_CANONICAL } });
      const res = await Controller(ctx).listHistory(ctx);
      expect(res.status).to.equal(403);
    });

    it('createMapping returns 403 without can_manage_users', async () => {
      const { Controller } = await loadController();
      const ctx = denyCtx({
        body: {
          subjectType: 'user',
          subjectId: 'someone@AdobeID',
          resourceType: 'brand',
          resourceId: VALID_UUID_RES,
          grantedCapabilities: ['llmo/can_view'],
        },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(403);
    });

    it('patchMapping returns 403 without can_manage_users', async () => {
      const { Controller } = await loadController();
      const ctx = denyCtx({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(403);
    });

    it('admin bypasses the gate (listMappings reaches the handler)', async () => {
      const { Controller, stubs } = await loadController();
      const ctx = makeContext({
        facsPermissions: [],
        isAdmin: true,
        queryParams: { subjectType: 'org', subjectId: CALLER_ORG_CANONICAL },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
      expect(stubs.listFacsAccessMappings.called).to.be.true;
    });

    it('flow 8.3: a state-layer manager passes the gate for a resource they manage', async () => {
      // The caller's own user binding carries can_manage_users on VALID_UUID_RES.
      // A resource-scoped read on that resource is allowed.
      const managerRow = makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: VALID_UUID_RES,
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
      });
      const ctx = denyCtx({
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
    });

    it('flow 8.3: a group-held manager grant is resource-scoped', async () => {
      const managerRow = makeRow({
        subject_type: 'group',
        subject_id: '945801205',
        resource_id: VALID_UUID_RES,
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const listStub = sinon.stub().callsFake((_client, f) => (
        f.subjectType === 'group' && f.subjectIds?.includes('945801205')
          ? Promise.resolve([managerRow])
          : Promise.resolve([])
      ));
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = denyCtx({
        facsGrps: ['945801205'],
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
      expect(listStub.calledWithMatch(sinon.match.any, sinon.match({
        subjectType: 'group',
        subjectIds: ['945801205'],
      }))).to.be.true;
    });

    it('flow 8.3: a state-layer manager is denied an org-wide (subject-only) read', async () => {
      const managerRow = makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: VALID_UUID_RES,
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
      });
      const ctx = denyCtx({
        queryParams: { subjectType: 'org', subjectId: CALLER_ORG_CANONICAL },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(403);
    });

    it('flow 8.3: a state-layer manager is denied a read on a resource they do NOT manage', async () => {
      const managerRow = makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: VALID_UUID_RES,
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
      });
      const ctx = denyCtx({
        queryParams: { resourceType: 'brand', resourceId: 'cccccccc-cccc-4ccc-9ccc-cccccccccccc' },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(403);
    });

    it('flow 8.3: builds the managed set across multiple pages (no silent truncation)', async () => {
      // The manager's can_manage_users binding for VALID_UUID_RES sits on the
      // SECOND page of their bindings (row 201). resolveManageAuthority must
      // page past the first MAX_PAGE_SIZE rows to find it — otherwise a false
      // 403. The list query itself returns [] (different filters).
      const filler = Array.from({ length: 200 }, (_, i) => makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: `f${i}`,
        granted_capabilities: ['llmo/can_view'],
      }));
      const managerRow = makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: VALID_UUID_RES,
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const userBindings = [...filler, managerRow]; // 201 rows → two pages
      const listStub = sinon.stub().callsFake((_client, f) => {
        if (f.subjectType === 'user' && f.subjectId === CALLER_USER) {
          const start = f.offset ?? 0;
          return Promise.resolve(userBindings.slice(start, start + f.limit));
        }
        return Promise.resolve([]);
      });
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = denyCtx({
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(res.status).to.equal(200);
    });

    it('flow 8.3: warns (never silently truncates) when the authority page cap is hit', async () => {
      // A pathological manager whose bindings never end before MAX_AUTHORITY_PAGES.
      // The loop is bounded and logs a warning instead of looping forever.
      const fullPage = Array.from({ length: 200 }, (_, i) => makeRow({
        subject_type: 'user',
        subject_id: CALLER_USER,
        resource_id: `p${i}`,
        granted_capabilities: ['llmo/can_view'],
      }));
      const listStub = sinon.stub().callsFake((_client, f) => (
        f.subjectType === 'user' && f.subjectId === CALLER_USER
          ? Promise.resolve(fullPage)
          : Promise.resolve([])
      ));
      const { Controller } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = denyCtx({
        queryParams: { resourceType: 'brand', resourceId: VALID_UUID_RES },
      });
      const res = await Controller(ctx).listMappings(ctx);
      expect(ctx.log.warn.called).to.be.true;
      // VALID_UUID_RES is not in the (p0..p199) set → deterministic 403, no hang.
      expect(res.status).to.equal(403);
    });
  });

  describe('flow 8.3: granting can_manage_users requires FACS-layer can_manage_users', () => {
    const manageBody = {
      subjectType: 'user',
      subjectId: 'someone@AdobeID',
      resourceType: 'brand',
      resourceId: VALID_UUID_RES,
      grantedCapabilities: ['llmo/can_view', 'llmo/can_manage_users'],
    };

    it('createMapping 403s when a state-layer manager grants can_manage_users', async () => {
      // Caller passes the gate via a state-layer can_manage_users binding, but
      // may NOT mint a new manager — that requires FACS-layer authority.
      const managerRow = makeRow({
        subject_type: 'user', subject_id: CALLER_USER, granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller, stubs } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
      });
      const ctx = makeContext({ facsPermissions: [], isAdmin: false, body: manageBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(403);
      expect(stubs.createFacsAccessMappings.called).to.be.false;
    });

    it('createMapping 403s when a group-held state-layer manager grants can_manage_users', async () => {
      const managerRow = makeRow({
        subject_type: 'group',
        subject_id: '945801205',
        granted_capabilities: ['llmo/can_manage_users'],
      });
      const listStub = sinon.stub().callsFake((_client, f) => (
        f.subjectType === 'group' ? Promise.resolve([managerRow]) : Promise.resolve([])
      ));
      const { Controller, stubs } = await loadController({ listFacsAccessMappings: listStub });
      const ctx = makeContext({
        facsPermissions: [],
        facsGrps: ['945801205'],
        isAdmin: false,
        body: manageBody,
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(403);
      expect(stubs.createFacsAccessMappings.called).to.be.false;
    });

    it('createMapping allows a FACS-layer manager to grant can_manage_users', async () => {
      const created = makeRow({ granted_capabilities: ['llmo/can_view', 'llmo/can_manage_users'] });
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [created], skipped: [] }),
      });
      const ctx = makeContext({ facsPermissions: ['llmo/can_manage_users'], isAdmin: false, body: manageBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
    });

    it('patchMapping 403s when a state-layer manager ADDS can_manage_users', async () => {
      const managerRow = makeRow({
        subject_type: 'user', subject_id: CALLER_USER, granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller, stubs } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
        // Target row does NOT hold can_manage_users → the request adds it.
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({ granted_capabilities: ['llmo/can_view'] }),
        ),
      });
      const ctx = makeContext({
        facsPermissions: [],
        isAdmin: false,
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view', 'llmo/can_manage_users'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(403);
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('patchMapping lets a state-layer manager PRESERVE an unchanged can_manage_users', async () => {
      // The delta guard evaluates the transition, not the resulting state: the
      // target row already holds can_manage_users, so re-sending it (to preserve
      // it on a full-replace PATCH) while editing another cap is not a new grant.
      const managerRow = makeRow({
        subject_type: 'user', subject_id: CALLER_USER, granted_capabilities: ['llmo/can_manage_users'],
      });
      const { Controller, stubs } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow]),
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({ granted_capabilities: ['llmo/can_view', 'llmo/can_manage_users'] }),
        ),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(
          makeRow({
            granted_capabilities: [
              'llmo/can_view',
              'llmo/can_manage_users',
              'llmo/can_configure',
            ],
          }),
        ),
      });
      const ctx = makeContext({
        facsPermissions: [],
        isAdmin: false,
        pathParams: { id: VALID_UUID_MAPPING },
        body: {
          grantedCapabilities: [
            'llmo/can_view',
            'llmo/can_manage_users',
            'llmo/can_configure',
          ],
        },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(stubs.updateFacsAccessMappingCapabilities.calledOnce).to.be.true;
    });

    it('patchMapping lets a FACS-layer manager NEWLY add can_manage_users (200)', async () => {
      // delta=true (existing row lacks the cap) but the caller HAS FACS-layer
      // manage authority, so the add is permitted — the positive counterpart to
      // the state-layer-manager 403.
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(
          makeRow({ granted_capabilities: ['llmo/can_view'] }),
        ),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(
          makeRow({ granted_capabilities: ['llmo/can_view', 'llmo/can_manage_users'] }),
        ),
      });
      const ctx = makeContext({
        facsPermissions: ['llmo/can_manage_users'],
        isAdmin: false,
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view', 'llmo/can_manage_users'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      expect(stubs.updateFacsAccessMappingCapabilities.calledOnce).to.be.true;
    });

    it('a FACS-layer manager may grant can_manage_users', async () => {
      const created = makeRow({ granted_capabilities: ['llmo/can_manage_users'] });
      const { Controller } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [created], skipped: [] }),
      });
      const ctx = makeContext({
        // FACS-layer can_manage_users holder (not an internal admin) — the only
        // caller permitted to grant can_manage_users (hybrid-model §8.3).
        facsPermissions: ['llmo/can_manage_users'],
        isAdmin: false,
        body: { ...manageBody, grantedCapabilities: ['llmo/can_manage_users'] },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
    });
  });

  describe('internal admins are scoped to their own org for writes', () => {
    const adminWriteBody = {
      subjectType: 'user',
      subjectId: 'someone@AdobeID',
      resourceType: 'brand',
      resourceId: VALID_UUID_RES,
      grantedCapabilities: ['llmo/can_view'],
    };

    it('createMapping succeeds (201) when the resource belongs to the admin\'s org', async () => {
      const created = makeRow();
      const { Controller, stubs } = await loadController({
        createFacsAccessMappings: sinon.stub().resolves({ created: [created], skipped: [] }),
        // Resource resolves to the caller's own org.
        getResourceImsOrgId: sinon.stub().resolves(CALLER_ORG_CANONICAL),
      });
      const ctx = makeContext({ isAdmin: true, body: adminWriteBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
      expect(stubs.getResourceImsOrgId.calledWithMatch(sinon.match.any, {
        resourceType: 'brand', resourceId: VALID_UUID_RES,
      })).to.be.true;
    });

    it('createMapping returns 403 when the resource belongs to another org', async () => {
      const { Controller, stubs } = await loadController({
        getResourceImsOrgId: sinon.stub().resolves('OTHER-ORG-999@AdobeOrg'),
      });
      const ctx = makeContext({ isAdmin: true, body: adminWriteBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(403);
      // Denied before any write.
      expect(stubs.createFacsAccessMappings.called).to.be.false;
    });

    it('createMapping returns 403 (fail-closed) when the resource is unknown', async () => {
      const { Controller, stubs } = await loadController({
        getResourceImsOrgId: sinon.stub().resolves(null),
      });
      const ctx = makeContext({ isAdmin: true, body: adminWriteBody });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(403);
      expect(stubs.createFacsAccessMappings.called).to.be.false;
    });

    it('patchMapping is allowed for an admin (org-scoped by the RPC)', async () => {
      const updated = makeRow();
      const { Controller, stubs } = await loadController({
        getFacsAccessMappingById: sinon.stub().resolves(makeRow()),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
      });
      const ctx = makeContext({
        isAdmin: true,
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
      // No resource-org lookup on PATCH — the RPC's ims_org_id filter scopes it.
      expect(stubs.getResourceImsOrgId.called).to.be.false;
    });

    it('deleteMapping (revoke access) is allowed for an admin (org-scoped by the RPC)', async () => {
      const updated = makeRow({ granted_capabilities: [] });
      const { Controller } = await loadController({
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
      });
      const ctx = makeContext({
        isAdmin: true,
        pathParams: { id: VALID_UUID_MAPPING },
      });
      const res = await Controller(ctx).deleteMapping(ctx);
      expect(res.status).to.equal(200);
    });
  });

  describe('flow 8.3: state-layer managers are scoped to resources they manage', () => {
    const MANAGED = VALID_UUID_RES;
    const UNMANAGED = 'cccccccc-cccc-4ccc-9ccc-cccccccccccc';
    // The caller manages MANAGED via a state-layer can_manage_users binding.
    const managerRow = () => makeRow({
      subject_type: 'user',
      subject_id: CALLER_USER,
      resource_id: MANAGED,
      granted_capabilities: ['llmo/can_manage_users'],
    });
    const stateMgrCtx = (over = {}) => makeContext({
      facsPermissions: [], isAdmin: false, ...over,
    });

    it('createMapping allows a binding on a managed resource', async () => {
      const created = makeRow({ resource_id: MANAGED });
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow()]),
        createFacsAccessMappings: sinon.stub().resolves({ created: [created], skipped: [] }),
      });
      const ctx = stateMgrCtx({
        body: {
          subjectType: 'user',
          subjectId: 'grantee@AdobeID',
          resourceType: 'brand',
          resourceId: MANAGED,
          grantedCapabilities: ['llmo/can_view'],
        },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(201);
    });

    it('createMapping 403s on a resource the caller does NOT manage', async () => {
      const { Controller, stubs } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow()]),
      });
      const ctx = stateMgrCtx({
        body: {
          subjectType: 'user',
          subjectId: 'grantee@AdobeID',
          resourceType: 'brand',
          resourceId: UNMANAGED,
          grantedCapabilities: ['llmo/can_view'],
        },
      });
      const res = await Controller(ctx).createMapping(ctx);
      expect(res.status).to.equal(403);
      expect(stubs.createFacsAccessMappings.called).to.be.false;
    });

    it('patchMapping allows editing a binding on a managed resource', async () => {
      const updated = makeRow({ resource_id: MANAGED, granted_capabilities: ['llmo/can_view'] });
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow()]),
        getFacsAccessMappingById: sinon.stub().resolves(makeRow({ resource_id: MANAGED })),
        updateFacsAccessMappingCapabilities: sinon.stub().resolves(updated),
      });
      const ctx = stateMgrCtx({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(200);
    });

    it('patchMapping 403s when the target row is on an unmanaged resource', async () => {
      const { Controller, stubs } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow()]),
        getFacsAccessMappingById: sinon.stub().resolves(makeRow({ resource_id: UNMANAGED })),
      });
      const ctx = stateMgrCtx({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(403);
      expect(stubs.updateFacsAccessMappingCapabilities.called).to.be.false;
    });

    it('patchMapping 404s when the target row does not exist', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow()]),
        getFacsAccessMappingById: sinon.stub().resolves(null),
      });
      const ctx = stateMgrCtx({
        pathParams: { id: VALID_UUID_MAPPING },
        body: { grantedCapabilities: ['llmo/can_view'] },
      });
      const res = await Controller(ctx).patchMapping(ctx);
      expect(res.status).to.equal(404);
    });

    it('getAuditLogs 403s for a state-layer manager (org-wide read is FACS-only)', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([managerRow()]),
      });
      const ctx = stateMgrCtx({ pathParams: { organizationId: '99999999-8888-4777-9666-555555555555' } });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(403);
    });
  });

  describe('GET /product/capabilities', () => {
    it('returns 400 when x-product is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ product: null });
      const res = await Controller(ctx).getProductCapabilities(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns the sorted catalog for LLMO', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext();
      const res = await Controller(ctx).getProductCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.product).to.equal('LLMO');
      expect(body.capabilities).to.include('llmo/can_view');
      expect(body.capabilities).to.include('llmo/can_manage_users');
      // Sorted, deduplicated.
      const sorted = [...body.capabilities].sort();
      expect(body.capabilities).to.deep.equal(sorted);
      expect(new Set(body.capabilities).size).to.equal(body.capabilities.length);
    });

    it('flow 8.3: omits can_manage_users for a non-FACS-manager caller', async () => {
      // A state-layer manager (or any non-FACS caller) may assign every
      // capability EXCEPT can_manage_users — only FACS managers mint managers.
      const { Controller } = await loadController();
      const ctx = makeContext({ facsPermissions: [], isAdmin: false });
      const res = await Controller(ctx).getProductCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.capabilities).to.include('llmo/can_view');
      expect(body.capabilities).to.not.include('llmo/can_manage_users');
    });

    it('flow 8.3: includes can_manage_users for a FACS-manager caller', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ facsPermissions: ['llmo/can_manage_users'], isAdmin: false });
      const res = await Controller(ctx).getProductCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.capabilities).to.include('llmo/can_manage_users');
    });

    it('returns the catalog for ASO', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ product: 'ASO' });
      const res = await Controller(ctx).getProductCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.product).to.equal('ASO');
      // Catalog is sourced from PRODUCTS_CAPABILITIES, not derived from
      // PRODUCTS_ROUTES values. The full ASO catalog is surfaced even when
      // a capability has no route consumers today.
      expect(body.capabilities).to.include.members([
        'aso/can_view',
        'aso/can_edit',
        'aso/can_deploy',
        'aso/can_configure',
        'aso/can_manage_users',
      ]);
    });
  });

  describe('GET /user/capabilities/:resourceId', () => {
    it('returns 503 when postgrest is unavailable', async () => {
      const { Controller } = await loadController({
        requirePostgrestForFacsMappings: () => ({ status: 503 }),
      });
      const ctx = makeContext({ pathParams: { resourceId: VALID_UUID_RES } });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(503);
    });

    it('returns 400 when x-product is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ product: null, pathParams: { resourceId: VALID_UUID_RES } });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 403 when caller has no IMS org', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ imsOrgId: null, pathParams: { resourceId: VALID_UUID_RES } });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(403);
    });

    it('returns 400 when resourceId is missing', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ pathParams: {} });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 400 when the product has no FACS resources (ACO)', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ product: 'ACO', pathParams: { resourceId: VALID_UUID_RES } });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(400);
    });

    it('unions JWT facs_permissions, user state, and org state with provenance', async () => {
      const userRow = makeRow({
        subject_type: 'user', subject_id: CALLER_USER, granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
      });
      const orgRow = makeRow({
        subject_type: 'org', subject_id: CALLER_ORG_CANONICAL, granted_capabilities: ['llmo/can_view', 'llmo/can_onboard'],
      });
      const stub = sinon.stub();
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'user' })).resolves([userRow]);
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'org' })).resolves([orgRow]);
      const { Controller } = await loadController({ listFacsAccessMappings: stub });
      const ctx = makeContext({
        pathParams: { resourceId: VALID_UUID_RES },
        facsPermissions: ['llmo/can_view', 'aso/can_view'],
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.resourceType).to.equal('brand');
      expect(body.capabilities).to.include.members([
        'llmo/can_view', 'llmo/can_configure', 'llmo/can_onboard',
      ]);
      expect(body.provenance['llmo/can_view']).to.include.members(['jwt', 'state:user', 'state:org']);
      expect(body.provenance['llmo/can_configure']).to.deep.equal(['state:user']);
      expect(body.provenance['llmo/can_onboard']).to.deep.equal(['state:org']);
      // Cross-product JWT permissions are filtered out.
      expect(body.capabilities.some((c) => c.startsWith('aso/'))).to.be.false;
    });

    it('unions group state grants with state:group provenance', async () => {
      const groupRow = makeRow({
        subject_type: 'group',
        subject_id: '945801205',
        granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
      });
      const stub = sinon.stub();
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'user' })).resolves([]);
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'org' })).resolves([]);
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'group' })).resolves([groupRow]);
      const { Controller } = await loadController({ listFacsAccessMappings: stub });
      const ctx = makeContext({
        pathParams: { resourceId: VALID_UUID_RES },
        facsPermissions: [],
        facsGrps: ['945801205', 'not-numeric', '945801205'],
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.provenance['llmo/can_configure']).to.deep.equal(['state:group']);
      expect(stub.calledWithMatch(sinon.match.any, sinon.match({
        subjectType: 'group',
        subjectIds: ['945801205'],
      }))).to.be.true;
    });

    it('skips the user-state query when no caller sub is available', async () => {
      const orgRow = makeRow({
        subject_type: 'org', subject_id: CALLER_ORG_CANONICAL, granted_capabilities: ['llmo/can_view'],
      });
      const stub = sinon.stub().resolves([orgRow]);
      const { Controller } = await loadController({ listFacsAccessMappings: stub });
      const ctx = makeContext({
        callerSub: null, pathParams: { resourceId: VALID_UUID_RES }, facsPermissions: [],
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      const body = await res.json();
      expect(res.status).to.equal(200);
      expect(body.capabilities).to.deep.equal(['llmo/can_view']);
      expect(body.provenance['llmo/can_view']).to.deep.equal(['state:org']);
    });

    it('returns 500 when state-layer lookup throws', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().rejects(new Error('boom')),
      });
      const ctx = makeContext({ pathParams: { resourceId: VALID_UUID_RES } });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(500);
    });

    it('handles a row whose granted_capabilities is null', async () => {
      const orgRow = makeRow({
        subject_type: 'org', subject_id: CALLER_ORG_CANONICAL, granted_capabilities: null,
      });
      const stub = sinon.stub().resolves([orgRow]);
      const { Controller } = await loadController({ listFacsAccessMappings: stub });
      const ctx = makeContext({
        pathParams: { resourceId: VALID_UUID_RES },
        facsPermissions: [123, null], // non-string facs perms are ignored
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.capabilities).to.deep.equal([]);
    });

    it('groups ASO opportunity caps by type and separates site-level caps', async () => {
      const allRow = makeRow({
        product: 'ASO',
        resource_type: 'site',
        subject_type: 'user',
        subject_id: CALLER_USER,
        composite_key_value_1: 'all',
        granted_capabilities: ['aso/can_view', 'aso/can_manage_users'],
      });
      const altRow = makeRow({
        product: 'ASO',
        resource_type: 'site',
        subject_type: 'user',
        subject_id: CALLER_USER,
        composite_key_value_1: 'alt-text',
        granted_capabilities: ['aso/can_view', 'aso/can_edit'],
      });
      const stub = sinon.stub();
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'user' })).resolves([allRow, altRow]);
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'org' })).resolves([]);
      const { Controller } = await loadController({ listFacsAccessMappings: stub });
      const ctx = makeContext({
        product: 'ASO',
        pathParams: { resourceId: VALID_UUID_RES },
        queryParams: { resourceType: 'site' },
        facsPermissions: [],
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      // Site-level cap pulled out of the opportunity buckets entirely.
      expect(body.siteCapabilities).to.deep.equal(['aso/can_manage_users']);
      expect(body.opportunityCapabilities.all).to.deep.equal(['aso/can_view']);
      expect(body.opportunityCapabilities['alt-text']).to.deep.equal([
        'aso/can_edit', 'aso/can_view',
      ]);
      // Flat view unchanged (back-compat).
      expect(body.capabilities).to.include.members([
        'aso/can_edit', 'aso/can_manage_users', 'aso/can_view',
      ]);
    });

    it('routes a site-level cap on a type-scoped row into siteCapabilities (qualifier-agnostic)', async () => {
      const legacyRow = makeRow({
        product: 'ASO',
        resource_type: 'site',
        subject_type: 'user',
        subject_id: CALLER_USER,
        composite_key_value_1: 'alt-text',
        granted_capabilities: ['aso/can_manage_users'],
      });
      const stub = sinon.stub();
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'user' })).resolves([legacyRow]);
      stub.withArgs(sinon.match.any, sinon.match({ subjectType: 'org' })).resolves([]);
      const { Controller } = await loadController({ listFacsAccessMappings: stub });
      const ctx = makeContext({
        product: 'ASO',
        pathParams: { resourceId: VALID_UUID_RES },
        queryParams: { resourceType: 'site' },
        facsPermissions: [],
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      const body = await res.json();
      expect(body.siteCapabilities).to.deep.equal(['aso/can_manage_users']);
      // Not leaked into the type bucket it happened to be stored on.
      expect(body.opportunityCapabilities['alt-text']).to.be.undefined;
    });

    it('folds JWT facs_permissions into the all bucket and site caps (ASO)', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([]),
      });
      const ctx = makeContext({
        product: 'ASO',
        pathParams: { resourceId: VALID_UUID_RES },
        queryParams: { resourceType: 'site' },
        facsPermissions: ['aso/can_edit', 'aso/can_manage_users'],
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      const body = await res.json();
      expect(body.siteCapabilities).to.deep.equal(['aso/can_manage_users']);
      expect(body.opportunityCapabilities.all).to.deep.equal(['aso/can_edit']);
    });

    it('omits the two-tier fields for a non-composite product (LLMO)', async () => {
      // LLMO has no opportunity-type qualifier, so the bucketed fields would be
      // misleading — only the flat `capabilities` is returned.
      const { Controller } = await loadController({
        listFacsAccessMappings: sinon.stub().resolves([]),
      });
      const ctx = makeContext({
        pathParams: { resourceId: VALID_UUID_RES },
        facsPermissions: ['llmo/can_manage_users'],
      });
      const res = await Controller(ctx).getUserCapabilities(ctx);
      const body = await res.json();
      expect(body.capabilities).to.include('llmo/can_manage_users');
      expect(body.siteCapabilities).to.be.undefined;
      expect(body.opportunityCapabilities).to.be.undefined;
    });
  });

  describe('site-level capability set integrity', () => {
    it('every site-level capability exists in the product catalog (composite products)', () => {
      // Drift guard: if siteLevelCapabilities and the product catalog diverge, a
      // site-level cap could reference a name the product does not actually grant.
      const compositeProducts = Object.keys(PRODUCTS_CAPABILITIES).filter(
        (product) => productHasCompositeSlots(product),
      );
      expect(compositeProducts).to.not.be.empty;
      for (const product of compositeProducts) {
        const catalog = new Set(PRODUCTS_CAPABILITIES[product]);
        for (const cap of siteLevelCapabilities(product)) {
          expect(catalog.has(cap), `${cap} missing from ${product} catalog`).to
            .be.true;
        }
      }
    });
  });

  describe('GET /organizations/:organizationId/permission/audit-logs (getAuditLogs)', () => {
    const ORG_ID = '99999999-8888-4777-9666-555555555555';
    const MANAGE = ['llmo/can_manage_users'];
    const orgWithImsOrg = (imsOrg) => ({ getImsOrgId: () => imsOrg });

    it('returns 403 when caller is not admin and lacks can_manage_users', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ pathParams: { organizationId: ORG_ID }, facsPermissions: [] });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(403);
    });

    it('returns 400 for an invalid organizationId', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ pathParams: { organizationId: 'not-a-uuid' }, facsPermissions: MANAGE });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(400);
    });

    it('returns 404 when the organization is not found', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        pathParams: { organizationId: ORG_ID }, facsPermissions: MANAGE, organization: null,
      });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(404);
    });

    it("returns 403 when the org's IMS org differs from the caller's (cross-org)", async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        pathParams: { organizationId: ORG_ID },
        facsPermissions: MANAGE,
        organization: orgWithImsOrg('OTHER-ORG'),
      });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(403);
    });

    it('returns 200 with mapped audit events for the caller\'s own org', async () => {
      const rows = [{
        id: 'e1',
        created_at: '2026-06-15T00:00:00Z',
        request_id: 'r1',
        ims_org_id: CALLER_ORG_CANONICAL,
        actor_id: 'admin@AdobeID',
        operation: 'create',
        outcome: 'allow',
        status_code: 201,
        resource_type: 'brand',
        resource_id: 'b1',
        product: 'LLMO',
        granted_capabilities: ['llmo/can_view'],
      }];
      const auditStub = sinon.stub().resolves(rows);
      const { Controller, stubs } = await loadController({
        listFacsAccessMappingAuditEvents: auditStub,
      });
      const ctx = makeContext({
        pathParams: { organizationId: ORG_ID },
        facsPermissions: MANAGE,
        organization: orgWithImsOrg(CALLER_ORG_BARE),
      });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.items).to.have.lengthOf(1);
      expect(body.items[0]).to.include({
        id: 'e1', actorId: 'admin@AdobeID', operation: 'create', outcome: 'allow',
      });
      // Queried with the RESOLVED org's IMS id (not the path UUID) + product.
      const args = stubs.listFacsAccessMappingAuditEvents.firstCall.args[1];
      expect(args).to.include({ imsOrgId: CALLER_ORG_CANONICAL, product: 'LLMO' });
    });

    it('admin may read another org\'s audit (tenant check bypassed)', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappingAuditEvents: sinon.stub().resolves([]),
      });
      const ctx = makeContext({
        pathParams: { organizationId: ORG_ID },
        isAdmin: true,
        facsPermissions: [],
        organization: orgWithImsOrg('OTHER-ORG'),
      });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(200);
    });

    it('returns 500 when the organization lookup throws', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({ pathParams: { organizationId: ORG_ID }, facsPermissions: MANAGE });
      ctx.dataAccess.Organization.findById = sinon.stub().rejects(new Error('db down'));
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(500);
    });

    it('returns 404 when the organization has no IMS org', async () => {
      const { Controller } = await loadController();
      const ctx = makeContext({
        pathParams: { organizationId: ORG_ID },
        facsPermissions: MANAGE,
        organization: orgWithImsOrg(null),
      });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(404);
    });

    it('returns 500 when the audit query throws', async () => {
      const { Controller } = await loadController({
        listFacsAccessMappingAuditEvents: sinon.stub().rejects(new Error('boom')),
      });
      const ctx = makeContext({
        pathParams: { organizationId: ORG_ID },
        facsPermissions: MANAGE,
        organization: orgWithImsOrg(CALLER_ORG_BARE),
      });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(500);
    });

    it('returns a cursor when more rows are available than the page size', async () => {
      const rows = [
        {
          id: 'e1', created_at: 't2', operation: 'create', outcome: 'allow',
        },
        {
          id: 'e2', created_at: 't1', operation: 'revoke', outcome: 'allow',
        },
      ];
      const { Controller } = await loadController({
        listFacsAccessMappingAuditEvents: sinon.stub().resolves(rows),
      });
      const ctx = makeContext({
        pathParams: { organizationId: ORG_ID },
        facsPermissions: MANAGE,
        organization: orgWithImsOrg(CALLER_ORG_BARE),
        queryParams: { limit: '1' },
      });
      const res = await Controller(ctx).getAuditLogs(ctx);
      expect(res.status).to.equal(200);
      const body = await res.json();
      expect(body.items).to.have.lengthOf(1);
      expect(body.cursor).to.not.equal(null);
    });
  });
});
