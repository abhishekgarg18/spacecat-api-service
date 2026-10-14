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

/* eslint-disable max-len -- test fixtures and assertion messages are clearer on one line */

import { expect } from 'chai';
import {
  brandHosts, hostOf, normalizeProjectDomain, sameDomain, stripTrailingSlash,
} from '../../../src/support/seo/domain-utils.js';

describe('seo domain-utils', () => {
  describe('hostOf', () => {
    it('strips the scheme, www. and path, and lowercases', () => {
      expect(hostOf('https://WWW.Example-Bank.com/Business?x=1')).to.equal('example-bank.com');
    });

    it('accepts a bare host', () => {
      expect(hostOf('www.example-bank.com')).to.equal('example-bank.com');
    });

    it('keeps other subdomains', () => {
      expect(hostOf('https://business.example-bank.com')).to.equal('business.example-bank.com');
    });

    it('returns null for blank, non-string or unparseable input', () => {
      expect(hostOf('')).to.equal(null);
      expect(hostOf(undefined)).to.equal(null);
      expect(hostOf(42)).to.equal(null);
      expect(hostOf('http://')).to.equal(null);
    });
  });

  describe('normalizeProjectDomain', () => {
    it('lowercases and strips scheme, www. and trailing slashes', () => {
      expect(normalizeProjectDomain(' HTTPS://www.Example-Bank.com// ')).to.equal('example-bank.com');
      expect(normalizeProjectDomain('example-bank.com')).to.equal('example-bank.com');
    });

    it('keeps a path (a path-qualified domain is not a bare host)', () => {
      expect(normalizeProjectDomain('example-bank.com/business')).to.equal('example-bank.com/business');
    });

    it('maps a missing value to the empty string', () => {
      expect(normalizeProjectDomain(null)).to.equal('');
    });
  });

  describe('stripTrailingSlash / sameDomain', () => {
    it('strips every trailing slash', () => {
      expect(stripTrailingSlash('competitor-b.com/business-banking/')).to.equal('competitor-b.com/business-banking');
      expect(stripTrailingSlash(undefined)).to.equal('');
    });

    it('compares ignoring case, whitespace and the benchmark trailing slash', () => {
      expect(sameDomain(' Competitor-B.com ', 'competitor-b.com/')).to.equal(true);
      expect(sameDomain('competitor-b.com', 'competitor-a.com')).to.equal(false);
    });
  });

  describe('brandHosts', () => {
    it('unions baseUrl and the ACTIVE urls, ignoring pending ones', () => {
      const hosts = brandHosts({
        baseUrl: 'https://www.example-bank.com',
        urls: [
          { value: 'https://shop.example-bank.com/x', status: 'active' },
          { value: 'https://unreviewed.com', status: 'pending' },
          { value: 'https://no-status.example-bank.org' },
          { value: 'not a url at all' },
          null,
        ],
      });
      expect([...hosts].sort()).to.deep.equal([
        'example-bank.com', 'no-status.example-bank.org', 'shop.example-bank.com',
      ]);
    });

    it('is empty for a brand with no urls', () => {
      expect(brandHosts({}).size).to.equal(0);
      expect(brandHosts(null).size).to.equal(0);
    });
  });
});
