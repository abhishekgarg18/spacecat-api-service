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

import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import sinon from 'sinon';
import { exportSPKI, generateKeyPair } from 'jose';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createSelfServiceAuthorizer } from '../../../src/feature-flag-service/auth/self-service.js';
import { createManagementAuthorizer } from '../../../src/feature-flag-service/auth/management.js';
import { createCapabilityAuthorizer, supportedCapability } from '../../../src/feature-flag-service/auth/capabilities.js';
import {
  fixture, policy, ORG, BRAND, SITE, FLAG, PREFIX, IMS, INTERNAL, SUBJECT, NAME,
} from './helpers.js';

describe('dynamic exact-scope self-service authorization', () => {
  let sandbox;
  let keys;
  let f;
  let readPolicy;
  let current;
  let authorizeChoice;
  let principal;
  let request;
  let validateBasis;
  before(async () => {
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
    const schemas = JSON.parse(readFileSync(new URL('../../../docs/feature-flag-service/contracts/v1/schemas.json', import.meta.url), 'utf8'));
    const ajv = new Ajv2020({ allErrors: true });
    addFormats(ajv);
    ajv.addSchema(schemas);
    validateBasis = ajv.compile({ $ref: `${schemas.$id}#/$defs/PolicyBasis` });
  });
  beforeEach(async () => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
    principal = await f.authenticate();
    current = policy();
    readPolicy = sandbox.stub().callsFake(async () => current);
    authorizeChoice = createSelfServiceAuthorizer({
      readPolicy, authorizeContext: f.authorizeContext, authorizeCapability: f.authorizeCapability,
    });
    request = {
      name: NAME, target: { organizationId: ORG, brandId: BRAND }, command: { value: true },
    };
  });
  afterEach(() => sandbox.restore());

  it('pins exactly the v1 capability subset, not new catalogue entries or implied hierarchy', () => {
    const expected = [
      'llmo/can_view', 'llmo/can_configure', 'llmo/can_onboard',
      'llmo/can_deploy', 'llmo/can_manage_users', 'aso/can_view',
      'aso/can_edit', 'aso/can_configure', 'aso/can_deploy', 'aso/can_manage_users',
    ];
    expected.forEach((capability) => expect(supportedCapability(capability)).to.equal(true));
    for (const capability of [
      null, 'llmo/can_view_workspace', 'llmo/can_edit_workspace',
      'llmo/can_configure/extra', 'LLMO/can_view', 'can_view', 'other/can_view',
      '__proto__/can_view', 'constructor/can_view', 'toString/can_view',
    ]) {
      expect(supportedCapability(capability)).to.equal(false);
    }
  });

  ['__proto__', 'constructor', 'toString'].forEach((namespace) => {
    const capability = `${namespace}/can_view`;
    it(`rejects ${capability} through the public capability authorizer with 400`, async () => {
      const error = await f.authorizeCapability(principal, {}, capability, 'brand')
        .then(() => null, (failure) => failure);
      expect(error).to.have.property('code', 'INVALID_CAPABILITY');
      expect(error).to.have.property('status', 400);
      expect(f.getMapping).not.called;
      expect(f.from).not.called;
    });

    it(`rejects ${capability} as an unsupported self-service policy with 403`, async () => {
      current.selfService.requiredCapability = capability;
      const error = await authorizeChoice(principal, request)
        .then(() => null, (failure) => failure);
      expect(error).to.have.property('code', 'POLICY_UNMAPPED');
      expect(error).to.have.property('status', 403);
      expect(readPolicy).calledOnce;
      expect(f.getMapping).calledOnce;
      expect(f.getMapping).calledWithMatch({ capability: 'llmo/can_view' });
      expect(f.context.featureFlags.evaluate).not.called;
    });
  });

  [{ value: true }, { value: false }, { reset: true }].forEach((command) => {
    it(`uses the same current capability and policy dependency for ${JSON.stringify(command)}`, async () => {
      const decision = await authorizeChoice(principal, { ...request, command });
      expect(decision.actor).to.deep.equal({ kind: 'human', subjectId: SUBJECT });
      expect(decision.parent).to.deep.equal({ flagId: FLAG, editVersion: '9007199254740993' });
      expect(decision.policyBasis).to.deep.equal({
        source: 'prefix',
        requiredCapability: 'llmo/can_configure',
        flagWritePolicyVersion: '9223372036854775807',
        prefixId: PREFIX,
        prefixPolicyVersion: '7',
      });
      expect(validateBasis(decision.policyBasis)).to.equal(true);
      expect(decision).not.to.have.property('value');
      expect(readPolicy).calledOnceWithExactly({ name: NAME, target: request.target });
      expect(f.getMapping).calledWithMatch({ capability: 'llmo/can_configure', scope: 'brand' });
      expect(f.context.featureFlags.evaluate).not.called;
      expect(f.ldFactory).not.called;
      expect(decision.permission).to.deep.equal({
        capability: 'llmo/can_configure', mappingApprovalReference: 'test-mapping-only',
      });
    });
  });

  it('resolves live prefix defaults every request, with versions for SQL revalidation', async () => {
    const first = await authorizeChoice(principal, request);
    current.prefix.selfServiceDefaults.defaultCapability = 'can_deploy';
    current.prefix.policyVersion = '8';
    await expect(authorizeChoice(principal, request)).rejectedWith('FORBIDDEN');
    expect(first.policyBasis.prefixPolicyVersion).to.equal('7');
    current.prefix.selfServiceDefaults.defaultCapability = 'can_view';
    const next = await authorizeChoice(principal, request);
    expect(next.policyBasis.requiredCapability).to.equal('llmo/can_view');
    expect(next.policyBasis.prefixPolicyVersion).to.equal('8');
    expect(readPolicy).calledThrice;
    expect(f.getMapping).calledWithMatch({ capability: 'llmo/can_deploy' });
  });

  it('overrides do not depend on prefix versions; clearing override resumes inheritance', async () => {
    current.selfService.requiredCapability = 'llmo/can_view';
    delete current.prefix;
    const override = await authorizeChoice(principal, request);
    expect(override.policyBasis.source).to.equal('override');
    expect(override.policyBasis).not.to.have.property('prefixId');
    expect(override.policyBasis).not.to.have.property('prefixPolicyVersion');
    expect(validateBasis(override.policyBasis)).to.equal(true);
    delete current.selfService.requiredCapability;
    await expect(authorizeChoice(principal, request)).rejectedWith('POLICY_UNMAPPED');
    current.prefix = policy().prefix;
    current.prefix.active = false;
    expect((await authorizeChoice(principal, request)).policyBasis.source).to.equal('prefix');
  });

  [
    { selfService: undefined },
    { selfService: { scope: 'organization' } },
    { type: 'string' },
    { type: 'int' },
  ].forEach((change, index) => {
    it(`rejects inactive/wrong scope or non-Boolean policy ${index}, equally for all commands`, async () => {
      Object.assign(current, change);
      for (const command of [{ value: true }, { value: false }, { reset: true }]) {
        // eslint-disable-next-line no-await-in-loop
        await expect(authorizeChoice(principal, { ...request, command })).rejectedWith('FORBIDDEN');
      }
      expect(f.getMapping).not.calledWithMatch({ capability: 'llmo/can_configure' });
    });
  });

  [
    {}, { value: null }, { value: 'false' }, { reset: false },
    { value: true, reset: true }, { value: true, requiredCapability: 'llmo/can_view' },
    { value: true, managed: false }, { disabled: true }, [],
  ].forEach((command, index) => {
    it(`rejects invalid/customer-selected management command ${index} before metadata access`, async () => {
      await expect(authorizeChoice(principal, { ...request, command })).rejectedWith('INVALID_REQUEST');
      expect(readPolicy).not.called;
      expect(f.from).not.called;
    });
  });

  it('does not select requirements from flag spelling, product header, or targeting labels', async () => {
    current.name = 'groups';
    request.name = 'groups';
    f.context.pathInfo.headers['x-product'] = 'aso';
    const decision = await authorizeChoice(principal, request);
    expect(decision.policyBasis.requiredCapability).to.equal('llmo/can_configure');
    await expect(authorizeChoice(principal, {
      ...request, target: { ...request.target, productCode: 'aso' },
    })).rejectedWith('INVALID_CONTEXT');
  });

  it('denies missing/cleared/unsupported effective policies and invalid override null without fallback', async () => {
    for (const defaults of [null, { capabilityNamespace: 'unknown', defaultCapability: 'can_view' }]) {
      current.prefix.selfServiceDefaults = defaults;
      // eslint-disable-next-line no-await-in-loop
      await expect(authorizeChoice(principal, request)).rejectedWith('POLICY_UNMAPPED');
    }
    current.prefix = policy().prefix;
    current.selfService.requiredCapability = null;
    await expect(authorizeChoice(principal, request)).rejectedWith('POLICY_UNMAPPED');
    current.selfService.requiredCapability = 'llmo/can_view_workspace';
    await expect(authorizeChoice(principal, request)).rejectedWith('POLICY_UNMAPPED');
  });

  it('rejects unsupported/missing capability/scope mappings and never expands one brand/site to org', async () => {
    f.getMapping.resolves(null);
    await expect(authorizeChoice(principal, request)).rejectedWith('POLICY_UNMAPPED');
    current.selfService = { scope: 'organization' };
    const orgChoice = { ...request, target: { organizationId: ORG } };
    await expect(authorizeChoice(principal, orgChoice)).rejectedWith('POLICY_UNMAPPED');
    current.selfService = { scope: 'brand', requiredCapability: 'aso/can_configure' };
    f.getMapping.callsFake(async ({ principal: actor, capability, scope }) => ({
      approvalReference: 'test-mapping',
      grantModel: actor.grantModel,
      scope,
      capability,
      resourceType: scope,
      grantSources: ['session'],
    }));
    await expect(authorizeChoice(principal, request)).rejectedWith('POLICY_UNMAPPED');
    await expect(authorizeChoice(principal, {
      ...request, target: { organizationId: ORG, siteId: SITE },
    })).rejectedWith('INVALID_CONTEXT');
  });

  it('requires a separately approved exact-org checker, never an org member or generic-admin shortcut', async () => {
    current.selfService = { scope: 'organization' };
    const checker = sandbox.stub().resolves(false);
    const capability = createCapabilityAuthorizer({
      getMapping: f.getMapping, checkOrganizationCapability: checker,
    });
    const authorizer = createSelfServiceAuthorizer({
      readPolicy, authorizeContext: f.authorizeContext, authorizeCapability: capability,
    });
    const orgChoice = { ...request, target: { organizationId: ORG } };
    await expect(authorizer(principal, orgChoice)).rejectedWith('FORBIDDEN');
    expect(checker).calledOnce;
    expect(checker).calledWithMatch({
      organization: f.organization, capability: 'llmo/can_configure',
    });
    checker.resolves(true);
    expect((await authorizer(principal, orgChoice)).target).to.deep.equal(orgChoice.target);
    checker.rejects(new Error('mapping authority outage'));
    await expect(authorizer(principal, orgChoice)).rejectedWith('AUTHORIZATION_UNAVAILABLE');
  });

  ['staff', 'legacy'].forEach((grantModel) => {
    it(`does not equate ${grantModel}/generic-admin identity with a FACS resource grant`, async () => {
      f.session.grantModel = grantModel;
      const actor = await f.authenticate({ is_admin: true, is_llmo_administrator: true });
      await expect(authorizeChoice(actor, request)).rejectedWith('POLICY_UNMAPPED');
    });
  });

  it('queries real complete state grants for exactly the capability/resource/subject/org, and rechecks revocation', async () => {
    principal = await f.authenticate({ facs_permissions: [] });
    f.rows.facs_access_mappings.push({
      id: 'resource-grant',
      ims_org_id: IMS,
      product: 'LLMO',
      subject_type: 'user',
      subject_id: SUBJECT,
      resource_type: 'brand',
      resource_id: BRAND,
      composite_key_type_1: 'all',
      composite_key_value_1: 'all',
      granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
      revoked_at: null,
    });
    await authorizeChoice(principal, request);
    const query = f.queries.find((q) => q.table === 'facs_access_mappings'
      && q.filters.subject_type === 'user');
    expect(query.filters).to.deep.equal({
      ims_org_id: IMS,
      product: 'LLMO',
      resource_type: 'brand',
      resource_id: BRAND,
      subject_type: 'user',
      subject_id: SUBJECT,
      revoked_at: null,
      composite_key_type_1: 'all',
      composite_key_value_1: 'all',
    });
    expect(query.range).calledWithExactly(0, 49);
    f.rows.facs_access_mappings[0].revoked_at = '2026-11-13T00:00:00.000Z';
    await expect(authorizeChoice(principal, request)).rejectedWith('FORBIDDEN');
    // Second request denied by current target read, before policy read.
    expect(readPolicy).calledOnce;
  });

  it('does not imply configure from manage_users or any higher-looking permission', async () => {
    principal = await f.authenticate({ facs_permissions: ['llmo/can_view', 'llmo/can_manage_users'] });
    await expect(authorizeChoice(principal, request)).rejectedWith('FORBIDDEN');
  });

  it('never accepts malformed grant-source mappings as a session/state allow', async () => {
    f.getMapping.callsFake(async ({ principal: actor, capability, scope }) => ({
      approvalReference: 'test-malformed',
      grantModel: actor.grantModel,
      scope,
      capability,
      resourceType: scope,
      grantSources: 'session,state',
    }));
    await expect(authorizeChoice(principal, request)).rejectedWith('POLICY_UNMAPPED');
  });

  it('does not truncate current group grants, and makes excess discovery an operational error', async () => {
    principal = await f.authenticate({ facs_permissions: [], facs_grps: ['7'] });
    const base = {
      ims_org_id: IMS,
      product: 'LLMO',
      subject_type: 'group',
      subject_id: '7',
      resource_type: 'brand',
      resource_id: BRAND,
      revoked_at: null,
      composite_key_type_1: 'all',
      composite_key_value_1: 'all',
    };
    f.rows.facs_access_mappings = Array.from({ length: 51 }, (_, index) => ({
      ...base,
      id: `group-${index}`,
      granted_capabilities: index === 50 ? ['llmo/can_view', 'llmo/can_configure'] : [],
    }));
    await authorizeChoice(principal, request);
    expect(f.queries.some((q) => q.table === 'facs_access_mappings'
      && q.filters.subject_type === 'group' && q.start === 50)).to.equal(true);
    principal = await f.authenticate({
      facs_permissions: [], facs_grps: Array.from({ length: 101 }, (_, index) => `${index + 1}`),
    });
    await expect(authorizeChoice(principal, request)).rejectedWith('AUTHORIZATION_UNAVAILABLE');
  });

  it('settings read permits only applicable own saved choice/ETag, not write or effective-value authority', async () => {
    principal = await f.authenticate({ facs_permissions: ['llmo/can_view'] });
    const decision = await authorizeChoice(principal, {
      ...request, operation: 'read', command: undefined,
    });
    expect(decision.operation).to.equal('read');
    expect(decision).not.to.have.property('policyBasis');
    expect(decision).not.to.have.property('value');
    expect(f.getMapping).not.calledWithMatch({ capability: 'llmo/can_configure' });
    current.selfService = undefined;
    await expect(authorizeChoice(principal, { ...request, operation: 'read' }))
      .rejectedWith('FORBIDDEN');
  });

  it('rejects technical self-service and management reset without approved registration', async () => {
    const service = await f.technical();
    await expect(authorizeChoice(service, request)).rejectedWith('FORBIDDEN');
    await expect(authorizeChoice(service, {
      ...request, command: { reset: true }, managementReset: true,
    })).rejectedWith('APPROVAL_REQUIRED');
    expect(readPolicy).not.called;
  });

  it('allows only explicit verified-management reset of retained inactive choices, with no ordinary bypass', async () => {
    current.selfService = undefined;
    const authorizeManagement = createManagementAuthorizer({
      membershipBinding: {
        approvalReference: 'test-only', immutableImsOrgId: INTERNAL, authority: 'test-ims',
      },
      getMembership: sandbox.stub().resolves({
        active: true,
        subjectId: SUBJECT,
        imsOrgId: INTERNAL,
        authority: 'test-ims',
        expiresAt: Date.now() + 60000,
      }),
    });
    const authorizer = createSelfServiceAuthorizer({
      readPolicy, authorizeContext: f.authorizeContext, authorizeManagement,
    });
    const reset = { ...request, command: { reset: true }, managementReset: true };
    const decision = await authorizer(principal, reset);
    expect(decision.policyBasis).to.deep.equal({
      source: 'management_reset', flagWritePolicyVersion: '9223372036854775807',
    });
    expect(validateBasis(decision.policyBasis)).to.equal(true);
    await expect(authorizer(principal, { ...reset, command: { value: false } }))
      .rejectedWith('FORBIDDEN');
    await expect(authorizer(principal, { ...reset, managementReset: false }))
      .rejectedWith('FORBIDDEN');
  });

  it('reports policy/permission outages and malformed identity/version dependencies without values', async () => {
    readPolicy.rejects(new Error('storage outage'));
    await expect(authorizeChoice(principal, request)).rejectedWith('AUTHORIZATION_UNAVAILABLE');
    readPolicy.callsFake(async () => current);
    for (const change of [
      { flagId: 'not-an-id' }, { editVersion: 9007199254740992 },
      { writePolicyVersion: '9223372036854775808' },
      { prefixId: FLAG }, { prefix: { ...policy().prefix, policyVersion: '01' } },
    ]) {
      current = policy(change);
      // eslint-disable-next-line no-await-in-loop
      await expect(authorizeChoice(principal, request)).rejectedWith('AUTHORIZATION_UNAVAILABLE');
    }
    current = policy();
    f.getMapping.rejects(new Error('authorization authority outage'));
    await expect(authorizeChoice(principal, request)).rejectedWith('AUTHORIZATION_UNAVAILABLE');
    expect(f.context.featureFlags.evaluate).not.called;
    expect(f.context.launchDarklyClient.isFeatureEnabled).not.called;
  });
});
