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

import { SignJWT } from 'jose';
import LaunchDarklyClient from '@adobe-aem-sites/spacecat-shared-launchdarkly-client';
import { createIdentityAdapter } from '../../../src/feature-flag-service/auth/identity.js';
import { createCapabilityAuthorizer } from '../../../src/feature-flag-service/auth/capabilities.js';
import { createContextAuthorizer } from '../../../src/feature-flag-service/auth/context-access.js';

export const ORG = '11111111-1111-4111-8111-111111111111';
export const BRAND = '22222222-2222-4222-8222-222222222222';
export const SITE = '33333333-3333-4333-8333-333333333333';
export const FLAG = '44444444-4444-4444-8444-444444444444';
export const PREFIX = '55555555-5555-4555-8555-555555555555';
export const OTHER = '66666666-6666-4666-8666-666666666666';
export const IMS = '111111111111111111111111@AdobeOrg';
export const INTERNAL = '222222222222222222222222@AdobeOrg';
export const SUBJECT = 'verified-user@AdobeID';
export const NAME = 'llmo.example';
export const ISSUER = 'https://spacecat.experiencecloud.live';

// Boundary fakes only: real JWT verification, org/site/delegation helpers,
// lightweight brand lookups and complete state-layer queries run unchanged.
export function fixture(sandbox, keys) {
  const ldFactory = sandbox.stub(LaunchDarklyClient, 'createFrom')
    .throws(new Error('Flag-dependent auth bootstrap'));
  const now = Date.now();
  const binding = {
    approvalReference: 'test-only-binding-not-deployment-proof',
    issuer: ISSUER,
    audience: 'spacecat-users',
    tokenClass: 'spacecat-session',
    clientIds: ['test-client'],
    environment: 'prod',
  };
  const session = {
    active: true,
    kind: 'human',
    sessionId: 'test-current-session',
    subjectId: SUBJECT,
    clientId: 'test-client',
    viewerImsOrgId: IMS,
    grantModel: 'facs',
    expiresAt: now + 600000,
  };
  const humanSession = sandbox.stub().resolves(session);
  const organization = {
    constructor: { ENTITY_NAME: 'Organization' },
    getId: () => ORG,
    getImsOrgId: () => IMS,
  };
  const site = {
    constructor: { ENTITY_NAME: 'Site' },
    getId: () => SITE,
    getOrganizationId: () => ORG,
    getOrganization: async () => organization,
  };
  const consumer = {
    getClientId: sandbox.stub().returns('test-client'),
    getImsOrgId: sandbox.stub().returns(INTERNAL),
    getStatus: sandbox.stub().returns('ACTIVE'),
    isRevoked: sandbox.stub().returns(false),
    getCapabilities: sandbox.stub().returns(['test:evaluateAll']),
  };
  const rows = {
    brands: [{
      id: BRAND,
      organization_id: ORG,
      name: 'Test brand',
      status: 'pending',
      site_id: SITE,
      brand_sites: [],
      brand_urls: [],
    }],
    facs_access_mappings: [],
  };
  const queries = [];
  const from = sandbox.stub().callsFake((table) => {
    if (!Object.hasOwn(rows, table)) {
      throw new Error(`Unexpected storage/flag lookup: ${table}`);
    }
    const filters = {};
    const query = {
      table, filters, columns: undefined, start: 0, end: 499,
    };
    queries.push(query);
    query.select = sandbox.stub().callsFake((columns) => {
      query.columns = columns;
      return query;
    });
    query.eq = sandbox.stub().callsFake((key, value) => {
      filters[key] = value;
      return query;
    });
    query.in = sandbox.stub().callsFake((key, values) => {
      filters[key] = values;
      return query;
    });
    query.is = query.eq;
    query.order = sandbox.stub().returns(query);
    query.range = sandbox.stub().callsFake((start, end) => {
      query.start = start;
      query.end = end;
      return query;
    });
    const matching = () => rows[table].filter((row) => Object.entries(filters).every(
      ([key, value]) => (
        Array.isArray(value) ? value.includes(row[key]) : row[key] === value
      ),
    ));
    query.maybeSingle = sandbox.stub().callsFake(async () => ({
      data: matching()[0] ?? null, error: null,
    }));
    query.then = (resolve, reject) => Promise.resolve({
      data: matching().slice(query.start, query.end + 1), error: null, count: matching().length,
    }).then(resolve, reject);
    return query;
  });
  const context = {
    log: {
      debug: sandbox.stub(), info: sandbox.stub(), warn: sandbox.stub(), error: sandbox.stub(),
    },
    env: { AUTH_PUBLIC_KEY_B64: keys.publicKeyB64 },
    pathInfo: { method: 'POST', suffix: '/feature-flags/evaluate', headers: {} },
    dataAccess: {
      Organization: {
        findById: sandbox.stub().callsFake(async (id) => (
          id === ORG ? organization : null
        )),
      },
      Site: { findById: sandbox.stub().callsFake(async (id) => (id === SITE ? site : null)) },
      Consumer: { findByClientIdAndImsOrgId: sandbox.stub().resolves(consumer) },
      services: { postgrestClient: { from } },
      SiteImsOrgAccess: {
        findBySiteIdAndOrganizationIdAndProductCode: sandbox.stub().resolves(null),
      },
    },
    // Poison flag/bootstrap dependencies; reaching one fails the test.
    featureFlags: { evaluate: sandbox.stub().throws('Flag auth bootstrap cycle') },
    launchDarklyClient: { isFeatureEnabled: sandbox.stub().throws('LD auth bootstrap cycle') },
    s2sConsumer: undefined,
  };
  const getMapping = sandbox.stub().callsFake(async ({ principal, capability, scope }) => ({
    approvalReference: 'test-mapping-only',
    grantModel: principal.grantModel,
    capability,
    scope,
    resourceType: scope,
    grantSources: ['session', 'state'],
  }));
  const authorizeCapability = createCapabilityAuthorizer({ getMapping });
  const authorizeContext = createContextAuthorizer({
    authorizeCapability,
    readCapabilities: { brand: 'llmo/can_view', site: 'aso/can_view' },
  });
  const claims = {
    sub: SUBJECT,
    jti: 'test-current-session',
    iss: ISSUER,
    aud: 'spacecat-users',
    exp: Math.floor(now / 1000) + 600,
    iat: Math.floor(now / 1000),
    tenants: [{ id: IMS.split('@')[0] }],
    facs_permissions: ['llmo/can_view', 'aso/can_view', 'llmo/can_configure'],
  };
  async function token(overrides = {}, signingKey = keys.privateKey) {
    return new SignJWT({ ...claims, ...overrides })
      .setProtectedHeader({ alg: 'ES256' }).sign(signingKey);
  }
  async function authenticate(overrides = {}, { origin, cookie = false } = {}) {
    const jwt = await token(overrides);
    const headers = cookie ? { cookie: `sessionToken=${jwt}` } : { authorization: `Bearer ${jwt}` };
    if (origin) {
      headers.origin = origin;
    }
    context.pathInfo.headers = headers;
    return createIdentityAdapter({ binding, resolveHumanSession: humanSession })(new Request('https://test.invalid/feature-flags/evaluate', { headers }), context);
  }
  async function technical(overrides = {}) {
    return authenticate({
      is_s2s_consumer: true, client_id: 'test-client', org: INTERNAL, ...overrides,
    });
  }
  return {
    binding,
    session,
    humanSession,
    organization,
    site,
    consumer,
    rows,
    queries,
    from,
    context,
    getMapping,
    authorizeCapability,
    authorizeContext,
    claims,
    token,
    authenticate,
    technical,
    ldFactory,
  };
}

export function policy(overrides = {}) {
  return {
    flagId: FLAG,
    name: NAME,
    type: 'boolean',
    editVersion: '9007199254740993',
    writePolicyVersion: '9223372036854775807',
    selfService: { scope: 'brand' },
    prefixId: PREFIX,
    prefix: {
      prefixId: PREFIX,
      policyVersion: '7',
      selfServiceDefaults: { capabilityNamespace: 'llmo', defaultCapability: 'can_configure' },
    },
    ...overrides,
  };
}
