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

/* eslint-env mocha */
import { expect } from 'chai';

import {
  DegradedReason,
  ItemStatus,
  parsePromptAllowance,
  selectCpaIds,
} from '../../../src/support/prompt-allowance/prompt-allowance-parser.js';

const Q = 'dx_llmo_question_request';
const W = 'cxo_bv_prompts_weekly';

const license = (overrides = {}) => ({
  license_id: 'L1',
  license_status: 'ACTIVE',
  administrable_item_code: 'llm-optimizer',
  configured_product_arrangement_id: 'CPA_1',
  ...overrides,
});
const fi = (cap, extra = {}) => ({ enabled: true, charging_model: { cap, unit: 'PROMPTS' }, ...extra });
const arrangement = (cpaId, fis, extra = {}) => ({
  id: `T_${cpaId}`,
  requested_cpa_id: cpaId,
  administrable_items: { 'llm-optimizer': { fulfillable_items: fis } },
  ...extra,
});
const legacy = (items, id = 'L1') => license({
  license_id: id,
  configured_product_arrangement_id: undefined,
  legacy_data: { fulfillable_items: typeof items === 'string' ? items : JSON.stringify(items) },
});

const parse = (licenses, arrangements = null) => parsePromptAllowance(licenses, arrangements);
const expectDegraded = (result, reason, licenseIds = []) => {
  expect(result).to.deep.equal({ items: [], warnings: [], degraded: { reason, licenseIds } });
};

