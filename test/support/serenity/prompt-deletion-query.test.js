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
  parsePromptDeletionQuery,
  encodePromptDeletionCursor,
  PROMPT_DELETION_QUERY_DEFAULT_LIMIT,
  PROMPT_DELETION_QUERY_MAX_LIMIT,
} from '../../../src/support/serenity/prompt-deletion-query.js';

const BRAND_ID = 'd1111111-1111-4111-b111-111111111111';
const ROW_ID = 'a2222222-2222-4222-a222-222222222222';
const FIXED_NOW = '2026-11-09T12:00:00.000Z';
const clock = () => FIXED_NOW;
const parseQuery = (query = {}, kind = 'events', brandId = BRAND_ID, options = { now: clock }) => (
  parsePromptDeletionQuery(query, kind, brandId, options)
);
const cursorFor = (overrides = {}) => encodePromptDeletionCursor({
  kind: 'events',
  brandId: BRAND_ID,
  deletionType: undefined,
  from: undefined,
  to: undefined,
  beforeDeletedAt: '2026-11-01T10:20:30.000Z',
  beforeId: ROW_ID,
  asOf: FIXED_NOW,
  ...overrides,
});

describe('parsePromptDeletionQuery', () => {
  describe('limit', () => {
    it('defaults to 50 when omitted', () => {
      const parsed = parseQuery({});
      expect(parsed.limit).to.equal(PROMPT_DELETION_QUERY_DEFAULT_LIMIT);
      expect(PROMPT_DELETION_QUERY_DEFAULT_LIMIT).to.equal(50);
    });

    it('accepts the maximum of 200', () => {
      const parsed = parseQuery({ limit: '200' });
      expect(parsed.limit).to.equal(200);
      expect(PROMPT_DELETION_QUERY_MAX_LIMIT).to.equal(200);
    });

    it('rejects a limit above the maximum rather than clamping it', () => {
      expect(() => parseQuery({ limit: '201' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects zero', () => {
      expect(() => parseQuery({ limit: '0' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a negative limit', () => {
      expect(() => parseQuery({ limit: '-5' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a fractional limit', () => {
      expect(() => parseQuery({ limit: '1.5' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a non-numeric limit', () => {
      expect(() => parseQuery({ limit: 'fifty' }))
        .to.throw().with.property('status', 400);
    });
  });

  describe('deletionType', () => {
    ['prompt', 'market', 'deactivate'].forEach((deletionType) => {
      it(`accepts deletionType "${deletionType}" for kind events`, () => {
        const parsed = parseQuery({ deletionType });
        expect(parsed.deletionType).to.equal(deletionType);
      });
    });

    it('leaves deletionType undefined for events when omitted (no filter)', () => {
      const parsed = parseQuery({});
      expect(parsed.deletionType).to.equal(undefined);
    });

    it('rejects an unknown deletionType for kind events', () => {
      expect(() => parseQuery({ deletionType: 'bogus' }))
        .to.throw().with.property('status', 400);
    });

    it('forces deletionType to "prompt" for kind prompts when omitted', () => {
      const parsed = parseQuery({}, 'prompts');
      expect(parsed.deletionType).to.equal('prompt');
    });

    it('rejects a deletionType other than "prompt" for kind prompts', () => {
      expect(() => parseQuery({ deletionType: 'market' }, 'prompts'))
        .to.throw().with.property('status', 400);
    });

    it('rejects "reason" as a query parameter: it is not an event-type alias for deletionType (kind events)', () => {
      expect(() => parseQuery({ reason: 'market' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects "reason" as a query parameter even when it names an actual ledger removal code, not a type (kind events)', () => {
      expect(() => parseQuery({ reason: 'OFF_FOCUS' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects "reason" as a query parameter for kind prompts too', () => {
      expect(() => parseQuery({ reason: 'prompt' }, 'prompts'))
        .to.throw().with.property('status', 400);
    });

    it('rejects "reason" alongside a valid deletionType rather than ignoring the alias', () => {
      expect(() => parseQuery({
        reason: 'market', deletionType: 'market',
      })).to.throw().with.property('status', 400);
    });
  });

  describe('from / to', () => {
    it('accepts a valid inclusive-from / exclusive-to range', () => {
      const parsed = parseQuery({
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-01T00:00:00.000Z',
      });
      expect(parsed.from).to.equal('2026-01-01T00:00:00.000Z');
      expect(parsed.to).to.equal('2026-02-01T00:00:00.000Z');
    });

    it('rejects a from date without a timezone offset', () => {
      expect(() => parseQuery({ from: '2026-01-01T00:00:00.000' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a to date without a timezone offset', () => {
      expect(() => parseQuery({ to: '2026-01-01T00:00:00.000' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a malformed date string', () => {
      expect(() => parseQuery({ from: 'not-a-date' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a reversed range (to before from)', () => {
      expect(() => parseQuery({
        from: '2026-02-01T00:00:00.000Z',
        to: '2026-01-01T00:00:00.000Z',
      })).to.throw().with.property('status', 400);
    });

    it('rejects an equal range (to equal to from, since to is exclusive)', () => {
      expect(() => parseQuery({
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-01-01T00:00:00.000Z',
      })).to.throw().with.property('status', 400);
    });

    it('accepts an ordinary ISO bound with no fractional seconds', () => {
      const parsed = parseQuery({ from: '2026-10-15T00:00:00Z' });
      expect(parsed.from).to.equal('2026-10-15T00:00:00Z');
    });

    [1, 2, 3, 4, 5, 6].forEach((digits) => {
      it(`accepts ${digits}-fraction-digit ISO bounds`, () => {
        const frac = '123456'.slice(0, digits);
        const from = `2026-10-15T00:00:00.${frac}Z`;
        const parsed = parseQuery({ from });
        expect(parsed.from).to.equal(from);
      });
    });

    ['+05:30', '-08:00', '+00:00', '+15:59', '-15:59'].forEach((offset) => {
      it(`accepts a valid non-Z offset "${offset}"`, () => {
        const from = `2026-10-15T00:00:00${offset}`;
        const parsed = parseQuery({ from });
        expect(parsed.from).to.equal(from);
      });
    });

    it('accepts a valid range entirely within one millisecond (microsecond-only separation)', () => {
      const parsed = parseQuery({
        from: '2026-10-15T00:00:00.123450Z',
        to: '2026-10-15T00:00:00.123455Z',
      });
      expect(parsed.from).to.equal('2026-10-15T00:00:00.123450Z');
      expect(parsed.to).to.equal('2026-10-15T00:00:00.123455Z');
    });

    it('rejects a range that is reversed only at microsecond resolution (Date.parse would collapse it to equal)', () => {
      expect(() => parseQuery({
        from: '2026-10-15T00:00:00.123455Z',
        to: '2026-10-15T00:00:00.123450Z',
      })).to.throw().with.property('status', 400);
    });

    it('correctly ranks a range across different UTC offsets (from is later wall-clock but earlier UTC instant)', () => {
      const parsed = parseQuery({
        from: '2026-01-01T05:00:00+01:00',
        to: '2026-01-01T04:30:00Z',
      });
      expect(parsed.from).to.equal('2026-01-01T05:00:00+01:00');
      expect(parsed.to).to.equal('2026-01-01T04:30:00Z');
    });

    it('rejects a range across offsets that is genuinely reversed in true UTC terms', () => {
      expect(() => parseQuery({
        from: '2026-01-01T05:00:00+01:00',
        to: '2026-01-01T03:30:00Z',
      })).to.throw().with.property('status', 400);
    });

    it('accepts Feb 29 on a leap year', () => {
      const parsed = parseQuery({ from: '2024-02-29T00:00:00Z' });
      expect(parsed.from).to.equal('2024-02-29T00:00:00Z');
    });

    [
      ['year zero', '0000-01-01T00:00:00Z'],
      ['month 13', '2026-13-01T00:00:00Z'],
      ['day 32', '2026-01-32T00:00:00Z'],
      ['April 31 (April has 30 days)', '2026-04-31T00:00:00Z'],
      ['Feb 29 on a non-leap year', '2026-02-29T00:00:00Z'],
      ['hour 24', '2026-01-01T24:00:00Z'],
      ['minute 60', '2026-01-01T00:60:00Z'],
      ['second 60', '2026-01-01T00:00:60Z'],
      ['an impossible offset', '2026-01-01T00:00:00+99:99'],
      ['the fully impossible value from the review findings', '2026-99-99T99:99:99.123456+99:99'],
      ['an offset beyond PostgreSQL\'s +/-15:59 bound (+16:00)', '2026-10-15T00:00:00+16:00'],
      ['an offset beyond PostgreSQL\'s +/-15:59 bound (-16:00)', '2026-10-15T00:00:00-16:00'],
    ].forEach(([label, value]) => {
      it(`rejects a calendar-invalid from bound (${label})`, () => {
        expect(() => parseQuery({ from: value }))
          .to.throw().with.property('status', 400);
      });
    });
  });

  describe('first page (no cursor)', () => {
    it('leaves beforeDeletedAt/beforeId undefined and stamps asOf from the clock', () => {
      const parsed = parseQuery({});
      expect(parsed.beforeDeletedAt).to.equal(undefined);
      expect(parsed.beforeId).to.equal(undefined);
      expect(parsed.asOf).to.equal(FIXED_NOW);
    });
  });

  describe('cursor', () => {
    const baseParsed = () => parseQuery({});

    it('round-trips a cursor built from a prior page, preserving microsecond precision', () => {
      const microsecondTimestamp = '2026-11-01T10:20:30.123456Z';
      const cursor = cursorFor({
        beforeDeletedAt: microsecondTimestamp,
      });
      const parsed = parseQuery({ cursor });
      expect(parsed.beforeDeletedAt).to.equal(microsecondTimestamp);
      expect(parsed.beforeId).to.equal(ROW_ID);
      expect(parsed.asOf).to.equal(FIXED_NOW);
    });

    it('carries the first page asOf forward rather than re-stamping it', () => {
      const earlierAsOf = '2026-11-01T00:00:00.000Z';
      const cursor = cursorFor({
        asOf: earlierAsOf,
      });
      const parsed = parseQuery({ cursor });
      expect(parsed.asOf).to.equal(earlierAsOf);
    });

    it('rejects a garbage cursor string', () => {
      expect(() => parseQuery({ cursor: 'not-a-real-cursor' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a well-formed cursor minted for a different brand', () => {
      const cursor = cursorFor({
        brandId: 'e3333333-3333-4333-a333-333333333333',
      });
      expect(() => parseQuery({ cursor }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a well-formed cursor minted for a different endpoint kind', () => {
      const cursor = cursorFor({
        kind: 'prompts',
        deletionType: 'prompt',
      });
      expect(() => parseQuery({ cursor }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a well-formed cursor minted under a different deletionType filter', () => {
      const cursor = cursorFor({
        deletionType: 'market',
      });
      expect(() => parseQuery({ cursor, deletionType: 'prompt' }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a well-formed cursor minted under a different from/to range', () => {
      const cursor = cursorFor({
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-01T00:00:00.000Z',
      });
      expect(() => parseQuery({
        cursor,
        from: '2026-03-01T00:00:00.000Z',
        to: '2026-04-01T00:00:00.000Z',
      })).to.throw().with.property('status', 400);
    });

    it('rejects a cursor with a malformed beforeId', () => {
      const cursor = cursorFor({
        beforeId: 'not-a-uuid',
      });
      expect(() => parseQuery({ cursor }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a cursor whose beforeDeletedAt names an impossible calendar date (review finding)', () => {
      const cursor = cursorFor({
        beforeDeletedAt: '2026-99-99T99:99:99.123456+99:99',
      });
      expect(() => parseQuery({ cursor }))
        .to.throw().with.property('status', 400);
    });

    ['beforeDeletedAt', 'asOf'].forEach((field) => {
      it(`rejects year zero in cursor ${field}`, () => {
        expect(() => parseQuery({ cursor: cursorFor({ [field]: '0000-01-01T00:00:00Z' }) }))
          .to.throw().with.property('status', 400);
      });
    });

    it('preserves a supported low-year timestamp in the cursor', () => {
      const timestamp = '0001-01-01T00:00:00.123456Z';
      const parsed = parseQuery({ cursor: cursorFor({ beforeDeletedAt: timestamp }) });
      expect(parsed.beforeDeletedAt).to.equal(timestamp);
    });

    it('rejects a cursor whose asOf names an impossible calendar date', () => {
      const cursor = cursorFor({
        asOf: '2026-02-30T00:00:00Z',
      });
      expect(() => parseQuery({ cursor }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a cursor whose beforeDeletedAt carries an offset beyond PostgreSQL\'s +/-15:59 bound', () => {
      const cursor = cursorFor({
        beforeDeletedAt: '2026-11-01T10:20:30+16:00',
      });
      expect(() => parseQuery({ cursor }))
        .to.throw().with.property('status', 400);
    });

    it('rejects a cursor whose asOf carries a negative offset beyond PostgreSQL\'s +/-15:59 bound', () => {
      const cursor = cursorFor({
        asOf: '2026-11-01T10:20:30-16:00',
      });
      expect(() => parseQuery({ cursor }))
        .to.throw().with.property('status', 400);
    });

    it('accepts a cursor whose beforeDeletedAt/asOf carry an offset exactly at PostgreSQL\'s +/-15:59 bound', () => {
      const cursor = cursorFor({
        beforeDeletedAt: '2026-11-01T10:20:30+15:59',
        asOf: '2026-11-01T10:20:30-15:59',
      });
      const parsed = parseQuery({ cursor });
      expect(parsed.beforeDeletedAt).to.equal('2026-11-01T10:20:30+15:59');
      expect(parsed.asOf).to.equal('2026-11-01T10:20:30-15:59');
    });

    it('is independent of the base parser call (sanity: base case still has no cursor fields)', () => {
      const parsed = baseParsed();
      expect(parsed.beforeDeletedAt).to.equal(undefined);
    });
  });

  describe('kind / brandId invariants', () => {
    it('throws when kind is not events or prompts', () => {
      expect(() => parseQuery({}, 'bogus', BRAND_ID, { now: clock }))
        .to.throw().with.property('status', 400);
    });

    it('throws when brandId is missing', () => {
      expect(() => parseQuery({}, 'events', '', { now: clock }))
        .to.throw().with.property('status', 400);
    });
  });
});

describe('encodePromptDeletionCursor', () => {
  it('produces an opaque, URL-safe string', () => {
    const cursor = cursorFor({
      kind: 'events',
      brandId: BRAND_ID,
      deletionType: undefined,
      from: undefined,
      to: undefined,
      beforeDeletedAt: '2026-11-01T10:20:30.123456Z',
      beforeId: ROW_ID,
      asOf: FIXED_NOW,
    });
    expect(cursor).to.be.a('string');
    expect(cursor).to.match(/^[A-Za-z0-9_-]+$/);
  });
});
