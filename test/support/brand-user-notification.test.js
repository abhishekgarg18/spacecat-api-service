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
import esmock from 'esmock';
import { PRODUCTS_CAPABILITIES } from '../../src/routes/facs-capabilities.js';

const ORGANIZATION_ID = 'bbbbbbbb-cccc-4ddd-9eee-ffffffffffff';
const BRAND_ID = '11111111-2222-4333-9444-555555555555';

describe('Brand-user notification', () => {
  let sandbox;
  let ctx;
  let row;
  let sendEmail;
  let getBrandIdentity;

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    row = {
      id: 'aaaaaaaa-bbbb-4ccc-9ddd-eeeeeeeeeeee',
      product: 'LLMO',
      subject_type: 'user',
      subject_id: 'someone@AdobeID',
      resource_type: 'brand',
      resource_id: BRAND_ID,
      ims_org_id: 'CUST-ORG-001@AdobeOrg',
      granted_capabilities: ['llmo/can_view', 'llmo/can_configure'],
    };
    ctx = {
      env: { LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL: 'llmo_modify_brand_user_capabilites' },
      log: { warn: sandbox.stub(), error: sandbox.stub() },
      attributes: {
        authInfo: { getProfile: () => ({ first_name: 'Granting', last_name: 'Manager' }) },
      },
      dataAccess: {
        Organization: {
          findByImsOrgId: sandbox.stub().resolves({
            getId: () => ORGANIZATION_ID,
            getName: () => 'Example Organization',
          }),
        },
        services: { postgrestClient: {} },
      },
      imsClient: {
        getImsAdminProfile: sandbox.stub().resolves({
          email: 'member@example.com', first_name: 'New', last_name: 'Member',
        }),
      },
    };
    sendEmail = sandbox.stub().resolves({ success: true });
    getBrandIdentity = sandbox.stub().resolves({ id: BRAND_ID, name: 'Example Brand' });
  });

  afterEach(() => sandbox.restore());

  async function loadNotification(capabilityCatalog = PRODUCTS_CAPABILITIES) {
    const mod = await esmock('../../src/support/brand-user-notification.js', {
      '../../src/support/email-service.js': { sendEmail },
      '../../src/support/brands-storage.js': { getBrandIdentity },
      '../../src/routes/facs-capabilities.js': { PRODUCTS_CAPABILITIES: capabilityCatalog },
    });
    return mod.notifyBrandUser;
  }

  it('assembles the email from the saved grant and authenticated profile', async () => {
    const notify = await loadNotification();
    await notify(ctx, row);

    expect(ctx.imsClient.getImsAdminProfile.calledOnceWithExactly('someone@AdobeID'))
      .to.equal(true);
    expect(getBrandIdentity.calledOnce).to.equal(true);
    expect(getBrandIdentity.firstCall.args).to.deep.equal([
      ORGANIZATION_ID, BRAND_ID, ctx.dataAccess.services.postgrestClient,
    ]);
    expect(sendEmail.calledOnceWithExactly(ctx, {
      recipients: ['member@example.com'],
      templateName: 'llmo_modify_brand_user_capabilites',
      templateData: {
        recipient_name: 'New Member',
        actor_name: 'Granting Manager',
        brand_name: 'Example Brand',
        organization_name: 'Example Organization',
        brand_url: `https://llmo.now/org/${ORGANIZATION_ID}/overview?brandId=${BRAND_ID}`,
        can_view: true,
        can_configure: true,
        can_onboard: false,
        can_deploy: false,
        can_manage_users: false,
        can_view_workspace: false,
        can_edit_workspace: false,
      },
    })).to.equal(true);
  });

  [
    ['admin', 'Brand Admin', [
      'llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure',
      'llmo/can_deploy', 'llmo/can_manage_users',
    ]],
    ['deployer', 'Brand Deployer', [
      'llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure', 'llmo/can_deploy',
    ]],
    ['editor', 'Brand Editor', [
      'llmo/can_view', 'llmo/can_onboard', 'llmo/can_configure',
    ]],
    ['viewer', 'Brand Viewer', ['llmo/can_view']],
  ].forEach(([role, roleName, capabilities]) => {
    it(`includes ${role}'s display label when the saved grant matches its preset`, async () => {
      row.granted_capabilities = capabilities;
      const notify = await loadNotification();
      await notify(ctx, row, role);

      expect(sendEmail.calledOnce).to.equal(true);
      expect(sendEmail.firstCall.args[1].templateData)
        .to.include({ role_name: roleName, can_view: true })
        .and.not.to.have.property('role');
    });
  });

  [
    ['admin', ['llmo/can_view']],
    ['viewer', ['llmo/can_view', 'llmo/can_configure']],
    ['editor', ['llmo/can_view', 'llmo/can_onboard', 'llmo/can_deploy']],
    ['viewer', ['llmo/can_view', 'llmo/can_export']],
  ].forEach(([role, capabilities]) => {
    it(`omits ${role}'s label but still emails a mismatched grant: ${capabilities}`, async () => {
      row.granted_capabilities = capabilities;
      const notify = await loadNotification();
      await notify(ctx, row, role);

      expect(sendEmail.calledOnce).to.equal(true);
      expect(sendEmail.firstCall.args[1].templateData)
        .to.include({ can_view: true })
        .and.not.to.have.property('role_name');
    });
  });

  it('matches role capabilities regardless of saved order or duplicates', async () => {
    row.granted_capabilities = [
      'llmo/can_deploy', 'llmo/can_configure', 'llmo/can_view',
      'llmo/can_onboard', 'llmo/can_view',
    ];
    const notify = await loadNotification();
    await notify(ctx, row, 'deployer');

    expect(sendEmail.calledOnce).to.equal(true);
    expect(sendEmail.firstCall.args[1].templateData)
      .to.include({ role_name: 'Brand Deployer' });
  });

  [true, false].forEach((granted) => {
    it(`includes a newly catalogued capability in the email with granted=${granted}`, async () => {
      const capabilityCatalog = {
        ...PRODUCTS_CAPABILITIES,
        LLMO: [
          'llmo/can_view',
          'llmo/can_deploy',
          'llmo/can_configure',
          'llmo/can_onboard',
          'llmo/can_manage_users',
          'llmo/can_export',
        ],
      };
      row.granted_capabilities = granted
        ? ['llmo/can_view', 'llmo/can_export'] : ['llmo/can_view'];
      const notify = await loadNotification(capabilityCatalog);
      await notify(ctx, row);

      expect(sendEmail.calledOnce).to.equal(true);
      expect(sendEmail.firstCall.args[1].templateData).to.include({
        can_view: true,
        can_export: granted,
        can_deploy: false,
        can_configure: false,
        can_onboard: false,
        can_manage_users: false,
      });
    });
  });

  it('preserves named template fields when capability suffixes collide', async () => {
    const capabilityCatalog = {
      ...PRODUCTS_CAPABILITIES,
      LLMO: [
        ...PRODUCTS_CAPABILITIES.LLMO,
        'llmo/recipient_name',
        'llmo/actor_name',
        'llmo/brand_name',
        'llmo/organization_name',
        'llmo/brand_url',
      ],
    };
    row.granted_capabilities.push('llmo/brand_url');
    const notify = await loadNotification(capabilityCatalog);
    await notify(ctx, row);

    expect(sendEmail.calledOnce).to.equal(true);
    expect(sendEmail.firstCall.args[1].templateData).to.include({
      recipient_name: 'New Member',
      actor_name: 'Granting Manager',
      brand_name: 'Example Brand',
      organization_name: 'Example Organization',
      brand_url: `https://llmo.now/org/${ORGANIZATION_ID}/overview?brandId=${BRAND_ID}`,
      can_view: true,
      can_configure: true,
      can_deploy: false,
    });
  });

  [
    { base: 'https://stage-llmo.example.com', origin: 'https://stage-llmo.example.com' },
    { base: 'https://stage-llmo.example.com:8443/', origin: 'https://stage-llmo.example.com:8443' },
    { base: 'http://localhost:3000', origin: 'http://localhost:3000' },
  ].forEach(({ base, origin }) => {
    it(`uses the configured frontend origin ${base}`, async () => {
      ctx.env.LLMO_UI_BASE_URL = base;
      const notify = await loadNotification();
      await notify(ctx, row);

      expect(sendEmail.calledOnce).to.equal(true);
      expect(sendEmail.firstCall.args[1].templateData.brand_url)
        .to.equal(`${origin}/org/${ORGANIZATION_ID}/overview?brandId=${BRAND_ID}`);
    });
  });

  [
    '',
    'not-a-url',
    'javascript:alert(1)', // eslint-disable-line no-script-url
    'ftp://stage-llmo.example.com',
    'https://user:password@stage-llmo.example.com',
    'https://stage-llmo.example.com/subpath',
    'https://stage-llmo.example.com?redirect=other',
    'https://stage-llmo.example.com#fragment',
  ].forEach((base) => {
    it(`logs invalid frontend configuration without sending: ${JSON.stringify(base)}`, async () => {
      ctx.env.LLMO_UI_BASE_URL = base;
      const notify = await loadNotification();
      await notify(ctx, row);

      expect(sendEmail.called).to.equal(false);
      expect(ctx.log.error.calledWithMatch({
        mappingId: row.id,
        err: sinon.match('LLMO_UI_BASE_URL'),
      })).to.equal(true);
      expect(JSON.stringify(ctx.log.error.args)).not.to.include(base || 'not-a-url');
    });
  });

  [
    { product: 'ASO' },
    { subject_type: 'org' },
    { resource_type: 'site' },
  ].forEach((override) => {
    it(`skips an ineligible binding ${JSON.stringify(override)}`, async () => {
      Object.assign(row, override);
      const notify = await loadNotification();
      await notify(ctx, row);

      expect(ctx.dataAccess.Organization.findByImsOrgId.called).to.equal(false);
      expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
      expect(sendEmail.called).to.equal(false);
    });
  });

  it('logs missing template configuration without looking up the recipient', async () => {
    delete ctx.env.LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL;
    const notify = await loadNotification();
    await notify(ctx, row);

    expect(ctx.log.error.calledWithMatch(
      { mappingId: row.id },
      'Brand access granted, but LLMO_UPDATE_BRAND_CAPABILITIES_EMAIL is not configured',
    )).to.equal(true);
    expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
    expect(sendEmail.called).to.equal(false);
  });

  ['organization', 'brand', 'profile', 'send'].forEach((operation) => {
    it(`bounds waiting for ${operation} and does not start sending after a lookup times out`, async () => {
      let finish;
      const stubs = {
        organization: ctx.dataAccess.Organization.findByImsOrgId,
        brand: getBrandIdentity,
        profile: ctx.imsClient.getImsAdminProfile,
        send: sendEmail,
      };
      const results = {
        organization: { getId: () => ORGANIZATION_ID, getName: () => 'Example Organization' },
        brand: { name: 'Example Brand' },
        profile: { email: 'member@example.com' },
        send: { success: true },
      };
      stubs[operation].returns(new Promise((resolve) => {
        finish = resolve;
      }));
      const notify = await loadNotification();
      const clock = sandbox.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      let completed = false;
      const pending = notify(ctx, row).then(() => {
        completed = true;
      });

      await clock.tickAsync(4999);
      expect(completed).to.equal(false);
      await clock.tickAsync(1);
      expect(completed).to.equal(true);
      await pending;
      expect(ctx.log.warn.calledWithMatch(
        { mappingId: row.id, timeoutMs: 5000 },
        'Brand capabilities saved, but notification timed out; delivery is unknown',
      )).to.equal(true);
      finish(results[operation]);
      await clock.tickAsync(0);
      expect(sendEmail.called).to.equal(operation === 'send');
      if (operation === 'organization') {
        expect(getBrandIdentity.called).to.equal(false);
      }
      if (operation === 'organization' || operation === 'brand') {
        expect(ctx.imsClient.getImsAdminProfile.called).to.equal(false);
      }
      expect(clock.countTimers()).to.equal(0);
    });
  });

  it('logs a failed profile lookup without throwing', async () => {
    ctx.imsClient.getImsAdminProfile.rejects(new Error('IMS profile unavailable'));
    const notify = await loadNotification();
    await notify(ctx, row);

    expect(sendEmail.called).to.equal(false);
    expect(ctx.log.error.calledWithMatch({ mappingId: row.id, err: 'IMS profile unavailable' }))
      .to.equal(true);
  });

  it('logs a failed send without throwing', async () => {
    sendEmail.rejects(new Error('delivery unavailable'));
    const notify = await loadNotification();
    await notify(ctx, row);

    expect(ctx.log.error.calledWithMatch(
      { mappingId: row.id, err: 'delivery unavailable' },
      'Brand capabilities saved, but the brand-user email failed',
    )).to.equal(true);
  });
});
