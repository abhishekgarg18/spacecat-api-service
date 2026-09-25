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
  validateDateRange, validateLimit, validateEnum,
} from '../../../src/support/market-discovery/validation.js';

/**
 * These two guards are the reason a malformed request costs nothing upstream, so each rule the
 * OpenAPI contract publishes is pinned here rather than only in the integration suite.
 */
describe('Market Discovery request validation', () => {
  describe('validateDateRange', () => {
    it('accepts both dates absent, which means the provider default window', () => {
      expect(validateDateRange(null, null, 31)).to.equal(null);
    });

    it('rejects one date without the other', () => {
      expect(validateDateRange('2026-01-01', null, 31)).to.match(/both a start and end date/);
      expect(validateDateRange(null, '2026-01-31', 31)).to.match(/both a start and end date/);
    });

    it('accepts a valid range within the cap', () => {
      expect(validateDateRange('2026-01-01', '2026-01-31', 31)).to.equal(null);
    });

    it('rejects a malformed or non-YYYY-MM-DD date', () => {
      for (const bad of ['01-01-2026', '2026/01/01', '2026-1-1', 'yesterday', '']) {
        expect(validateDateRange(bad, '2026-01-31', 31), bad).to.match(/YYYY-MM-DD/);
      }
    });

    it('rejects a date that looks well-formed but is not a real calendar day', () => {
      expect(validateDateRange('2026-02-30', '2026-03-01', 31)).to.match(/YYYY-MM-DD/);
      expect(validateDateRange('2026-13-01', '2026-13-02', 31)).to.match(/YYYY-MM-DD/);
    });

    it('rejects a reversed range, which the contract says must not happen', () => {
      expect(validateDateRange('2026-01-31', '2026-01-01', 31))
        .to.match(/end date must be on or after/);
    });

    it('rejects a range wider than the cap, counting inclusively', () => {
      // 1st to 31st inclusive is exactly 31 days.
      expect(validateDateRange('2026-01-01', '2026-01-31', 31)).to.equal(null);
      expect(validateDateRange('2026-01-01', '2026-02-01', 31)).to.match(/must not exceed 31 days/);
    });

    it('applies no cap when the endpoint declares none', () => {
      expect(validateDateRange('2000-01-01', '2026-12-31', null)).to.equal(null);
    });
  });

  describe('validateLimit', () => {
    it('accepts an absent limit', () => {
      expect(validateLimit(undefined, 500)).to.equal(null);
      expect(validateLimit(null, 500)).to.equal(null);
      expect(validateLimit('', 500)).to.equal(null);
    });

    it('accepts a limit inside the ceiling, as a string or a number', () => {
      expect(validateLimit('50', 500)).to.equal(null);
      expect(validateLimit(500, 500)).to.equal(null);
      expect(validateLimit(1, 500)).to.equal(null);
    });

    it('rejects a non-integer limit', () => {
      for (const bad of ['abc', '1.5', '-1', '1e3', ' 5']) {
        expect(validateLimit(bad, 500), bad).to.match(/positive integer/);
      }
    });

    it('rejects a limit above the ceiling or below one', () => {
      expect(validateLimit('501', 500)).to.match(/between 1 and 500/);
      expect(validateLimit('1000000', 500)).to.match(/between 1 and 500/);
      expect(validateLimit('0', 500)).to.match(/between 1 and 500/);
    });

    it('ignores a limit for an endpoint that declares no ceiling', () => {
      expect(validateLimit('1000000', undefined)).to.equal(null);
    });
  });

  describe('validateEnum', () => {
    it('accepts an absent value', () => {
      expect(validateEnum(undefined, ['asc', 'desc'], 'sort_order')).to.equal(null);
      expect(validateEnum(null, ['asc', 'desc'], 'sort_order')).to.equal(null);
      expect(validateEnum('', ['asc', 'desc'], 'sort_order')).to.equal(null);
    });

    it('accepts a value in the allowed set', () => {
      expect(validateEnum('asc', ['asc', 'desc'], 'sort_order')).to.equal(null);
      expect(validateEnum('desc', ['asc', 'desc'], 'sort_order')).to.equal(null);
    });

    it('rejects a value outside the allowed set, naming the param and the allowed values', () => {
      expect(validateEnum('ascending', ['asc', 'desc'], 'sort_order'))
        .to.equal('sort_order must be one of: asc, desc.');
    });

    it('ignores a value for a param that declares no enum', () => {
      expect(validateEnum('anything', undefined, 'sentiment')).to.equal(null);
    });
  });
});
