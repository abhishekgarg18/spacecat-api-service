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

import {
  isScopedApiKeyOrgAllowed,
  SCOPED_API_KEY_ALLOWED_IMS_ORGS,
} from '../../src/support/scoped-api-key-allowlist.js';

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