describe('prompt-allowance-parser', () => {
  describe('selectCpaIds', () => {
    it('returns the distinct valid CPA ids of active top-level llm-optimizer licences', () => {
      expect(selectCpaIds([
        license(),
        license({ license_id: 'L2' }),
        license({ license_id: 'L3', configured_product_arrangement_id: 'CPA_3' }),
        license({ license_id: 'L4', configured_product_arrangement_id: 'bad.id' }),
        license({ license_id: 'L5', license_status: 'EXPIRED', configured_product_arrangement_id: 'X' }),
        license({ license_id: 'L6', parent_license_id: 'L1', configured_product_arrangement_id: 'Y' }),
        license({ license_id: 'L7', administrable_item_code: 'other', configured_product_arrangement_id: 'Z' }),
        license({ license_id: 'L8', configured_product_arrangement_id: undefined }),
      ])).to.deep.equal(['CPA_1', 'CPA_3']);
    });

    it('rejects a non-array', () => {
      expect(() => selectCpaIds(null)).to.throw(TypeError);
    });
  });

  describe('degraded reads', () => {
    it('rejects a non-array', () => {
      expect(() => parse({})).to.throw(TypeError);
    });

    it('no licences -> NO_ACTIVE_LICENSES', () => {
      expectDegraded(parse([]), DegradedReason.NO_ACTIVE_LICENSES);
    });

    it('only inactive or child licences -> NO_ACTIVE_LICENSES', () => {
      expectDegraded(parse([
        license({ license_status: 'EXPIRED' }),
        license({ parent_license_id: 'P' }),
      ]), DegradedReason.NO_ACTIVE_LICENSES);
    });

    it('active licences but none for llm-optimizer -> NO_LLMO_LICENSE', () => {
      expectDegraded(parse([license({ administrable_item_code: 'experience-cloud' })]), DegradedReason.NO_LLMO_LICENSE);
    });

    ['bad.id', 'a:b', 42].forEach((cpa) => {
      it(`CPA id ${JSON.stringify(cpa)} -> INVALID_CPA_ID for that licence`, () => {
        expectDegraded(
          parse([license(), license({ license_id: 'L2', configured_product_arrangement_id: cpa })], [arrangement('CPA_1', { [Q]: fi(5) })]),
          DegradedReason.INVALID_CPA_ID,
          ['L2'],
        );
      });
    });

    it('AOS not called -> FI_DATA_MISSING', () => {
      expectDegraded(parse([license()], null), DegradedReason.FI_DATA_MISSING, ['L1']);
    });

    it('CPA not returned by AOS -> FI_DATA_MISSING', () => {
      expectDegraded(parse([license()], [arrangement('OTHER', { [Q]: fi(5) })]), DegradedReason.FI_DATA_MISSING, ['L1']);
    });

    it('licence without CPA or legacy data -> FI_DATA_MISSING', () => {
      expectDegraded(parse([license({ configured_product_arrangement_id: null })]), DegradedReason.FI_DATA_MISSING, ['L1']);
    });

    it('arrangement without an llm-optimizer item -> FI_DATA_MALFORMED', () => {
      expectDegraded(
        parse([license()], [{ requested_cpa_id: 'CPA_1', administrable_items: { other: {} } }]),
        DegradedReason.FI_DATA_MALFORMED,
        ['L1'],
      );
    });

    [
      ['a string container', 'nope'],
      ['an array container', [fi(5)]],
      ['a null container', null],
      ['a non-object entry', { [Q]: 42 }],
      ['a null entry', { [Q]: null }],
      ['a string enabled flag', { [Q]: fi(5, { enabled: 'false' }) }],
    ].forEach(([name, fis]) => {
      it(`AOS ${name} -> FI_DATA_MALFORMED`, () => {
        expectDegraded(parse([license()], [arrangement('CPA_1', fis)]), DegradedReason.FI_DATA_MALFORMED, ['L1']);
      });
    });

    [
      ['bad JSON', '{'],
      ['a non-array', { code: Q }],
      ['a null entry', [null]],
      ['a number entry', [42]],
      ['a string entry', ['bad']],
      ['an entry without code', [{ charging_model: { cap: 1 } }]],
    ].forEach(([name, items]) => {
      it(`legacy ${name} -> FI_DATA_MALFORMED`, () => {
        expectDegraded(parse([legacy(items)]), DegradedReason.FI_DATA_MALFORMED, ['L1']);
      });
    });

    it('malformed data is reported even when another licence has the FI', () => {
      expectDegraded(
        parse([legacy([{ code: Q, ...fi(5) }]), legacy('{', 'L2')]),
        DegradedReason.FI_DATA_MALFORMED,
        ['L2'],
      );
    });
  });

  describe('items', () => {
    it('reads the cap from the arrangement matched on requested_cpa_id', () => {
      const result = parse(
        [license(), license({ license_id: 'X', administrable_item_code: 'other' })],
        [arrangement('CPA_1', { [Q]: fi(25200), other_fi: fi(1) })],
      );
      expect(result).to.deep.equal({
        items: [{
          fulfillableItemCode: Q, status: 'OK', cap: 25200, unit: 'PROMPTS', licenseIds: ['L1'],
        }],
        warnings: [],
        degraded: null,
      });
    });

    it('falls back to the arrangement id when requested_cpa_id is absent', () => {
      const result = parse([license()], [{ ...arrangement('CPA_1', { [Q]: fi(3) }), requested_cpa_id: undefined, id: 'CPA_1' }]);
      expect(result.items[0]).to.include({ status: 'OK', cap: 3 });
    });

    it('uses the map key as the FI code over a conflicting code field', () => {
      const result = parse([license()], [arrangement('CPA_1', { [Q]: fi(3, { code: 'something_else' }) })]);
      expect(result.items.map((i) => i.fulfillableItemCode)).to.deep.equal([Q]);
    });

    it('reads legacy FI data from a JSON string or an array', () => {
      expect(parse([legacy([{ code: Q, ...fi(4) }])]).items[0]).to.include({ cap: 4 });
      const raw = license({
        configured_product_arrangement_id: undefined,
        legacy_data: { fulfillable_items: [{ code: Q, ...fi(6) }] },
      });
      expect(parse([raw]).items[0]).to.include({ cap: 6 });
    });

    it('ignores disabled FIs', () => {
      const result = parse([license()], [arrangement('CPA_1', { [Q]: fi(5, { enabled: false }), [W]: fi(9) })]);
      expect(result.items.map((i) => i.fulfillableItemCode)).to.deep.equal([W]);
    });

    it('treats an FI without an enabled flag as enabled', () => {
      const noFlag = { charging_model: { cap: 5, unit: 'PROMPTS' } };
      expect(parse([license()], [arrangement('CPA_1', { [Q]: noFlag })]).items).to.have.length(1);
    });

    it('returns empty items (NOT_ENTITLED) when readable licences carry no prompt FI', () => {
      expect(parse([license()], [arrangement('CPA_1', { other: fi(1) })]))
        .to.deep.equal({ items: [], warnings: [], degraded: null });
    });

    it('reports a CPA shared by two licences as AMBIGUOUS', () => {
      const result = parse(
        [license(), license({ license_id: 'L2' })],
        [arrangement('CPA_1', { [Q]: fi(5) })],
      );
      expect(result.items).to.deep.equal([{
        fulfillableItemCode: Q, status: 'AMBIGUOUS', cap: null, unit: null, licenseIds: ['L1', 'L2'],
      }]);
      expect(result.warnings).to.deep.equal([`AMBIGUOUS:${Q}`]);
    });

    it('reports two arrangements matching one CPA as AMBIGUOUS', () => {
      const result = parse(
        [license()],
        [arrangement('CPA_1', { [Q]: fi(5) }), arrangement('CPA_1', { [Q]: fi(6) }, { id: 'T2' })],
      );
      expect(result.items[0]).to.include({ status: 'AMBIGUOUS' });
      expect(result.items[0].licenseIds).to.deep.equal(['L1']);
    });

    it('reports two arrangements for one CPA with different prompt FIs as AMBIGUOUS', () => {
      const result = parse(
        [license()],
        [arrangement('CPA_1', { [Q]: fi(5) }), arrangement('CPA_1', { [W]: fi(6) }, { id: 'T2' })],
      );
      expect(result.items.map((i) => [i.fulfillableItemCode, i.status, i.cap]))
        .to.have.deep.members([[Q, 'AMBIGUOUS', null], [W, 'AMBIGUOUS', null]]);
    });

    it('reports two arrangements for one CPA with conflicting enabled flags as AMBIGUOUS', () => {
      const result = parse(
        [license()],
        [
          arrangement('CPA_1', { [Q]: fi(5) }),
          arrangement('CPA_1', { [Q]: fi(6, { enabled: false }) }, { id: 'T2' }),
        ],
      );
      expect(result.items).to.deep.equal([{
        fulfillableItemCode: Q, status: 'AMBIGUOUS', cap: null, unit: null, licenseIds: ['L1'],
      }]);
    });

    it('reports a prompt FI disabled in both duplicate arrangements as AMBIGUOUS', () => {
      const off = { [Q]: fi(5, { enabled: false }) };
      const result = parse(
        [license()],
        [arrangement('CPA_1', off), arrangement('CPA_1', off, { id: 'T2' })],
      );
      expect(result.items[0]).to.include({ status: 'AMBIGUOUS', cap: null });
    });

    it('ignores non-prompt FIs in duplicate arrangements', () => {
      const result = parse(
        [license()],
        [arrangement('CPA_1', { other: fi(5) }), arrangement('CPA_1', { other: fi(6) }, { id: 'T2' })],
      );
      expect(result.items).to.deep.equal([]);
    });

    it('reports a renewal overlap (two active licences, two CPAs) as AMBIGUOUS', () => {
      const result = parse(
        [license(), license({ license_id: 'L2', configured_product_arrangement_id: 'CPA_2' })],
        [arrangement('CPA_1', { [Q]: fi(5) }), arrangement('CPA_2', { [Q]: fi(7) })],
      );
      expect(result.items[0]).to.include({ status: 'AMBIGUOUS', cap: null });
    });

    [
      [0, 'OK', 0],
      ['007', 'OK', 7],
      ['26200', 'OK', 26200],
      [-1, 'INVALID', null],
      [1.5, 'INVALID', null],
      ['-1', 'INVALID', null],
      ['UNLIMITED', 'INVALID', null],
      ['99999999999999999999', 'INVALID', null],
      [true, 'INVALID', null],
      [undefined, 'CAP_MISSING', null],
      [null, 'CAP_MISSING', null],
      ['', 'CAP_MISSING', null],
    ].forEach(([cap, status, expected]) => {
      it(`cap ${JSON.stringify(cap)} -> ${status}`, () => {
        const result = parse([license()], [arrangement('CPA_1', { [Q]: fi(cap) })]);
        expect(result.items[0]).to.include({ status, cap: expected });
      });
    });

    it('reports a missing charging model as CAP_MISSING', () => {
      const result = parse([license()], [arrangement('CPA_1', { [Q]: { enabled: true } })]);
      expect(result.items[0]).to.include({ status: ItemStatus.CAP_MISSING, unit: null });
    });

    it('warns about a non-PROMPTS unit but keeps the cap', () => {
      const result = parse([license()], [arrangement('CPA_1', { [Q]: { enabled: true, charging_model: { cap: 5, unit: 'CREDITS' } } })]);
      expect(result.items[0]).to.include({ status: 'OK', cap: 5, unit: 'CREDITS' });
      expect(result.warnings).to.deep.equal([`UNEXPECTED_UNIT:${Q}`]);
    });
  });
});
