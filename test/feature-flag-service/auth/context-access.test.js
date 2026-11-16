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
import { exportSPKI, generateKeyPair } from 'jose';
import TierClient from '@adobe-aem-sites/spacecat-shared-tier-client';
import { createContextAuthorizer, normalizeContext } from '../../../src/feature-flag-service/auth/context-access.js';
import { createCapabilityAuthorizer } from '../../../src/feature-flag-service/auth/capabilities.js';
import { createServiceAuthorizer } from '../../../src/feature-flag-service/auth/service-capabilities.js';
import {
  fixture, ORG, BRAND, SITE, OTHER, IMS, INTERNAL, SUBJECT, NAME,
} from './helpers.js';

describe('flag-independent explicit context access through real resource helpers', () => {
  let sandbox;
  let keys;
  let f;
  before(async () => {
    keys = await generateKeyPair('ES256');
    keys.publicKeyB64 = Buffer.from(await exportSPKI(keys.publicKey)).toString('base64');
  });
  beforeEach(() => {
    sandbox = sinon.createSandbox();
    f = fixture(sandbox, keys);
  });
  afterEach(() => sandbox.restore());

  it('uses verified membership and returns only supplied normalized targeting fields', async () => {
    const principal = await f.authenticate();
    f.context.attributes = { facs: { enabled: true, subjectId: 'spoofed' } };
    const input = {
      organizationId: ORG,
      resourceImsOrgId: IMS,
      viewerImsOrgId: IMS,
      userKey: SUBJECT,
      siteBaseUrl: 'Not a grant or URL registry',
      productCode: 'other-Product',
      tier: ' Premium ',
      entitlementId: 'opaque',
      applicationEnvironment: 'Demo',
    };
    const decision = await f.authorizeContext(principal, input);
    expect(decision.context).to.deep.equal(input);
    expect(decision.context).not.to.equal(input);
    expect(Object.isFrozen(decision.context)).to.equal(true);
    expect(decision.context).not.to.have.property('brandId');
    expect(f.context.dataAccess.Organization.findById).calledWithExactly(ORG);
    expect(f.from).not.called;
    expect(f.context.featureFlags.evaluate).not.called;
    expect(f.context.launchDarklyClient.isFeatureEnabled).not.called;
    expect(f.ldFactory).not.called;
  });

  it('normalizes allocated RFC UUIDs only, without trimming/case-folding scalar labels', () => {
    const id = 'ABCDEF01-1234-8234-ABCD-1234567890AB';
    expect(normalizeContext({ organizationId: id, applicationEnvironment: ' Demo ' }))
      .to.deep.equal({ organizationId: id.toLowerCase(), applicationEnvironment: ' Demo ' });
    for (const version of ['1', '2', '3', '4', '5', '6', '7', '8']) {
      expect(normalizeContext({ organizationId: id.replace('-8234-', `-${version}234-`) }))
        .to.have.property('organizationId');
    }
    expect(normalizeContext({ tier: '😀'.repeat(255) })).to.have.property('tier');
  });

  const textFields = [
    'resourceImsOrgId', 'viewerImsOrgId', 'siteBaseUrl', 'userKey',
    'entitlementId', 'productCode', 'tier', 'applicationEnvironment',
  ];
  textFields.forEach((field) => {
    it(`rejects actual NUL in ${field} before resource/value I/O`, async () => {
      const principal = await f.authenticate();
      await expect(f.authorizeContext(principal, {
        organizationId: ORG, [field]: 'before\u0000after',
      })).rejectedWith('INVALID_CONTEXT');
      expect(f.context.dataAccess.Organization.findById).not.called;
      expect(f.from).not.called;
      expect(f.context.featureFlags.evaluate).not.called;
    });
  });

  it('preserves ordinary Unicode, other controls and literal backslash-u0000 labels exactly', () => {
    textFields.forEach((field) => {
      ['é 日本語 😀', '\u0001\b\f\n\r\t\u001f', '\\u0000'].forEach((value) => {
        expect(normalizeContext({ [field]: value })).to.deep.equal({ [field]: value });
      });
    });
  });

  it('reports NUL in trusted resource metadata as unavailable, without downstream queries', async () => {
    const principal = await f.authenticate();
    sandbox.stub(f.organization, 'getImsOrgId').returns('bad\u0000org');
    await expect(f.authorizeContext(principal, { organizationId: ORG, brandId: BRAND }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
    expect(f.from).not.called;
  });

  [
    null, [], 'context', { brandId: BRAND }, { siteId: SITE },
    { organizationId: '00000000-0000-0000-0000-000000000000' },
    { organizationId: '11111111-1111-9111-8111-111111111111' },
    { organizationId: '11111111-1111-4111-7111-111111111111' },
    { groups: ['claimed-membership'] }, { tier: 1 }, { productCode: '' },
    { tier: 'x'.repeat(256) }, { siteBaseUrl: 'x'.repeat(2049) },
  ].forEach((input, index) => {
    it(`rejects invalid context ${index} before resource/storage lookup`, async () => {
      const principal = await f.authenticate();
      await expect(f.authorizeContext(principal, input)).rejectedWith('INVALID_CONTEXT');
      expect(f.context.dataAccess.Organization.findById).not.called;
      expect(f.from).not.called;
    });
  });

  it('denies a human missing an authorizable target, regardless of targeting labels', async () => {
    const principal = await f.authenticate();
    for (const input of [{}, { resourceImsOrgId: IMS }, { tier: 'admin', productCode: 'llmo' }]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(f.authorizeContext(principal, input)).rejectedWith('FORBIDDEN');
    }
    const explicit = createContextAuthorizer({ authorizeGlobal: sandbox.stub().resolves(true) });
    expect((await explicit(principal, {})).context).to.deep.equal({});
    expect(f.from).not.called;
  });

  it('rejects human viewer/user spoofing but does not infer either from the session', async () => {
    const principal = await f.authenticate();
    for (const input of [{ viewerImsOrgId: INTERNAL }, { userKey: 'other-user' }]) {
      // eslint-disable-next-line no-await-in-loop
      await expect(f.authorizeContext(principal, { organizationId: ORG, ...input }))
        .rejectedWith('FORBIDDEN');
    }
    expect(f.context.dataAccess.Organization.findById).not.called;
    expect((await f.authorizeContext(principal, { organizationId: ORG })).context)
      .to.deep.equal({ organizationId: ORG });
  });

  it('does not turn a literal rule predicate or positive capability into resource existence/access', async () => {
    const principal = await f.authenticate({ tenants: [] });
    await expect(f.authorizeContext(principal, { organizationId: ORG }))
      .rejectedWith('FORBIDDEN');
    await expect(f.authorizeContext(principal, { organizationId: OTHER }))
      .rejectedWith('RESOURCE_NOT_FOUND');
    expect(f.getMapping).not.called;
    expect(f.from).not.called;
  });

  it('checks explicit resource IMS consistency with trusted organization metadata', async () => {
    const principal = await f.authenticate();
    await expect(f.authorizeContext(principal, {
      organizationId: ORG, resourceImsOrgId: INTERNAL,
    })).rejectedWith('INVALID_CONTEXT');
    expect(f.from).not.called;
  });

  it('uses lightweight exact owner-pair brand queries; pending/renamed brands need no activation flag', async () => {
    const principal = await f.authenticate();
    const decision = await f.authorizeContext(principal, { organizationId: ORG, brandId: BRAND });
    expect(decision.context).to.deep.equal({ organizationId: ORG, brandId: BRAND });
    expect(f.queries[0].filters).to.deep.equal({ organization_id: ORG, id: BRAND });
    expect(f.queries[0].columns).not.to.include('semrush');
    f.rows.brands[0].name = 'Renamed';
    f.rows.brands[0].site_id = OTHER;
    expect((await f.authorizeContext(principal, { organizationId: ORG, brandId: BRAND }))
      .context).to.deep.equal(decision.context);
    expect(f.context.dataAccess.Site.findById).not.called;
  });

  it('rechecks moved/deleted owner pairs on every conditional request before any validator/value I/O', async () => {
    const principal = await f.authenticate();
    const input = { organizationId: ORG, brandId: BRAND };
    const options = { names: [NAME] };
    Object.defineProperty(options, 'known', {
      get() {
        throw new Error('must authorize first');
      },
    });
    await f.authorizeContext(principal, input, options);
    f.rows.brands[0].organization_id = OTHER;
    const readValues = sandbox.stub().throws('Unauthorized values read');
    const request = async () => {
      await f.authorizeContext(principal, input, options);
      return readValues();
    };
    await expect(request()).rejectedWith('RESOURCE_NOT_FOUND');
    expect(readValues).not.called;
    expect(f.queries.filter((q) => q.table === 'brands')).to.have.length(2);
    f.rows.brands[0].organization_id = ORG;
    f.rows.brands[0].status = 'deleted';
    await expect(f.authorizeContext(principal, input, options)).rejectedWith('RESOURCE_NOT_FOUND');
  });

  it('rejects site moves/deletes and declared brand/site mismatches; never selects a primary site', async () => {
    const principal = await f.authenticate();
    const input = { organizationId: ORG, brandId: BRAND, siteId: SITE };
    expect((await f.authorizeContext(principal, input)).context).to.deep.equal(input);
    f.rows.brands[0].site_id = OTHER;
    await expect(f.authorizeContext(principal, input)).rejectedWith('FORBIDDEN');
    f.site.getOrganizationId = () => OTHER;
    await expect(f.authorizeContext(principal, { organizationId: ORG, siteId: SITE }))
      .rejectedWith('FORBIDDEN');
    f.context.dataAccess.Site.findById.resolves(null);
    await expect(f.authorizeContext(principal, { organizationId: ORG, siteId: SITE }))
      .rejectedWith('RESOURCE_NOT_FOUND');
  });

  it('preserves actual resource lookup outages as operational failures, not false/nonmembership', async () => {
    const principal = await f.authenticate();
    f.context.dataAccess.Organization.findById.rejects(new Error('database outage'));
    await expect(f.authorizeContext(principal, { organizationId: ORG }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
    f.context.dataAccess.Organization.findById.resolves(f.organization);
    f.from.rejects(new Error('brand lookup outage'));
    await expect(f.authorizeContext(principal, { organizationId: ORG, brandId: BRAND }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
    expect(f.context.featureFlags.evaluate).not.called;
  });

  it('rejects malformed lookup identities as operational failures rather than nonexistent targets', async () => {
    const principal = await f.authenticate();
    f.organization.getId = () => OTHER;
    await expect(f.authorizeContext(principal, { organizationId: ORG }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
    f.organization.getId = () => ORG;
    f.site.getId = () => OTHER;
    await expect(f.authorizeContext(principal, { organizationId: ORG, siteId: SITE }))
      .rejectedWith('AUTHORIZATION_UNAVAILABLE');
  });

  it('requires an approved applicable resource-permission mapping, not flag-gated ambient FACS', async () => {
    const principal = await f.authenticate({ is_admin: true });
    const authorizer = createContextAuthorizer();
    await expect(authorizer(principal, { organizationId: ORG, brandId: BRAND }))
      .rejectedWith('POLICY_UNMAPPED');
    f.getMapping.resolves(null);
    await expect(f.authorizeContext(principal, { organizationId: ORG, brandId: BRAND }))
      .rejectedWith('POLICY_UNMAPPED');
  });

  it('allows cross-tenant all-target S2S only with explicit registration, yet checks every relationship', async () => {
    const principal = await f.technical({ tenants: [] });
    const getGrants = sandbox.stub().resolves([{
      approvalReference: 'test-all-target-only',
      environment: 'prod',
      clientId: 'test-client',
      imsOrgId: INTERNAL,
      capability: 'test:evaluateAll',
      actions: ['evaluate.all'],
      flags: [NAME],
    }]);
    const authorizer = createContextAuthorizer({
      authorizeService: createServiceAuthorizer({ getGrants }),
    });
    const input = {
      organizationId: ORG,
      brandId: BRAND,
      siteId: SITE,
      viewerImsOrgId: 'target-viewer',
      userKey: 'target-user',
    };
    expect((await authorizer(principal, input, { names: [NAME] })).context).to.deep.equal(input);
    expect(principal.viewerImsOrgId).to.equal(INTERNAL);
    f.site.getOrganizationId = () => OTHER;
    await expect(authorizer(principal, input, { names: [NAME] })).rejectedWith('FORBIDDEN');
    await expect(authorizer(principal, {}, { names: [NAME] })).rejectedWith('FORBIDDEN');
    expect(f.humanSession).not.called;
  });

  it('requires distinct global S2S evaluation permission, and denies missing registration', async () => {
    const principal = await f.technical();
    await expect(createContextAuthorizer()(principal, { organizationId: ORG }, { names: [NAME] }))
      .rejectedWith('APPROVAL_REQUIRED');
    expect(f.context.dataAccess.Organization.findById).not.called;
    const authorizer = createContextAuthorizer({
      authorizeService: createServiceAuthorizer({
        getGrants: sandbox.stub().resolves([{
          approvalReference: 'test-global-only',
          environment: 'prod',
          clientId: 'test-client',
          imsOrgId: INTERNAL,
          capability: 'test:evaluateAll',
          actions: ['evaluate.all', 'evaluate.global'],
          flags: [NAME],
        }]),
      }),
    });
    expect((await authorizer(principal, {}, { names: [NAME] })).context).to.deep.equal({});
  });

  it('revalidates real delegated site access, including revocation, with the trusted product only', async () => {
    f.binding.resourceProductCode = 'ASO';
    f.session.viewerImsOrgId = INTERNAL;
    const principal = await f.authenticate({
      tenants: [{ id: INTERNAL.split('@')[0] }],
      delegated_tenants_complete: true,
      delegated_tenants: [{
        id: IMS.split('@')[0], sourceOrganizationId: OTHER, productCode: 'ASO',
      }],
    });
    const entitlementCheck = sandbox.stub().resolves({
      entitlement: { getTier: () => 'PAID' }, siteEnrollment: {},
    });
    const factory = sandbox.stub(TierClient, 'createForSite').resolves({
      checkValidEntitlement: entitlementCheck,
    });
    const grantLookup = f.context.dataAccess.SiteImsOrgAccess
      .findBySiteIdAndOrganizationIdAndProductCode;
    grantLookup.resolves({
      getExpiresAt: () => null,
      getId: () => 'test-delegation',
      getRole: () => 'viewer',
    });
    f.rows.facs_access_mappings.push({
      id: 'test-state-grant',
      ims_org_id: INTERNAL,
      product: 'ASO',
      subject_type: 'user',
      subject_id: SUBJECT,
      resource_type: 'site',
      resource_id: SITE,
      composite_key_type_1: 'scope',
      composite_key_value_1: 'site',
      granted_capabilities: ['aso/can_view'],
      revoked_at: null,
    });
    const authorizer = createContextAuthorizer({
      authorizeCapability: createCapabilityAuthorizer({ getMapping: f.getMapping }),
      readCapabilities: { site: 'aso/can_view' },
    });
    const input = { organizationId: ORG, siteId: SITE, productCode: 'caller-not-authority' };
    expect((await authorizer(principal, input)).context).to.deep.equal(input);
    expect(grantLookup).calledWithExactly(SITE, OTHER, 'ASO');
    expect(factory).calledOnce;
    expect(entitlementCheck).calledOnce;
    expect(f.queries.some((q) => q.table === 'facs_access_mappings'
      && q.filters.resource_id === SITE && q.filters.ims_org_id === INTERNAL)).to.equal(true);
    grantLookup.resolves(null);
    await expect(authorizer(principal, input)).rejectedWith('FORBIDDEN');
    expect(grantLookup).calledTwice;
    expect(f.context.featureFlags.evaluate).not.called;
    expect(f.context.launchDarklyClient.isFeatureEnabled).not.called;
    expect(f.ldFactory).not.called;
  });
});
