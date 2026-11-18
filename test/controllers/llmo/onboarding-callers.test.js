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

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, use } from 'chai';
import sinon from 'sinon';
import sinonChai from 'sinon-chai';
import esmock from 'esmock';

use(sinonChai);

/**
 * LLMO-8854 (VULN-40348): every entry point that reaches `performLlmoOnboarding`
 * enforces the same tier policy. These tests compose the real controller with the
 * real shared onboarding service (only the tier client and data access are
 * doubles) and prove that a non-paying org's second site is refused with nothing
 * created, whichever customer-reachable route is used.
 */
describe('LLMO onboarding entry points (LLMO-8854)', () => {
  const IMS_ORG_ID = 'fedcba876543210987654321@AdobeOrg';
  const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

  let LlmoController;
  let sandbox;
  let checkValidEntitlement;
  let createForOrg;
  let dataAccess;
  let context;

  before(async function () {
    this.timeout(30000);
    const onboardingService = await esmock('../../../src/controllers/llmo/llmo-onboarding.js', {
      '@adobe-aem-sites/spacecat-shared-tier-client': {
        default: { createForOrg: (...args) => createForOrg(...args) },
      },
    });
    LlmoController = await esmock('../../../src/controllers/llmo/llmo.js', {
      '../../../src/controllers/llmo/llmo-onboarding.js': onboardingService,
      '../../../src/support/access-control-util.js': {
        default: {
          // A trial org member: holds the legacy LLMO admin claim, is not an admin.
          fromContext: () => ({
            hasAccess: async () => true,
            hasAdminAccess: () => false,
            hasLlmoAdminCapability: () => true,
            isLLMOAdministrator: () => true,
            llmoForbiddenMessage: (message) => message,
          }),
        },
      },
    });
  });

  beforeEach(() => {
    sandbox = sinon.createSandbox();
    const organization = { getId: () => 'org-1', getImsOrgId: () => IMS_ORG_ID };
    checkValidEntitlement = sandbox.stub().resolves({
      entitlement: { getTier: () => 'FREE_TRIAL', getId: () => 'ent-1' },
    });
    createForOrg = sandbox.stub().returns({ checkValidEntitlement });
    dataAccess = {
      Organization: {
        findById: sandbox.stub().resolves(organization),
        findByImsOrgId: sandbox.stub().resolves(organization),
        create: sandbox.stub(),
      },
      // The org already has one LLMO site.
      SiteEnrollment: { allByEntitlementId: sandbox.stub().resolves([{ getSiteId: () => 'site-1' }]) },
      Site: { findByBaseURL: sandbox.stub().resolves(null), create: sandbox.stub() },
      Entitlement: {
        create: sandbox.stub(),
        allByOrganizationIdAndProductCode: sandbox.stub().resolves([{ getId: () => 'ent-1' }]),
      },
    };
    context = {
      log: {
        info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(), debug: sandbox.stub(),
      },
      env: { ENV: 'dev' },
      dataAccess,
      attributes: {
        authInfo: {
          getProfile: () => ({ email: 'trial@example.com', tenants: [{ id: IMS_ORG_ID.split('@')[0] }] }),
        },
      },
      params: { spaceCatId: 'org-1' },
      data: { domain: 'second-site.com', brandName: 'Second Brand' },
    };
  });

  afterEach(() => {
    sandbox.restore();
  });

  const expectNothingCreated = () => {
    expect(dataAccess.Site.create).to.not.have.been.called;
    expect(dataAccess.Organization.create).to.not.have.been.called;
    expect(dataAccess.Entitlement.create).to.not.have.been.called;
  };

  // Customer-reachable HTTP routes, the handler each one maps to, and the denial a
  // FREE_TRIAL org with one LLMO site gets there: SELF_SERVE allows only a first site,
  // the site-only route (PAID_ONLY) allows none.
  const CUSTOMER_ROUTES = [
    ['POST /llmo/onboard', 'onboardCustomer', 'A paid LLMO entitlement is required to onboard more than one site'],
    ['POST /v2/orgs/:spaceCatId/llmo/onboard-site', 'onboardSiteOnly', 'A paid LLMO entitlement is required to onboard a site'],
  ];

  CUSTOMER_ROUTES.forEach(([route, handler, denial]) => {
    it(`${route} refuses a non-paying org with nothing created`, async () => {
      const response = await LlmoController(context)[handler](context);

      expect(response.status).to.equal(403);
      expect((await response.json()).message).to.equal(denial);
      expect(createForOrg).to.have.been.called;
      expectNothingCreated();
    });

    it(`${route} fails closed when the entitlement cannot be read`, async () => {
      checkValidEntitlement.rejects(new Error('tier service down'));

      const response = await LlmoController(context)[handler](context);

      expect(response.status).to.equal(503);
      expectNothingCreated();
    });
  });

  it('every caller of performLlmoOnboarding is accounted for', () => {
    // A new caller must be added here and to CUSTOMER_ROUTES above (customer-reachable)
    // or justified as an operator path, so it cannot reach onboarding unreviewed.
    const expected = {
      'src/controllers/llmo/llmo.js': 2, // CUSTOMER_ROUTES
      'src/support/abv-onboarding/executor.js': 1, // OPERATOR: S2S-only fact intake
      'src/support/slack/actions/onboard-llmo-modal.js': 1, // OPERATOR: internal Slack tool
      // PAID_ONLY, as onboard-site: wizard publish step 5 (U12), no HTTP route of its own;
      // pinned by test/support/serenity/new-domain.test.js.
      'src/support/serenity/new-domain.js': 1,
    };
    const found = {};
    // An alias (`import { performLlmoOnboarding as run }`) or a re-export would hide
    // call sites from the count below, so neither is allowed.
    const hidden = [];
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.name.endsWith('.js')) {
        // Drop comments first, so a JSDoc mention of the function is not counted as a call.
        const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
        const file = relative(ROOT, path).split(sep).join('/');
        const calls = code.match(/(?<!function )\bperformLlmoOnboarding\(/g);
        if (calls) {
          found[file] = calls.length;
        }
        if (/\bperformLlmoOnboarding\s+as\s+\w/.test(code)
          || /export\s*\{[^}]*\bperformLlmoOnboarding\b[^}]*\}\s*from/.test(code)) {
          hidden.push(file);
        }
      }
    });
    walk(join(ROOT, 'src'));

    expect(found).to.deep.equal(expected);
    expect(hidden).to.deep.equal([]);
  });
});
