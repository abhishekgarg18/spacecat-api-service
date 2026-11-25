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

import { validateFact, parseDomainToBaseURL, canonicalImsOrgId } from '../../../src/support/abv-onboarding/fact.js';

const GOOD = {
  specVersion: '1.0',
  type: 'com.adobe.bep.org-provisioned',
  factId: 'f-1',
  occurredAt: '2026-09-26T00:00:00Z',
  imsOrgId: 'A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg',
  subject: 'x@AdobeID',
  domain: 'example.com',
  companyName: 'Example',
};

// Returns a copy of GOOD with `key` removed - avoids unused destructured vars.
const without = (key) => {
  const copy = { ...GOOD };
  delete copy[key];
  return copy;
};

describe('ABV onboarding - validateFact', () => {
  it('accepts a well-formed fact', () => {
    const r = validateFact(GOOD);
    expect(r.ok).to.be.true;
    expect(r.fact.baseURL).to.equal('https://example.com');
    expect(r.fact.brandName).to.equal('Example');
    expect(r.fact.factId).to.equal('f-1');
    expect(r.fact.imsOrgId).to.equal('A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg');
    expect(r.fact.subject).to.equal('x@AdobeID');
    expect(r.fact.domain).to.equal('example.com');
    expect(r.fact.occurredAt).to.equal('2026-09-26T00:00:00Z');
  });

  it('canonicalises a mixed-case imsOrgId (uppercase id, literal @AdobeOrg)', () => {
    const r = validateFact({ ...GOOD, imsOrgId: 'a1b2c3d4e5f6a7b8c9d0e1f2@adobeorg' });
    expect(r.ok).to.be.true;
    expect(r.fact.imsOrgId).to.equal('A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg');
  });

  it('trims domain and companyName', () => {
    const r = validateFact({ ...GOOD, domain: '  example.com ', companyName: ' Example ' });
    expect(r.ok).to.be.true;
    expect(r.fact.domain).to.equal('example.com');
    expect(r.fact.baseURL).to.equal('https://example.com');
    expect(r.fact.brandName).to.equal('Example');
  });

  [
    ['an IPv4 literal (metadata endpoint)', '169.254.169.254'],
    ['localhost', 'localhost'],
    ['a single-label internal host', 'intranet'],
    ['an IPv6 literal', '[::1]'],
    ['a reserved internal TLD (LLMO-8854)', 'metadata.internal'],
    ['an mDNS name', 'printer.local'],
  ].forEach(([name, domain]) => {
    it(`rejects ${name} as domain (SSRF guard)`, () => {
      const r = validateFact({ ...GOOD, domain });
      expect(r.ok).to.be.false;
      expect(r.code).to.equal(400);
      expect(r.message).to.equal('invalid domain');
    });
  });

  it('rejects a domain longer than 253 characters', () => {
    const r = validateFact({ ...GOOD, domain: `${'a'.repeat(250)}.com` });
    expect(r.code).to.equal(400);
    expect(r.message).to.equal('domain is too long');
  });

  it('rejects a companyName longer than 256 characters', () => {
    const r = validateFact({ ...GOOD, companyName: 'x'.repeat(257) });
    expect(r.code).to.equal(400);
    expect(r.message).to.equal('companyName is too long');
  });

  it('rejects a domain that does not form a valid URL', () => {
    const r = validateFact({ ...GOOD, domain: 'exa mple.com' });
    expect(r.code).to.equal(400);
    expect(r.message).to.equal('invalid domain');
  });

  ['example.com/<!channel>', 'example.com/path', 'example.com?x=1', 'example.com#frag', 'user:pw@example.com'].forEach((domain) => {
    it(`rejects a domain that is not a bare host (${domain})`, () => {
      const r = validateFact({ ...GOOD, domain });
      expect(r.code).to.equal(400);
      expect(r.message).to.equal('invalid domain');
    });
  });

  ['example.com:8080', 'example.com:443', 'https://example.com:443', 'http://example.com:80'].forEach((domain) => {
    it(`rejects a domain with an explicit port (${domain})`, () => {
      const r = validateFact({ ...GOOD, domain });
      expect(r.code).to.equal(400);
      expect(r.message).to.equal('invalid domain');
    });
  });

  it('normalises an http:// domain to the https baseURL (one key per host)', () => {
    const r = validateFact({ ...GOOD, domain: 'http://example.com' });
    expect(r.ok).to.be.true;
    expect(r.fact.baseURL).to.equal('https://example.com');
  });

  it('rejects an occurredAt that is present but not an ISO date', () => {
    const r = validateFact({ ...GOOD, occurredAt: 'yesterday' });
    expect(r.code).to.equal(400);
    expect(r.message).to.equal('bad occurredAt');
  });

  ['Acme\u0000Corp', 'Acme\nCorp', 'Acme <!channel>', 'Acme\u0085Corp'].forEach((companyName) => {
    it(`rejects a companyName with control characters or angle brackets (${JSON.stringify(companyName)})`, () => {
      const r = validateFact({ ...GOOD, companyName });
      expect(r.code).to.equal(400);
      expect(r.message).to.equal('bad companyName');
    });
  });

  it('accepts a companyName with ordinary punctuation and non-ASCII letters', () => {
    const r = validateFact({ ...GOOD, companyName: 'Müller & Söhne, Inc. (EU)' });
    expect(r.ok).to.be.true;
  });

  ['example.com.', 'https://example.com./', 'http://example.com.'].forEach((domain) => {
    it(`normalises a trailing-dot host to the same baseURL (${domain})`, () => {
      const r = validateFact({ ...GOOD, domain });
      expect(r.ok).to.be.true;
      expect(r.fact.baseURL).to.equal('https://example.com');
    });
  });

  ['example.com..', '.example.com', 'example..com'].forEach((domain) => {
    it(`rejects a host with an empty label (${domain})`, () => {
      const r = validateFact({ ...GOOD, domain });
      expect(r.code).to.equal(400);
      expect(r.message).to.equal('invalid domain');
    });
  });

  it('accepts a domain given with a scheme and trailing slash', () => {
    const r = validateFact({ ...GOOD, domain: 'https://example.com/' });
    expect(r.ok).to.be.true;
    expect(r.fact.baseURL).to.equal('https://example.com');
  });

  [
    ['factId', 'x'.repeat(257)],
    ['factId', 'f 1'],
    ['factId', 'f-1\n<!channel>'],
    ['subject', 's'.repeat(257)],
    ['subject', 'x y@AdobeID'],
  ].forEach(([field, value]) => {
    it(`rejects a ${field} that is too long or has whitespace/control characters`, () => {
      const r = validateFact({ ...GOOD, [field]: value });
      expect(r.code).to.equal(400);
      expect(r.message).to.equal(`bad ${field}`);
    });
  });

  it('defaults to an empty body when none is supplied', () => {
    const r = validateFact();
    expect(r.ok).to.be.false;
    expect(r.code).to.equal(400);
  });

  it('rejects an unsupported type', () => {
    const r = validateFact({ ...GOOD, type: 'x' });
    expect(r.ok).to.be.false;
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/type/);
  });

  it('rejects a missing specVersion', () => {
    const r = validateFact(without('specVersion'));
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/specVersion/);
  });

  it('rejects an unsupported specVersion', () => {
    const r = validateFact({ ...GOOD, specVersion: '99.0' });
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/specVersion/);
  });

  ['1.0', '1.1', '1.10'].forEach((specVersion) => {
    it(`accepts any minor of major 1 (${specVersion})`, () => {
      const r = validateFact({ ...GOOD, specVersion });
      expect(r.ok).to.be.true;
      expect(r.fact.specVersion).to.equal(specVersion);
    });
  });

  ['2.0', '1', '1.01', '01.0', '1.0.0', ' 1.0', '1.0\n', 1.1].forEach((specVersion) => {
    it(`rejects a specVersion outside major 1 (${JSON.stringify(specVersion)})`, () => {
      const r = validateFact({ ...GOOD, specVersion });
      expect(r.code).to.equal(400);
      expect(r.message).to.match(/specVersion/);
    });
  });

  it('ignores an unknown field (tolerant reader within major 1)', () => {
    const r = validateFact({ ...GOOD, specVersion: '1.2', somethingNew: { a: 1 } });
    expect(r.ok).to.be.true;
    expect(r.fact).to.not.have.property('somethingNew');
  });

  describe('brandName (fact 1.1)', () => {
    const v11 = { ...GOOD, specVersion: '1.1', companyName: 'Example Inc.' };

    it('uses brandName as the brand while companyName stays the organization name', () => {
      const r = validateFact({ ...v11, brandName: 'Example Brand' });
      expect(r.ok).to.be.true;
      expect(r.fact.brandName).to.equal('Example Brand');
    });

    it('trims brandName as JavaScript trim() does (incl. U+FEFF and U+00A0)', () => {
      const r = validateFact({ ...v11, brandName: '\uFEFF\u00A0 Example Brand \n' });
      expect(r.ok).to.be.true;
      expect(r.fact.brandName).to.equal('Example Brand');
    });

    it('falls back to companyName when a 1.1 fact has no brandName (legacy omit)', () => {
      const r = validateFact(v11);
      expect(r.ok).to.be.true;
      expect(r.fact.brandName).to.equal('Example Inc.');
    });

    it('treats a null brandName as absent and falls back to companyName', () => {
      const r = validateFact({ ...v11, brandName: null });
      expect(r.ok).to.be.true;
      expect(r.fact.brandName).to.equal('Example Inc.');
    });

    it('keeps companyName as the brand for a 1.0 fact', () => {
      const r = validateFact({ ...GOOD, companyName: ' Example ' });
      expect(r.fact.brandName).to.equal('Example');
    });

    it('accepts a brandName of exactly 256 characters and non-ASCII letters', () => {
      expect(validateFact({ ...v11, brandName: 'x'.repeat(256) }).ok).to.be.true;
      expect(validateFact({ ...v11, brandName: 'Müller & Söhne' }).fact.brandName)
        .to.equal('Müller & Söhne');
    });

    ['', ' \t', '\uFEFF', '\u00A0\uFEFF', 'x'.repeat(257), 'Ex\u0000ample',
      'Ex\u0005ample', 'Ex\u007Fample', 'Ex\u0085ample', '<b>', 'a>b', 42,
    ].forEach((brandName) => {
      it(`rejects a bad brandName (${JSON.stringify(brandName)})`, () => {
        const r = validateFact({ ...v11, brandName });
        expect(r.ok).to.be.false;
        expect(r.code).to.equal(400);
        expect(r.message).to.equal('bad brandName');
      });
    });
  });

  describe('orgAdminId (fact 1.2, BEP ADR-0008)', () => {
    const v12 = { ...GOOD, specVersion: '1.2' };
    const PROFILE = '1CD583D56AEF0AAC0A494137@1cd483d56aef0aac494137.e';

    it('accepts a 1.2 fact with orgAdminId and passes it through', () => {
      const r = validateFact({ ...v12, orgAdminId: PROFILE });
      expect(r.ok).to.be.true;
      expect(r.fact.specVersion).to.equal('1.2');
      expect(r.fact.orgAdminId).to.equal(PROFILE);
      expect(r.fact.subject).to.equal('x@AdobeID');
    });

    it('accepts a 1.2 fact without orgAdminId (omitted)', () => {
      const r = validateFact(v12);
      expect(r.ok).to.be.true;
      expect(r.fact.orgAdminId).to.be.undefined;
    });

    it('treats a null orgAdminId as absent', () => {
      const r = validateFact({ ...v12, orgAdminId: null });
      expect(r.ok).to.be.true;
      expect(r.fact.orgAdminId).to.be.undefined;
    });

    it('accepts an orgAdminId of exactly 255 characters', () => {
      const id = `${'a'.repeat(245)}@AdobeID.e`;
      expect(id).to.have.length(255);
      expect(validateFact({ ...v12, orgAdminId: id }).fact.orgAdminId).to.equal(id);
    });

    [
      '', 'noat', '@AdobeID', 'x@', 'a@b@c', 'x y@AdobeID', 'x@AdobeID ', '\tx@AdobeID',
      'x@Adobe\u00A0ID', 'x\u00E9@AdobeID', `${'a'.repeat(246)}@AdobeID.e`, 42, {}, ['x@AdobeID'],
    ].forEach((orgAdminId) => {
      it(`rejects a bad orgAdminId (${JSON.stringify(orgAdminId)})`, () => {
        const r = validateFact({ ...v12, orgAdminId });
        expect(r.ok).to.be.false;
        expect(r.code).to.equal(400);
        expect(r.message).to.equal('bad orgAdminId');
      });
    });
  });

  it('rejects a missing factId', () => {
    const r = validateFact(without('factId'));
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/factId/);
  });

  it('rejects a bad imsOrgId shape', () => {
    const r = validateFact({ ...GOOD, imsOrgId: 'nope' });
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/imsOrgId/);
  });

  it('rejects a missing imsOrgId', () => {
    const r = validateFact(without('imsOrgId'));
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/imsOrgId/);
  });

  it('rejects a missing subject', () => {
    const r = validateFact(without('subject'));
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/subject/);
  });

  // ADR-0014 A6-5 item 1: a fact without a domain is valid and onboards the org only.
  it('accepts a fact without a domain as an org-only onboarding', () => {
    const r = validateFact(without('domain'));
    expect(r.ok).to.be.true;
    expect(r.fact.orgOnly).to.be.true;
    expect(r.fact).to.not.have.any.keys('domain', 'baseURL');
    expect(r.fact.imsOrgId).to.equal('A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg');
    expect(r.fact.brandName).to.equal('Example');
  });

  [['null', null], ['an empty string', ''], ['whitespace', '   ']].forEach(([name, domain]) => {
    it(`treats ${name} as an absent domain (org-only)`, () => {
      const r = validateFact({ ...GOOD, domain });
      expect(r.ok).to.be.true;
      expect(r.fact.orgOnly).to.be.true;
      expect(r.fact).to.not.have.any.keys('domain', 'baseURL');
    });
  });

  it('keeps the brandName of an org-only fact', () => {
    const r = validateFact({ ...without('domain'), brandName: ' Brand ' });
    expect(r.ok).to.be.true;
    expect(r.fact.brandName).to.equal('Brand');
  });

  it('rejects a non-string domain', () => {
    const r = validateFact({ ...GOOD, domain: 42 });
    expect(r.code).to.equal(400);
    expect(r.message).to.equal('bad domain');
  });

  it('a fact with a domain is not org-only', () => {
    const r = validateFact(GOOD);
    expect(r.fact).to.not.have.property('orgOnly');
  });

  it('an org-only fact still requires companyName', () => {
    const copy = without('domain');
    delete copy.companyName;
    const r = validateFact(copy);
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/companyName/);
  });

  it('rejects a missing companyName', () => {
    const r = validateFact(without('companyName'));
    expect(r.code).to.equal(400);
    expect(r.message).to.match(/companyName/);
  });
});

describe('parseDomainToBaseURL', () => {
  it('composes the same baseURL validateFact derives', () => {
    const { baseURL } = parseDomainToBaseURL('Example.com.');
    expect(baseURL).to.equal('https://example.com');
    expect(validateFact({ ...GOOD, domain: 'https://Example.com./' }).fact.baseURL)
      .to.equal(baseURL);
  });

  it('rejects a port, a path, an IP literal and a single-label host', () => {
    ['example.com:8080', 'example.com/x', '10.0.0.1', 'localhost', 'a..b.com'].forEach((d) => {
      expect(parseDomainToBaseURL(d).ok, d).to.equal(false);
    });
  });
});

describe('canonicalImsOrgId', () => {
  it('upper-cases the id and normalises the suffix', () => {
    expect(canonicalImsOrgId('a1b2c3d4e5f6a7b8c9d0e1f2@adobeorg'))
      .to.equal('A1B2C3D4E5F6A7B8C9D0E1F2@AdobeOrg');
  });

  it('returns null for anything that is not an IMS org id', () => {
    expect(canonicalImsOrgId('nope')).to.equal(null);
    expect(canonicalImsOrgId(undefined)).to.equal(null);
    expect(canonicalImsOrgId(5)).to.equal(null);
  });
});
