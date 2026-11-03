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
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  isScopedApiKeyImportRoute,
  isScopedApiKeyOrgAllowed,
  SCOPED_API_KEY_ALLOWED_IMS_ORGS,
  SCOPED_API_KEY_IMPORT_ROUTES,
} from '../../src/support/scoped-api-key-allowlist.js';

const testDir = path.dirname(fileURLToPath(import.meta.url));

describe('scoped-api-key-allowlist', () => {
  const env = { [SCOPED_API_KEY_ALLOWED_IMS_ORGS]: 'AAA111@AdobeOrg, BBB222 ,' };

  it('exposes the env var name', () => {
    expect(SCOPED_API_KEY_ALLOWED_IMS_ORGS).to.equal('SCOPED_API_KEY_ALLOWED_IMS_ORGS');
  });

  it('allows a listed org with the @AdobeOrg suffix', () => {
    expect(isScopedApiKeyOrgAllowed('AAA111@AdobeOrg', env)).to.equal(true);
  });

  it('matches by org ident, with or without the suffix on either side', () => {
    expect(isScopedApiKeyOrgAllowed('AAA111', env)).to.equal(true);
    expect(isScopedApiKeyOrgAllowed('BBB222@AdobeOrg', env)).to.equal(true);
    expect(isScopedApiKeyOrgAllowed(' BBB222 ', env)).to.equal(true);
  });

  it('denies an org that is not listed', () => {
    expect(isScopedApiKeyOrgAllowed('CCC333@AdobeOrg', env)).to.equal(false);
  });

  it('does not match on a prefix or substring of a listed org', () => {
    expect(isScopedApiKeyOrgAllowed('AAA11@AdobeOrg', env)).to.equal(false);
    expect(isScopedApiKeyOrgAllowed('AAA1111@AdobeOrg', env)).to.equal(false);
  });

  it('is case-sensitive (IMS org IDs are exact identifiers)', () => {
    expect(isScopedApiKeyOrgAllowed('aaa111@AdobeOrg', env)).to.equal(false);
  });

  [undefined, null, '', '   ', '@AdobeOrg', 42].forEach((value) => {
    it(`denies an invalid org id (${JSON.stringify(value)})`, () => {
      expect(isScopedApiKeyOrgAllowed(value, env)).to.equal(false);
    });
  });

  it('does not match an org id with an empty ident against an entry with an empty ident', () => {
    expect(isScopedApiKeyOrgAllowed('@AdobeOrg', { [SCOPED_API_KEY_ALLOWED_IMS_ORGS]: '@AdobeOrg' })).to.equal(false);
  });

  it('fails closed when the env var is unset, empty or env is missing', () => {
    expect(isScopedApiKeyOrgAllowed('AAA111@AdobeOrg', {})).to.equal(false);
    expect(isScopedApiKeyOrgAllowed('AAA111@AdobeOrg', { [SCOPED_API_KEY_ALLOWED_IMS_ORGS]: '' })).to.equal(false);
    expect(isScopedApiKeyOrgAllowed('AAA111@AdobeOrg', undefined)).to.equal(false);
  });
});

describe('scoped API key import routes (LLMO-8161)', () => {
  // Mechanical guard: the scoped-key route allowlist must be exactly the importController
  // routes. Parsing the source (as test/auth-handlers-order.test.js does) avoids booting the
  // full controller graph. A new import route, or a non-import route added to the list, fails here.
  it('lists exactly the importController routes of src/routes/index.js', () => {
    const source = fs.readFileSync(path.join(testDir, '..', '..', 'src', 'routes', 'index.js'), 'utf8');
    const importRoutes = [...source.matchAll(/'([A-Z]+ [^']+)':\s*importController\./g)]
      .map((match) => match[1]);

    expect(importRoutes).to.have.length.greaterThan(0);
    expect([...SCOPED_API_KEY_IMPORT_ROUTES].sort()).to.deep.equal([...importRoutes].sort());
  });

  // A route added later under an import path (e.g. a static `GET /tools/import/jobs/stats` on
  // another controller) would pass the gate as `:jobId`. Every router key the gate accepts must
  // therefore belong to importController. src/index.js also re-checks the matched handler.
  it('accepts no router key that belongs to another controller', () => {
    const source = fs.readFileSync(path.join(testDir, '..', '..', 'src', 'routes', 'index.js'), 'utf8');
    const routes = [...source.matchAll(/'([A-Z]+) (\/[^']*)':\s*([A-Za-z0-9_.]+)/g)];
    expect(routes.length, 'route definitions parsed').to.be.greaterThan(100);

    const accepted = routes
      .filter(([, method, routePath]) => isScopedApiKeyImportRoute(
        method,
        routePath.split('/').map((part) => (part.startsWith(':') ? 'x' : part)).join('/'),
      ))
      .map(([, method, routePath, handlerRef]) => `${method} ${routePath} -> ${handlerRef}`);

    expect(accepted).to.have.length(SCOPED_API_KEY_IMPORT_ROUTES.length);
    accepted.forEach((route) => expect(route).to.match(/ -> importController\./));
  });

  [
    ['POST', '/tools/import/jobs'],
    ['GET', '/tools/import/jobs/job-1'],
    ['DELETE', '/tools/import/jobs/job-1'],
    ['PATCH', '/tools/import/jobs/job-1'],
    ['GET', '/tools/import/jobs/job-1/progress'],
    ['POST', '/tools/import/jobs/job-1/result'],
    ['GET', '/tools/import/jobs/by-date-range/2026-01-01/2026-01-31/all-jobs'],
    ['post', 'tools/import/jobs'],
    // Empty segments are dropped exactly as matchPath drops them.
    ['POST', '/tools/import/jobs/'],
    ['GET', '//tools/import/jobs/job-1'],
  ].forEach(([method, suffix]) => {
    it(`matches ${method} ${suffix}`, () => {
      expect(isScopedApiKeyImportRoute(method, suffix)).to.equal(true);
    });
  });

  [
    ['GET', '/projects'],
    ['GET', '/tools/import/jobs/job-1?x=1'],
    ['GET', '/tools/import/jobs/x?/../progress'],
    ['GET', '/tools/import/jobs'],
    ['PUT', '/tools/import/jobs/job-1'],
    ['POST', '/tools/import/jobs/job-1/progress'],
    ['GET', '/tools/import/jobs/job-1/progress/extra'],
    ['GET', '/tools/import/jobs-admin/job-1'],
    ['GET', '/tools/import'],
    ['POST', '/tools/import/jobsX'],
    [undefined, '/tools/import/jobs/job-1'],
    ['GET', undefined],
    ['', ''],
  ].forEach(([method, suffix]) => {
    it(`does not match ${method} ${suffix}`, () => {
      expect(isScopedApiKeyImportRoute(method, suffix)).to.equal(false);
    });
  });
});
